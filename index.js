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
    hideExternalHostOnExport: true,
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
    hideExternalHostOnExport: settings.hideExternalHostOnExport,
});
store.install(window);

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
            <div class="inline-drawer-content stti-settings-content">
                <label class="checkbox_label">
                    <input type="checkbox" id="stti-opt-enabled" ${cur.enabled ? 'checked' : ''} />
                    <span>开启旁路抓包（自动脱敏 API Key，兼容柏宝书与龙血数据库）</span>
                </label>
                <label class="checkbox_label">
                    <input type="checkbox" id="stti-opt-fab" ${cur.showFab ? 'checked' : ''} />
                    <span>显示页面右下角悬浮入口按钮</span>
                </label>
                <label class="checkbox_label">
                    <input type="checkbox" id="stti-opt-hide-host" ${cur.hideExternalHostOnExport ? 'checked' : ''} />
                    <span>自动隐藏外部反代/中转域名（面板展示与导出均防泄露）</span>
                </label>
                <div class="stti-setting-row">
                    <label for="stti-opt-max">内存中最多保留条数：</label>
                    <input type="number" id="stti-opt-max" class="text_pole" min="5" max="500" value="${cur.maxRecords}" style="width:90px;" />
                </div>
                <div class="stti-setting-row">
                    <button type="button" id="stti-opt-open" class="menu_button">打开请求透视镜面板</button>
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
        wrap.querySelector('#stti-opt-hide-host')?.addEventListener('change', (e) => {
            const v = e.target.checked;
            store.setHideExternalHostOnExport(v);
            saveSettings({ hideExternalHostOnExport: v });
            ui?.refresh();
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
    store.setHideExternalHostOnExport(latest.hideExternalHostOnExport);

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
