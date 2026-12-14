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
    return globalThis.SillyTavern?.getContext?.() ?? null;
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

// 1b. 自动监听酒馆助手同源脚本 iframe (TH-script--*)，捕获脚本内直接调用的裸 fetch（如狐忆 Embedding/Rerank、卢克之光副 API）
function attachScriptIframe(iframe) {
    if (!iframe || iframe.tagName !== 'IFRAME') return;
    const iframeId = String(iframe.id || iframe.name || '');
    if (!iframeId.startsWith('TH-script--')) return;
    const tryInstall = () => {
        try {
            const win = iframe.contentWindow;
            if (win && typeof win.fetch === 'function') {
                store.install(win, { sourceHint: iframeId });
            }
        } catch {
            // 忽略跨域或已销毁 iframe
        }
    };
    tryInstall();
    if (!iframe.dataset.sttiObserved) {
        iframe.dataset.sttiObserved = '1';
        iframe.addEventListener('load', tryInstall);
    }
}

function startScriptIframeWatcher() {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const scan = (root) => {
        if (!root) return;
        if (root.tagName === 'IFRAME') attachScriptIframe(root);
        else if (typeof root.querySelectorAll === 'function') {
            for (const f of root.querySelectorAll('iframe[id^="TH-script--"]')) {
                attachScriptIframe(f);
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
    const timer = setInterval(() => {
        if (tryInject()) clearInterval(timer);
    }, 500);
}

function injectSettingsPanel(openFn) {
    const PANEL_ID = 'stti-settings-drawer';
    const tryInject = () => {
        const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!host) return false;
        if (document.getElementById(PANEL_ID)) return true;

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
                        <span>开启旁路抓包（自动脱敏 API Key，兼容柏宝书、龙血数据库与小白X）</span>
                    </label>
                    <label class="checkbox_label">
                        <input type="checkbox" id="stti-opt-fab" ${cur.showFab ? 'checked' : ''} />
                        <span>显示页面右下角悬浮入口按钮</span>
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

        wrap.querySelector('#stti-opt-enabled')?.addEventListener('change', (e) => {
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
    const timer = setInterval(() => {
        if (tryInject()) clearInterval(timer);
    }, 600);
}

function mountUI() {
    if (ui) return;
    const latest = loadSettings();
    store.setEnabled(latest.enabled);
    store.setMaxRecords(latest.maxRecords);

    ui = createInspectorUI(store, {
        showFab: latest.showFab,
        onSettingsChange: (patch) => {
            saveSettings(patch);
            const cb = document.getElementById('stti-opt-enabled');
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
