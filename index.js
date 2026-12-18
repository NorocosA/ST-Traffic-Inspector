/**
 * ST-Traffic-Inspector (请求透视镜) 入口模块
 * Author: NorocosA (https://github.com/NorocosA)
 *
 * loading_order = 1：尽早挂载到 window.fetch 底层，确保与
 * AlbusKen/shujuku (loading_order=200)、ST-BaiBai-Book、JS-Slash-Runner 零冲突。
 */

import { createTrafficStore } from './core/interceptor.js';
import { createInspectorUI } from './ui/panel.js';

const SETTINGS_KEY = 'st_traffic_inspector';
const DEFAULT_SETTINGS = {
    enabled: true,
    showFab: true,
    maxRecords: 50,
};

function getSTContext() {
    return globalThis.SillyTavern?.getContext?.() ?? globalThis.Luker?.getContext?.() ?? null;
}

function isLukerHost() {
    return Boolean(globalThis.__lukerDelivery || globalThis.Luker);
}

function isTauriTavernHost() {
    return Boolean(globalThis.__TAURITAVERN__);
}

function isNativeFetchFn(fn) {
    if (typeof fn !== 'function') return false;
    try {
        return /\[native code\]/.test(Function.prototype.toString.call(fn));
    } catch {
        return false;
    }
}

function isHostIframeFetchReady(win) {
    if (!win) return false;
    if (isLukerHost()) return Boolean(win.__lukerFetchProxyDisposer);
    if (isTauriTavernHost()) {
        try {
            // 生产版 TauriTavern 经 rspack 压缩混淆，不依赖函数名，直接判定宿主是否已替换掉原生 fetch
            return typeof win.fetch === 'function' && !isNativeFetchFn(win.fetch);
        } catch {
            return false;
        }
    }
    return true;
}

function loadSettings() {
    try {
        const ctx = getSTContext();
        const extSettings = ctx?.extensionSettings;
        if (extSettings) {
            if (!extSettings[SETTINGS_KEY] || typeof extSettings[SETTINGS_KEY] !== 'object') {
                extSettings[SETTINGS_KEY] = { ...DEFAULT_SETTINGS };
            }
            return { ...DEFAULT_SETTINGS, ...extSettings[SETTINGS_KEY] };
        }
        const local = localStorage.getItem(SETTINGS_KEY);
        if (local) return { ...DEFAULT_SETTINGS, ...JSON.parse(local) };
    } catch {
        // 忽略读取失败，回退默认配置
    }
    return { ...DEFAULT_SETTINGS };
}

function saveSettings(patch) {
    const current = { ...loadSettings(), ...patch };
    try {
        const ctx = getSTContext();
        if (ctx?.extensionSettings) {
            ctx.extensionSettings[SETTINGS_KEY] = current;
            ctx.saveSettingsDebounced?.();
        }
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(current));
    } catch {
        // 忽略存储异常
    }
    return current;
}

// 1. 立即安装旁路 fetch 拦截器（不在 DOMContentLoaded 之后，确保抢在 shujuku 等插件之前位于链底）
const settings = loadSettings();
const store = createTrafficStore({
    enabled: settings.enabled,
    maxRecords: settings.maxRecords,
});
store.install(window);

// 1b. 自动监听所有同源 iframe（包括酒馆助手脚本 TH-script--*、楼层美化 TH-message--* 以及插件动态创建的无 id about:blank 隐藏 iframe 如 GG缓存探针）
const origIframeContentWindowGetter = (() => {
    try {
        const desc = typeof HTMLIFrameElement !== 'undefined'
            ? Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow')
            : null;
        return typeof desc?.get === 'function' ? desc.get : null;
    } catch {
        return null;
    }
})();

function deriveIframeHint(iframe) {
    const iframeId = String(iframe?.id || iframe?.name || '').trim();
    if (iframeId) return iframeId;
    const src = String(iframe?.getAttribute?.('src') || '').trim().toLowerCase();
    return src === 'about:blank' ? 'about-blank-iframe' : 'same-origin-iframe';
}

function tryInstallOnIframeWindow(win, iframe, options = {}) {
    if (!win || win === window) return;
    try {
        if (typeof win.fetch !== 'function') return;
        // 兼容 Luker (ws-delivery.js) 与 TauriTavern (bootstrap.js) 的同源 iframe 拦截顺序：
        // 若在宿主 MutationObserver/load 尚未给 iframe 安装其自身 fetch 代理前同步抢先包裹，
        // 宿主后续会覆写到我们外层，导致 Luker 仅抓到空 {} 启动包、TT 完全绕过抓包。
        if (!options.forceImmediate && (isLukerHost() || isTauriTavernHost()) && !isHostIframeFetchReady(win)) {
            if (!win.__sttiIframeDeferred) {
                try { win.__sttiIframeDeferred = true; } catch { /* ignore */ }
                const retry = (force = false) => {
                    try {
                        const liveWin = origIframeContentWindowGetter
                            ? origIframeContentWindowGetter.call(iframe)
                            : iframe?.contentWindow;
                        if (!liveWin || liveWin === window) return;
                        if (!force && !isHostIframeFetchReady(liveWin)) return;
                        tryInstallOnIframeWindow(liveWin, iframe, { forceImmediate: true });
                    } catch {
                        // 忽略跨域或已销毁 iframe
                    }
                };
                queueMicrotask(() => retry(false));
                setTimeout(() => retry(true), 0);
            }
            return;
        }
        store.install(win, { sourceHint: deriveIframeHint(iframe) });
    } catch {
        // 忽略跨域 SecurityError 或已销毁 iframe
    }
}

function installIframeContentWindowHook() {
    if (!origIframeContentWindowGetter || typeof HTMLIFrameElement === 'undefined') return;
    try {
        const desc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
        if (!desc?.configurable) return;
        Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
            configurable: true,
            enumerable: desc.enumerable,
            get() {
                const win = origIframeContentWindowGetter.call(this);
                tryInstallOnIframeWindow(win, this);
                return win;
            },
        });
    } catch {
        // 环境不支持重定义 contentWindow getter 时自动回退到 MutationObserver
    }
}

function attachSameOriginIframe(iframe) {
    if (!iframe || iframe.tagName !== 'IFRAME') return;
    const tryInstall = (forceImmediate = false) => {
        try {
            const win = origIframeContentWindowGetter
                ? origIframeContentWindowGetter.call(iframe)
                : iframe.contentWindow;
            tryInstallOnIframeWindow(win, iframe, { forceImmediate });
        } catch {
            // 忽略跨域或已销毁 iframe
        }
    };
    tryInstall(false);
    if (!iframe.dataset.sttiObserved) {
        iframe.dataset.sttiObserved = '1';
        iframe.addEventListener('load', () => {
            // 延后一个微任务，确保 Luker / TauriTavern 同步 load 监听器先重装宿主 fetch，再由本插件包在最外层
            queueMicrotask(() => tryInstall(false));
        });
    }
}

function startScriptIframeWatcher() {
    installIframeContentWindowHook();
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const scan = (root) => {
        if (!root) return;
        if (root.tagName === 'IFRAME') attachSameOriginIframe(root);
        else if (typeof root.querySelectorAll === 'function') {
            for (const f of root.querySelectorAll('iframe')) {
                attachSameOriginIframe(f);
            }
        }
    };
    scan(document);
    const obs = new MutationObserver((mutations) => {
        for (const m of mutations) {
            for (const node of m.addedNodes) {
                if (node && node.nodeType === 1) scan(node);
            }
        }
    });
    const observeTarget = () => {
        const target = document.documentElement || document.body;
        if (target) obs.observe(target, { childList: true, subtree: true });
    };
    if (document.documentElement) observeTarget();
    else document.addEventListener('DOMContentLoaded', observeTarget, { once: true });
}
startScriptIframeWatcher();

// 暴露只读调试句柄，便于高级用户或脚本快速打开/导出
globalThis.STTrafficInspector = {
    getRecords: () => store.getRecords(),
    exportJson: () => store.buildSafeExportJson(),
    exportMarkdown: () => store.buildSafeExportMarkdown(),
    clear: () => store.clear(),
    open: () => ui?.open(),
};

let ui = null;
let settingsEnabledCheckbox = null;

function ensureTopWindowHostOrder() {
    try {
        // 仅在宿主于启动期覆盖过顶层 fetch（且尚未被其他扩展接管）时确保位于宿主之上
        if (isLukerHost() && window.__lukerFetchProxyDisposer && window.fetch?.name === 'proxiedFetch') {
            store.install(window);
        }
    } catch {
        // 忽略不可写环境
    }
}

function injectExtensionsMenu(openFn) {
    const MENU_ID = 'stti-ext-menu-item';
    const tryInject = () => {
        const menu = document.getElementById('extensionsMenu');
        if (!menu) return false;
        if (document.getElementById(MENU_ID)) return true;

        const container = document.createElement('div');
        container.className = 'extension_container interactable';
        container.tabIndex = 0;
        container.innerHTML = `
            <a id="${MENU_ID}" class="list-group-item" href="#" title="查看完整输入与原始未美化回复">
                <i class="fa-solid fa-magnifying-glass-chart"></i>
                <span>请求透视镜</span>
            </a>
        `;
        container.addEventListener('click', (e) => {
            e.preventDefault();
            openFn();
            menu.style.display = 'none';
        });
        menu.appendChild(container);
        return true;
    };

    if (tryInject()) return;
    let attempts = 0;
    const timer = setInterval(() => {
        attempts += 1;
        if (tryInject() || attempts >= 60) clearInterval(timer);
    }, 500);
}

function injectSettingsPanel(openFn) {
    const PANEL_ID = 'stti-settings-drawer';
    const tryInject = () => {
        const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!host) return false;
        if (settingsEnabledCheckbox || document.getElementById(PANEL_ID)) return true;

        const cur = loadSettings();
        const wrap = document.createElement('div');
        wrap.id = PANEL_ID;
        wrap.className = 'inline-drawer';
        wrap.innerHTML = `
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>请求透视镜 (Traffic Inspector)</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="stti-settings-body">
                    <label class="checkbox_label">
                        <input type="checkbox" id="stti-opt-enabled" ${cur.enabled ? 'checked' : ''} />
                        <span>开启旁路抓包（按业务大类自动归类，兼容主流酒馆插件与预设，自动脱敏 API Key）</span>
                    </label>
                    <label class="checkbox_label">
                        <input type="checkbox" id="stti-opt-fab" ${cur.showFab ? 'checked' : ''} />
                        <span>显示页面右侧悬浮入口按钮（可自由拖拽）</span>
                    </label>
                    <div class="stti-setting-row">
                        <label for="stti-opt-max">内存中最多保留条数：</label>
                        <input type="number" id="stti-opt-max" class="text_pole" min="5" max="500" value="${cur.maxRecords}" style="width:90px;" />
                    </div>
                    <div class="stti-setting-row">
                        <button type="button" id="stti-opt-open" class="menu_button">打开请求透视镜面板</button>
                    </div>
                </div>
            </div>
        `;

        settingsEnabledCheckbox = wrap.querySelector('#stti-opt-enabled');
        settingsEnabledCheckbox?.addEventListener('change', (e) => {
            const v = e.target.checked;
            store.setEnabled(v);
            saveSettings({ enabled: v });
        });
        wrap.querySelector('#stti-opt-fab')?.addEventListener('change', (e) => {
            const v = e.target.checked;
            ui?.setShowFab(v);
            saveSettings({ showFab: v });
        });
        wrap.querySelector('#stti-opt-max')?.addEventListener('change', (e) => {
            const n = Math.max(5, Math.min(500, Number(e.target.value) || 50));
            e.target.value = String(n);
            store.setMaxRecords(n);
            saveSettings({ maxRecords: n });
        });
        wrap.querySelector('#stti-opt-open')?.addEventListener('click', () => openFn());

        host.appendChild(wrap);
        return true;
    };

    if (tryInject()) return;
    let attempts = 0;
    const timer = setInterval(() => {
        attempts += 1;
        if (tryInject() || attempts >= 50) clearInterval(timer);
    }, 600);
}

function mountUI() {
    if (ui) return;
    ensureTopWindowHostOrder();
    const latest = loadSettings();
    store.setEnabled(latest.enabled);
    store.setMaxRecords(latest.maxRecords);

    ui = createInspectorUI(store, {
        showFab: latest.showFab,
        onSettingsChange: (patch) => {
            saveSettings(patch);
            // 直接同步节点引用，兼容 TauriTavern 抽屉关闭时将扩展设置 DOM 休眠至 DocumentFragment 的机制
            const cb = settingsEnabledCheckbox || document.getElementById('stti-opt-enabled');
            if (cb && patch.enabled !== undefined) cb.checked = patch.enabled;
        },
    });

    injectExtensionsMenu(() => ui.open());
    injectSettingsPanel(() => ui.open());
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountUI, { once: true });
} else {
    mountUI();
}
