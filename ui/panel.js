/**
 * 请求透视镜可视化面板 UI（零外部依赖，兼容桌面端与移动端）。
 */

import {
    buildDiagnosticCardMarkdown,
    compareRequestInputs,
    computeLineDiff,
    computeTimingMetrics,
    describeErrorStatus,
    findDefaultCompareTarget,
    formatCharsShort,
    formatDurationShort,
    formatTimingBadge,
    getToolCallsCharCount,
    summarizeSessionRecords,
} from '../core/analytics.js';

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatTime(ts) {
    if (!ts) return '--:--:--';
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '0.0s';
    return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)}s`;
}

function formatChars(n) {
    if (!Number.isFinite(n)) return '0';
    if (n >= 10000) return `${(n / 10000).toFixed(2)}万字`;
    return `${n.toLocaleString()}字`;
}

function prettyMaybeJson(str) {
    if (typeof str !== 'string') return JSON.stringify(str ?? '', null, 2);
    const trimmed = str.trim();
    if (!trimmed) return '';
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
            return JSON.stringify(JSON.parse(trimmed), null, 2);
        } catch {
            return str;
        }
    }
    return str;
}

/**
 * 若工具参数为含多行/长文本字段的 JSON 对象（如 soliumbra_reply 等工具回复预设），
 * 拆出可读文本字段（保留真实换行）以便直接阅读，不再只能看转义后的 \n。
 * @param {unknown} rawArgs
 * @returns {Array<{ key: string, value: string }> | null}
 */
function extractReadableToolFields(rawArgs) {
    let obj = null;
    if (typeof rawArgs === 'string') {
        const trimmed = rawArgs.trim();
        if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
        try {
            obj = JSON.parse(trimmed);
        } catch {
            return null;
        }
    } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
        obj = rawArgs;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

    const entries = Object.entries(obj).filter(([, v]) => typeof v === 'string' && v.length > 0);
    const hasRichText = entries.some(([, v]) => v.includes('\n') || v.length >= 60);
    if (!hasRichText) return null;

    return Object.entries(obj).map(([k, v]) => ({
        key: k,
        value: typeof v === 'string' ? v : JSON.stringify(v, null, 2),
    }));
}

async function copyText(text, btn) {
    try {
        await navigator.clipboard.writeText(text);
        if (btn) {
            const orig = btn.textContent;
            btn.textContent = '已复制 ✓';
            setTimeout(() => { btn.textContent = orig; }, 1200);
        }
    } catch {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, text.length);
        document.execCommand('copy');
        ta.remove();
        if (btn) {
            const orig = btn.textContent;
            btn.textContent = '已复制 ✓';
            setTimeout(() => { btn.textContent = orig; }, 1200);
        }
    }
}

function downloadFile(filename, content, mime = 'text/plain;charset=utf-8') {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * 创建并挂载请求透视镜弹窗与悬浮按钮。
 * @param {ReturnType<import('../core/interceptor.js').createTrafficStore>} store
 * @param {{ showFab?: boolean, onSettingsChange?: (patch: Record<string, any>) => void }} options
 */
export function createInspectorUI(store, options = {}) {
    let isOpen = false;
    let selectedId = null;
    let activeTab = 'reply'; // 'reply' | 'input' | 'diff' | 'raw' | 'diag'
    let filterCategory = 'all'; // 'all' | 'chat' | 'memory' | 'plot' | 'rewrite' | 'media' | 'vector' | 'probe' | 'error'
    let filterSourceLabel = 'all'; // 'all' 或具体插件 sourceLabel（动态活跃来源二级筛选）
    let searchQuery = '';
    let msgRoleFilter = 'all';
    let msgSearchQuery = '';
    let expandedMsgKeys = new Set();
    let expandAllMsgs = false;
    let showStatsBar = false;
    let compareBaseByRec = new Map();
    let diffOnlyChanged = true;
    let expandedDiffKeys = new Set();
    let showFab = options.showFab ?? true;
    let layoutMode = 'wide'; // 'wide' | 'compact' | 'portrait'
    let mobileView = 'list'; // 'list' | 'detail' (仅 portrait 单栏模式生效)

    // 1. 悬浮按钮（可拖拽）
    const fab = document.createElement('button');
    fab.id = 'stti-fab';
    fab.type = 'button';
    fab.title = '打开请求透视镜 (Traffic Inspector)';
    fab.innerHTML = `<span class="stti-fab-dot"></span><span class="stti-fab-label">透视</span><span class="stti-fab-count">0</span>`;
    if (!showFab) fab.classList.add('stti-hidden');
    document.body.appendChild(fab);

    // 简易拖拽支持（统一用 right + top 锚定，免疫酒馆 <=1000px 下 html transform+height:0 导致的 bottom 漂移，并记忆拖拽位置）
    const FAB_POS_KEY = 'stti_fab_pos_v1';
    let fabRight = 18;
    let fabBottomOffset = 218; // 略高于右下角常见桌宠/双马尾/初月导演骰子悬浮球，减少重叠
    try {
        const savedPos = JSON.parse(localStorage.getItem(FAB_POS_KEY) || 'null');
        if (savedPos && Number.isFinite(savedPos.right) && Number.isFinite(savedPos.bottom)) {
            fabRight = savedPos.right;
            fabBottomOffset = savedPos.bottom;
        }
    } catch {
        // 忽略本地存储读取异常
    }

    function getViewportOffsetTop() {
        // 酒馆 html 带 transform: translateZ(0) 时，position: fixed 相对 html 框定位；
        // 外层页面发生垂直滚动导致 html.top < 0 时需补偿 -htmlTop，防止弹窗顶部被顶出视口。
        const htmlTop = document.documentElement?.getBoundingClientRect?.().top || 0;
        return htmlTop < -0.5 ? Math.round(-htmlTop) : 0;
    }

    function positionFab() {
        const vw = Math.round(Math.min(
            window.innerWidth || 1280,
            document.documentElement?.clientWidth || window.innerWidth || 1280,
            window.visualViewport?.width || 99999,
        ));
        const vh = Math.round(window.visualViewport?.height || window.innerHeight || 800);
        const offsetTop = getViewportOffsetTop();
        const fabH = fab.offsetHeight || 34;
        const fabW = fab.offsetWidth || 88;
        fabRight = Math.max(8, Math.min(vw - fabW - 8, fabRight));
        fabBottomOffset = Math.max(12, Math.min(vh - fabH - 12, fabBottomOffset));
        const topPx = Math.max(8, vh - fabBottomOffset - fabH) + offsetTop;
        fab.style.right = `${Math.round(fabRight)}px`;
        fab.style.top = `${Math.round(topPx)}px`;
        fab.style.bottom = 'auto';
    }

    let dragState = null;
    fab.addEventListener('pointerdown', (e) => {
        dragState = {
            startX: e.clientX,
            startY: e.clientY,
            origRight: fabRight,
            origBottom: fabBottomOffset,
            moved: false,
        };
        fab.setPointerCapture?.(e.pointerId);
    });
    fab.addEventListener('pointermove', (e) => {
        if (!dragState) return;
        const dx = e.clientX - dragState.startX;
        const dy = e.clientY - dragState.startY;
        if (Math.abs(dx) > 5 || Math.abs(dy) > 5) dragState.moved = true;
        if (!dragState.moved) return;
        fabRight = dragState.origRight - dx;
        fabBottomOffset = dragState.origBottom - dy;
        positionFab();
    });
    fab.addEventListener('pointerup', () => {
        const wasMoved = dragState?.moved;
        dragState = null;
        if (wasMoved) {
            try {
                localStorage.setItem(FAB_POS_KEY, JSON.stringify({ right: Math.round(fabRight), bottom: Math.round(fabBottomOffset) }));
            } catch {
                // 忽略本地存储写入异常
            }
        } else {
            open();
        }
    });

    // 2. 模态审查面板
    const overlay = document.createElement('div');
    overlay.id = 'stti-overlay';
    overlay.className = 'stti-hidden';
    overlay.innerHTML = `
        <div class="stti-modal" role="dialog" aria-label="请求透视镜">
            <div class="stti-header">
                <div class="stti-title-wrap">
                    <span class="stti-title">请求透视镜 · Traffic Inspector</span>
                    <span class="stti-subtitle">完整输入 & 原始未美化回复（已自动脱敏 Key）</span>
                </div>
                <div class="stti-header-actions">
                    <button type="button" class="stti-btn" data-action="toggle-stats" title="按大类/插件汇总本轮调用次数与开销">📊 统计</button>
                    <button type="button" class="stti-btn" data-action="toggle-capture">暂停录制</button>
                    <button type="button" class="stti-btn" data-action="export-md" title="导出可读 Markdown 脱敏排查报告">导出 MD</button>
                    <button type="button" class="stti-btn" data-action="export-json" title="导出完整 JSON 脱敏数据">导出 JSON</button>
                    <button type="button" class="stti-btn stti-btn-danger" data-action="clear">清空</button>
                    <button type="button" class="stti-btn stti-btn-close" data-action="close" title="关闭 (ESC)">✕</button>
                </div>
            </div>

            <div class="stti-toolbar">
                <div class="stti-toolbar-main">
                    <div class="stti-filters" id="stti-cat-filters">
                        <button type="button" class="stti-chip active" data-filter="all">全部<span class="stti-chip-count"></span></button>
                        <button type="button" class="stti-chip" data-filter="chat">主对话<span class="stti-chip-count"></span></button>
                        <button type="button" class="stti-chip" data-filter="memory">记忆/数据库<span class="stti-chip-count"></span></button>
                        <button type="button" class="stti-chip" data-filter="plot">剧情/变量<span class="stti-chip-count"></span></button>
                        <button type="button" class="stti-chip" data-filter="rewrite">改写/润色<span class="stti-chip-count"></span></button>
                        <button type="button" class="stti-chip" data-filter="media">生图/语音<span class="stti-chip-count"></span></button>
                        <button type="button" class="stti-chip" data-filter="vector">向量/重排<span class="stti-chip-count"></span></button>
                        <button type="button" class="stti-chip" data-filter="probe">探针/其他<span class="stti-chip-count"></span></button>
                        <button type="button" class="stti-chip" data-filter="error">仅报错<span class="stti-chip-count"></span></button>
                    </div>
                    <input type="search" class="stti-search" id="stti-list-search" placeholder="筛选模型 / 大类 / 插件 / 内容关键词..." />
                </div>
                <div class="stti-source-bar stti-hidden" id="stti-source-bar"></div>
                <div class="stti-stats-bar stti-hidden" id="stti-stats-bar"></div>
            </div>

            <div class="stti-body">
                <aside class="stti-sidebar">
                    <div class="stti-list" id="stti-list"></div>
                </aside>
                <section class="stti-detail" id="stti-detail">
                    <div class="stti-empty">发送任意消息后，这里会按大类自动归集主对话、记忆库、剧情/变量、改写、生图/语音及向量重排请求。</div>
                </section>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);

    const modalEl = overlay.querySelector('.stti-modal');
    const listEl = overlay.querySelector('#stti-list');
    const detailEl = overlay.querySelector('#stti-detail');
    const listSearchEl = overlay.querySelector('#stti-list-search');
    const catFiltersEl = overlay.querySelector('#stti-cat-filters');
    const sourceBarEl = overlay.querySelector('#stti-source-bar');
    const statsBarEl = overlay.querySelector('#stti-stats-bar');
    const statsBtn = overlay.querySelector('[data-action="toggle-stats"]');
    const toggleBtn = overlay.querySelector('[data-action="toggle-capture"]');

    /**
     * 根据当前可视区域宽高与长宽比，动态调整遮罩尺寸、弹窗布局模式、侧边栏宽度与悬浮球位置。
     * 显式写入 --stti-vw / --stti-vh + top/left，彻底规避酒馆 <=1000px 下 html 零高度塌缩问题。
     */
    function applyDynamicLayout() {
        const vw = Math.round(Math.min(
            window.innerWidth || 1280,
            document.documentElement?.clientWidth || window.innerWidth || 1280,
            window.visualViewport?.width || 99999,
        ));
        const vh = Math.round(window.visualViewport?.height || window.innerHeight || 800);
        const aspect = vw / Math.max(1, vh);

        const offsetTop = getViewportOffsetTop();
        overlay.style.top = `${offsetTop}px`;
        overlay.style.setProperty('--stti-vw', `${vw}px`);
        overlay.style.setProperty('--stti-vh', `${vh}px`);

        let nextMode = 'wide';
        if (vw < 680 || aspect < 0.98) {
            nextMode = 'portrait';
        } else if (vw < 960 || aspect < 1.18) {
            nextMode = 'compact';
        }

        layoutMode = nextMode;
        modalEl.dataset.layout = nextMode;
        modalEl.dataset.mobileView = mobileView;

        // 按当前视口比例动态写入 CSS 变量（严格扣除遮罩内边距，避免窄屏/半屏出现左右裁切）
        if (nextMode === 'portrait') {
            modalEl.style.setProperty('--stti-modal-w', `${vw}px`);
            modalEl.style.setProperty('--stti-modal-h', `${vh}px`);
            modalEl.style.setProperty('--stti-sidebar-w', '100%');
        } else if (nextMode === 'compact') {
            const sidebarW = Math.round(Math.max(205, Math.min(268, vw * 0.29)));
            const modalW = Math.max(300, vw - 16);
            const modalH = Math.max(320, vh - 24);
            modalEl.style.setProperty('--stti-modal-w', `${modalW}px`);
            modalEl.style.setProperty('--stti-modal-h', `${modalH}px`);
            modalEl.style.setProperty('--stti-sidebar-w', `${sidebarW}px`);
        } else {
            const sidebarW = Math.round(Math.max(268, Math.min(360, vw * 0.25)));
            const modalW = Math.round(Math.min(1440, vw - 32));
            const modalH = Math.round(Math.min(940, vh - 32));
            modalEl.style.setProperty('--stti-modal-w', `${modalW}px`);
            modalEl.style.setProperty('--stti-modal-h', `${modalH}px`);
            modalEl.style.setProperty('--stti-sidebar-w', `${sidebarW}px`);
        }

        positionFab();
    }

    window.addEventListener('resize', applyDynamicLayout, { passive: true });
    window.addEventListener('scroll', () => {
        if (isOpen) applyDynamicLayout();
        else positionFab();
    }, { passive: true });
    window.addEventListener('orientationchange', applyDynamicLayout, { passive: true });
    window.visualViewport?.addEventListener('resize', applyDynamicLayout, { passive: true });
    applyDynamicLayout();

    function getRecordCategoryId(r) {
        if (r?.categoryId) return r.categoryId;
        if (r?.sourceId === 'main') return r.taskLabel === '对话 / 静默生成' ? 'plot' : 'chat';
        if (r?.sourceId === 'baibai' || r?.sourceId === 'shujuku') return 'memory';
        if (r?.sourceId === 'xiaobaix') return 'plot';
        if (r?.sourceId === 'vector') return 'vector';
        return 'probe';
    }

    function getFilteredRecords(opts = {}) {
        const catFilter = opts.category ?? filterCategory;
        const srcFilter = opts.sourceLabel ?? filterSourceLabel;
        const all = store.getRecords();
        const kw = searchQuery.trim().toLowerCase();
        return all.filter(r => {
            if (catFilter === 'error') {
                if (r.status !== 'error') return false;
            } else if (catFilter !== 'all') {
                if (getRecordCategoryId(r) !== catFilter) return false;
            }
            if (srcFilter !== 'all' && r.sourceLabel !== srcFilter) return false;
            if (kw) {
                const tcText = Array.isArray(r.toolCalls) && r.toolCalls.length > 0
                    ? r.toolCalls.map(tc => `${tc?.function?.name || tc?.name || ''} ${String(tc?.function?.arguments ?? tc?.arguments ?? '').slice(0, 600)}`).join(' ')
                    : '';
                const hay = `${r.model} ${r.categoryLabel || ''} ${r.sourceLabel} ${r.taskLabel} ${r.errorMessage} ${r.rawReply.slice(0, 600)} ${tcText}`.toLowerCase();
                if (!hay.includes(kw)) return false;
            }
            return true;
        });
    }

    function renderFilterBars() {
        const all = store.getRecords();
        const catCounts = { all: all.length, chat: 0, memory: 0, plot: 0, rewrite: 0, media: 0, vector: 0, probe: 0, error: 0 };
        const sourceCounts = new Map();
        for (const r of all) {
            const cid = getRecordCategoryId(r);
            if (cid in catCounts) catCounts[cid] += 1;
            if (r.status === 'error') catCounts.error += 1;
            const sLabel = r.sourceLabel || '未知';
            if (sLabel !== '识别中') {
                sourceCounts.set(sLabel, (sourceCounts.get(sLabel) || 0) + 1);
            }
        }

        if (filterSourceLabel !== 'all' && !sourceCounts.has(filterSourceLabel)) {
            filterSourceLabel = 'all';
        }

        catFiltersEl?.querySelectorAll('.stti-chip').forEach(el => {
            const key = el.dataset.filter;
            const count = catCounts[key] ?? 0;
            const isActive = key === filterCategory;
            el.classList.toggle('active', isActive);
            el.classList.toggle('stti-chip-zero', count === 0 && key !== 'all' && !isActive);
            el.classList.toggle('stti-chip-err-has', key === 'error' && count > 0);
            const cntEl = el.querySelector('.stti-chip-count');
            if (cntEl) {
                cntEl.textContent = count > 0 ? String(count) : '';
                cntEl.classList.toggle('stti-hidden', count === 0);
            }
        });

        // 动态活跃来源二级筛选条：仅在存在非主对话插件或多个不同来源时按需出现，不占空位
        const hasNonMainSource = [...sourceCounts.keys()].some(k => k !== '主对话');
        if (!sourceBarEl || sourceCounts.size < 2 || !hasNonMainSource) {
            sourceBarEl?.classList.add('stti-hidden');
            return;
        }
        sourceBarEl.classList.remove('stti-hidden');
        const sortedSources = [...sourceCounts.entries()].sort((a, b) => {
            if (a[0] === '主对话') return -1;
            if (b[0] === '主对话') return 1;
            return b[1] - a[1];
        });
        sourceBarEl.innerHTML = [
            '<span class="stti-source-bar-label">活跃来源：</span>',
            `<button type="button" class="stti-subchip ${filterSourceLabel === 'all' ? 'active' : ''}" data-source-filter="all">全部来源</button>`,
            ...sortedSources.map(([label, cnt]) =>
                `<button type="button" class="stti-subchip ${filterSourceLabel === label ? 'active' : ''}" data-source-filter="${escapeHtml(label)}">${escapeHtml(label)}<span class="stti-chip-count">${cnt}</span></button>`,
            ),
        ].join('');
    }

    function renderStatsBar() {
        if (!statsBarEl) return;
        statsBtn?.classList.toggle('stti-btn-active', showStatsBar);
        if (!showStatsBar) {
            statsBarEl.classList.add('stti-hidden');
            return;
        }
        statsBarEl.classList.remove('stti-hidden');
        const summary = summarizeSessionRecords(store.getRecords());
        if (summary.totalCalls === 0) {
            statsBarEl.innerHTML = '<div class="stti-stats-empty">当前暂无捕获记录，发送消息后将按插件大类实时汇总调用次数与字数开销。</div>';
            return;
        }
        const tokenPart = summary.usageCount > 0
            ? `<span>Token <strong>↑${summary.totalPromptTokens.toLocaleString()} / ↓${summary.totalCompletionTokens.toLocaleString()}</strong>${summary.avgCacheHitPct !== null ? ` · <em class="stti-cache-ok">缓存命中 ${summary.avgCacheHitPct}%</em>` : ''}</span>`
            : '';
        const srcPills = summary.bySource.slice(0, 8).map(s => `
            <button type="button" class="stti-stat-pill ${filterSourceLabel === s.sourceLabel ? 'active' : ''}" data-source-filter="${escapeHtml(s.sourceLabel)}" title="点击仅看 ${escapeHtml(s.sourceLabel)} 的请求">
                <strong>${escapeHtml(s.sourceLabel)}</strong>
                <span>${s.count}次</span>
                <span>入${formatCharsShort(s.inputChars)}</span>
                ${s.errorCount > 0 ? `<span class="stti-stat-err">${s.errorCount}错</span>` : ''}
            </button>
        `).join('');
        statsBarEl.innerHTML = `
            <div class="stti-stats-overview">
                <span>共 <strong>${summary.totalCalls}</strong> 次调用（成功 ${summary.successCount}${summary.errorCount ? ` · <em class="stti-stat-err">失败 ${summary.errorCount}</em>` : ''}${summary.abortedCount ? ` · 中止 ${summary.abortedCount}` : ''}）</span>
                <span>累计 <strong>入 ${formatCharsShort(summary.totalInputChars)} / 出 ${formatCharsShort(summary.totalOutputChars)}</strong></span>
                ${tokenPart}
                <span>总耗时 <strong>${formatDurationShort(summary.totalDurationMs)}</strong></span>
            </div>
            <div class="stti-stats-pills">${srcPills}</div>
        `;
    }

    function updateFab() {
        const all = store.getRecords();
        const hasPending = all.some(r => r.status === 'pending');
        fab.classList.toggle('stti-fab-pending', hasPending);
        fab.classList.toggle('stti-fab-paused', !store.isEnabled());
        const countEl = fab.querySelector('.stti-fab-count');
        if (countEl) countEl.textContent = String(all.length);
    }

    function renderList() {
        const items = getFilteredRecords();
        if (selectedId === null && items.length > 0) {
            selectedId = items[0].id;
        } else if (selectedId !== null && !items.some(r => r.id === selectedId)) {
            selectedId = items[0]?.id ?? null;
        }

        if (items.length === 0) {
            listEl.innerHTML = `<div class="stti-list-empty">暂无匹配的请求记录</div>`;
            return;
        }

        listEl.innerHTML = items.map(r => {
            const active = r.id === selectedId ? 'active' : '';
            const errInfo = r.status === 'error' ? describeErrorStatus(r) : null;
            const statusIcon = r.status === 'pending'
                ? '<span class="stti-status stti-st-pending">进行中…</span>'
                : r.status === 'success'
                    ? '<span class="stti-status stti-st-ok">成功</span>'
                    : r.status === 'aborted'
                        ? '<span class="stti-status stti-st-abort">已中止</span>'
                        : `<span class="stti-status stti-st-err" title="${escapeHtml(errInfo.headerSuffix)}">${escapeHtml(errInfo.badgeText)}</span>`;
            const outChars = r.rawReply.length + getToolCallsCharCount(r.toolCalls);
            const tm = computeTimingMetrics(r);
            const usageStr = r.usage
                ? (r.usage.completionTokens !== undefined
                    ? `↑${(r.usage.promptTokens ?? 0).toLocaleString()} ↓${r.usage.completionTokens.toLocaleString()}`
                    : `↑${(r.usage.promptTokens ?? r.usage.totalTokens ?? 0).toLocaleString()}`)
                : `入${formatChars(r.totalInputChars)} · 出${formatChars(outChars)}`;
            const ttftBadge = tm.ttftMs !== null ? `<span class="stti-mini-metric" title="首字延迟 TTFT">首${formatDurationShort(tm.ttftMs)}</span>` : '';
            const cacheBadge = tm.cacheHitPct !== null ? `<span class="stti-mini-cache" title="服务端回报前缀缓存命中率">缓${tm.cacheHitPct}%</span>` : '';

            return `
                <div class="stti-item ${active}" data-id="${r.id}" data-category="${escapeHtml(getRecordCategoryId(r))}">
                    <div class="stti-item-top">
                        <span class="stti-badge ${escapeHtml(r.badgeClass)}">${escapeHtml(r.taskLabel)}</span>
                        <span class="stti-time">${formatTime(r.startedAt)}</span>
                    </div>
                    <div class="stti-item-model" title="${escapeHtml(r.model)}">
                        ${escapeHtml(r.model || '(未指定模型)')}
                    </div>
                    <div class="stti-item-meta">
                        <span>${r.stream ? '流式' : '非流'}</span>
                        <span>${usageStr}</span>
                        <span>${formatDuration(r.durationMs)}</span>
                        ${ttftBadge}
                        ${cacheBadge}
                        ${statusIcon}
                    </div>
                </div>
            `;
        }).join('');
    }

    function renderReplyTab(r) {
        const parts = [];

        if (r.errorMessage) {
            const errInfo = describeErrorStatus(r);
            parts.push(`
                <div class="stti-card stti-card-error">
                    <div class="stti-card-head">
                        <strong>报错信息 (${escapeHtml(errInfo.headerSuffix)})</strong>
                        <button type="button" class="stti-btn-mini" data-copy-field="error">复制</button>
                    </div>
                    <pre class="stti-pre">${escapeHtml(r.errorMessage)}</pre>
                </div>
            `);
        }

        if (r.reasoning) {
            parts.push(`
                <details class="stti-card stti-card-think" open>
                    <summary class="stti-card-head">
                        <strong>思考过程 / Reasoning (${formatChars(r.reasoning.length)})</strong>
                        <button type="button" class="stti-btn-mini" data-copy-field="reasoning">复制思考</button>
                    </summary>
                    <pre class="stti-pre">${escapeHtml(r.reasoning)}</pre>
                </details>
            `);
        }

        if (r.toolCalls && r.toolCalls.length > 0) {
            const toolsHtml = r.toolCalls.map((tc, i) => {
                const rawArgs = tc?.function?.arguments ?? tc?.arguments ?? tc;
                const readableFields = extractReadableToolFields(rawArgs);
                const readableBlock = readableFields
                    ? `<div class="stti-tool-readable">${readableFields.map(f => `
                        <div class="stti-tool-field">
                            <div class="stti-sub-label">${escapeHtml(f.key)} (${formatChars(f.value.length)})</div>
                            <pre class="stti-pre">${escapeHtml(f.value)}</pre>
                        </div>
                    `).join('')}</div>
                    <details class="stti-tool-raw-details">
                        <summary class="stti-sub-label">查看原始 JSON 参数</summary>
                        <pre class="stti-pre">${escapeHtml(prettyMaybeJson(rawArgs))}</pre>
                    </details>`
                    : `<pre class="stti-pre">${escapeHtml(prettyMaybeJson(rawArgs))}</pre>`;
                return `
                <div class="stti-tool-item">
                    <div class="stti-tool-head">
                        <span>#${i + 1} <strong>${escapeHtml(tc?.function?.name || tc?.name || 'unknown_tool')}</strong> ${tc?.id ? `<code>${escapeHtml(tc.id)}</code>` : ''}</span>
                        <div class="stti-card-actions">
                            ${readableFields ? `<button type="button" class="stti-btn-mini" data-copy-tool-readable="${i}">复制可读文本</button>` : ''}
                            <button type="button" class="stti-btn-mini" data-copy-tool-call="${i}">复制 JSON</button>
                        </div>
                    </div>
                    ${readableBlock}
                </div>
            `;
            }).join('');
            parts.push(`
                <div class="stti-card stti-card-tools">
                    <div class="stti-card-head">
                        <strong>工具调用 (Tool Calls · ${r.toolCalls.length} 个 · ${formatChars(getToolCallsCharCount(r.toolCalls))})</strong>
                    </div>
                    ${toolsHtml}
                </div>
            `);
        }

        parts.push(`
            <div class="stti-card">
                <div class="stti-card-head">
                    <strong>原始未美化回复 (${formatChars(r.rawReply.length)}${r.finishReason ? ` · finish: ${escapeHtml(r.finishReason)}` : ''})</strong>
                    <div class="stti-card-actions">
                        <button type="button" class="stti-btn-mini" data-copy-field="rawReply">复制全文</button>
                    </div>
                </div>
                <pre class="stti-pre">${r.rawReply ? escapeHtml(r.rawReply) : (r.status === 'pending' ? '(正在等待模型返回…)' : '(无文本正文输出，请查看上方工具调用或原始响应包)')}</pre>
            </div>
        `);

        return parts.join('');
    }

    function renderInputMsgCards(r) {
        const kw = msgSearchQuery.trim().toLowerCase();
        const totalMsgChars = r.messages.reduce((s, m) => s + m.chars, 0) || 1;

        const filteredMsgs = r.messages.filter(m => {
            if (msgRoleFilter !== 'all' && m.role !== msgRoleFilter) return false;
            if (kw) {
                const hay = `${m.role} ${m.name || ''} ${m.content} ${m.toolCalls ? JSON.stringify(m.toolCalls) : ''}`.toLowerCase();
                if (!hay.includes(kw)) return false;
            }
            return true;
        });

        const msgCards = filteredMsgs.map(m => {
            const key = `${r.id}:${m.index}`;
            const isLong = m.content.length > 420 || Boolean(m.toolCalls?.length);
            const isExpanded = expandAllMsgs || expandedMsgKeys.has(key) || !isLong;
            const pct = Math.min(100, Math.max(1, Math.round((m.chars / totalMsgChars) * 100)));
            const remainChars = Math.max(0, m.content.length - 420);
            const shownText = isExpanded
                ? (m.content || (m.toolCalls?.length ? `（纯工具调用消息，共 ${m.toolCalls.length} 个 tool_call）` : ''))
                : remainChars > 0
                    ? `${m.content.slice(0, 420)}\n…（已折叠剩余 ${remainChars.toLocaleString()} 字${m.toolCalls?.length ? ` 及 ${m.toolCalls.length} 个工具调用` : ''}，点右侧「展开全文」查看 100% 完整内容）`
                    : `${m.content ? `${m.content}\n` : ''}…（含 ${m.toolCalls.length} 个工具调用，点右侧「展开全文」查看完整参数）`;

            return `
                <div class="stti-msg-card">
                    <div class="stti-msg-head">
                        <div class="stti-msg-title">
                            <span class="stti-role stti-role-${escapeHtml(m.role)}">${escapeHtml(m.role)}</span>
                            <span class="stti-msg-idx">#${m.index}${m.name ? ` · ${escapeHtml(m.name)}` : ''}</span>
                            <span class="stti-msg-size">${formatChars(m.chars)} (${pct}%)</span>
                        </div>
                        <div class="stti-card-actions">
                            ${isLong ? `<button type="button" class="stti-btn-mini" data-toggle-msg="${key}">${isExpanded ? '折叠' : '展开全文'}</button>` : ''}
                            <button type="button" class="stti-btn-mini" data-copy-msg="${m.index}">复制</button>
                        </div>
                    </div>
                    <div class="stti-bar"><div class="stti-bar-fill" style="width:${pct}%"></div></div>
                    <pre class="stti-pre">${escapeHtml(shownText)}</pre>
                    ${isExpanded && m.toolCalls?.length ? `<pre class="stti-pre stti-pre-sub">${escapeHtml(JSON.stringify(m.toolCalls, null, 2))}</pre>` : ''}
                </div>
            `;
        }).join('');

        return msgCards || '<div class="stti-list-empty">没有匹配该过滤条件的输入消息</div>';
    }

    function updateInputMsgListOnly() {
        const listWrap = detailEl.querySelector('#stti-msg-list');
        if (!listWrap) {
            renderDetail();
            return;
        }
        const r = getFilteredRecords().find(x => x.id === selectedId);
        if (!r) return;
        listWrap.innerHTML = renderInputMsgCards(r);
    }

    function renderInputTab(r) {
        const paramsStr = Object.entries(r.requestParams || {})
            .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
            .join(' | ');

        const toolsBlock = r.tools?.length ? `
            <details class="stti-card">
                <summary class="stti-card-head">
                    <strong>附带工具定义 (tools · ${r.tools.length} 个 · ${formatChars(JSON.stringify(r.tools).length)})</strong>
                    <button type="button" class="stti-btn-mini" data-copy-field="tools">复制 tools</button>
                </summary>
                <pre class="stti-pre">${escapeHtml(JSON.stringify(r.tools, null, 2))}</pre>
            </details>
        ` : '';

        const hintsBlock = r.serverTransformHints?.length ? `
            <div class="stti-notice">
                <div class="stti-notice-title">后端二次转换提示（当前捕获自「浏览器 → 酒馆后端」阶段）</div>
                <ul class="stti-notice-list">
                    ${r.serverTransformHints.map(h => `<li>${escapeHtml(h)}</li>`).join('')}
                </ul>
            </div>
        ` : '';

        const customBodyBlock = (r.customIncludeBody || r.customExcludeBody) ? `
            <details class="stti-card" open>
                <summary class="stti-card-head">
                    <strong>自定义附加/排除请求体参数 (custom_include_body / custom_exclude_body)</strong>
                    <button type="button" class="stti-btn-mini" data-copy-field="customBody">复制</button>
                </summary>
                ${r.customIncludeBody ? `<div class="stti-sub-label">custom_include_body</div><pre class="stti-pre">${escapeHtml(r.customIncludeBody)}</pre>` : ''}
                ${r.customExcludeBody ? `<div class="stti-sub-label">custom_exclude_body</div><pre class="stti-pre">${escapeHtml(r.customExcludeBody)}</pre>` : ''}
            </details>
        ` : '';

        return `
            <div class="stti-input-bar">
                <div class="stti-input-summary">
                    共 <strong>${r.messages.length}</strong> 条消息，总计 <strong>${formatChars(r.totalInputChars)}</strong>
                    ${r.tools?.length ? `（含 ${r.tools.length} 个工具定义）` : ''}
                </div>
                <div class="stti-input-controls">
                    <select class="stti-select" id="stti-role-filter">
                        <option value="all" ${msgRoleFilter === 'all' ? 'selected' : ''}>全部角色</option>
                        <option value="system" ${msgRoleFilter === 'system' ? 'selected' : ''}>system</option>
                        <option value="user" ${msgRoleFilter === 'user' ? 'selected' : ''}>user</option>
                        <option value="assistant" ${msgRoleFilter === 'assistant' ? 'selected' : ''}>assistant</option>
                        <option value="tool" ${msgRoleFilter === 'tool' ? 'selected' : ''}>tool</option>
                    </select>
                    <input type="search" class="stti-search stti-search-sm" id="stti-msg-search" value="${escapeHtml(msgSearchQuery)}" placeholder="在大卡输入中搜索关键词..." />
                    <button type="button" class="stti-btn-mini" data-action="toggle-expand-all">${expandAllMsgs ? '全部折叠' : '全部展开'}</button>
                    <button type="button" class="stti-btn-mini" data-copy-field="allMessages">复制全部输入</button>
                </div>
            </div>
            ${paramsStr ? `<div class="stti-params-line">${escapeHtml(paramsStr)}</div>` : ''}
            ${hintsBlock}
            ${customBodyBlock}
            ${toolsBlock}
            <div class="stti-msg-list" id="stti-msg-list" style="display:flex;flex-direction:column;gap:10px;">${renderInputMsgCards(r)}</div>
        `;
    }

    function renderRawTab(r) {
        return `
            <div class="stti-card">
                <div class="stti-card-head">
                    <strong>原始响应包（已脱敏 · ${escapeHtml(r.responseContentType || 'unknown')}${r.sseChunkCount ? ` · ${r.sseChunkCount} 个 SSE 事件` : ''}）</strong>
                    <button type="button" class="stti-btn-mini" data-copy-field="rawResponsePreview">复制</button>
                </div>
                <pre class="stti-pre">${escapeHtml(r.rawResponsePreview || '(尚无原始响应内容)')}</pre>
            </div>
            <div class="stti-card">
                <div class="stti-card-head">
                    <strong>完整请求体 JSON（已脱敏）</strong>
                    <button type="button" class="stti-btn-mini" data-copy-field="rawRequestBody">复制</button>
                </div>
                <pre class="stti-pre">${escapeHtml(typeof r.rawRequestBody === 'string' ? r.rawRequestBody : JSON.stringify(r.rawRequestBody ?? {}, null, 2))}</pre>
            </div>
        `;
    }

    function resolveCompareBase(r) {
        const all = store.getRecords();
        const chosenId = compareBaseByRec.get(r.id);
        if (chosenId !== undefined) {
            const hit = all.find(x => x.id === chosenId && x.id !== r.id);
            if (hit) return hit;
        }
        return findDefaultCompareTarget(all, r);
    }

    function renderDiffTab(r) {
        const all = store.getRecords();
        const candidates = all.filter(x => x.id !== r.id && Array.isArray(x.messages) && x.messages.length > 0);
        if (candidates.length === 0) {
            return `
                <div class="stti-notice">
                    <div class="stti-notice-title">尚无可供对比的另一条请求</div>
                    <div>至少捕获 2 条带消息输入的请求后，这里会自动对比前后两次发送的完整上下文，一键标出破坏 Prompt Cache 前缀的具体位置。</div>
                </div>
            `;
        }
        const baseRec = resolveCompareBase(r) || candidates[0];
        const cmp = compareRequestInputs(baseRec, r);
        if (!cmp) {
            return `<div class="stti-list-empty">无法生成对比结果</div>`;
        }

        const optHtml = candidates.map(c => {
            const sel = c.id === baseRec.id ? 'selected' : '';
            const label = `#${c.id} [${c.sourceLabel || '请求'}] ${c.model || '(无模型)'} · ${formatTime(c.startedAt)} (${c.messages.length}条 / ${formatCharsShort(c.totalInputChars || 0)})`;
            return `<option value="${c.id}" ${sel}>${escapeHtml(label)}</option>`;
        }).join('');

        const deltaSign = cmp.totalCharDelta >= 0 ? '+' : '';
        const tokDeltaHtml = cmp.promptTokenDelta !== null
            ? `<span class="stti-meta-pill">Prompt Token ${cmp.promptTokenDelta >= 0 ? '+' : ''}${cmp.promptTokenDelta.toLocaleString()}</span>`
            : '';

        const firstBreakSnippetHtml = cmp.firstDiff && cmp.firstDiff.kind !== 'added' ? `
            <div class="stti-diff-break-box">
                <div class="stti-diff-break-line stti-diff-del"><span>基准 #${baseRec.id}</span><code>${escapeHtml(cmp.firstDiff.baseSnippet)}</code></div>
                <div class="stti-diff-break-line stti-diff-add"><span>当前 #${r.id}</span><code>${escapeHtml(cmp.firstDiff.currSnippet)}</code></div>
            </div>
        ` : '';

        const toolsCardHtml = cmp.toolsChanged ? `
            <div class="stti-card stti-card-error">
                <div class="stti-card-head">
                    <strong>🔥 工具定义变动 (tools)</strong>
                    <span>${cmp.toolsChanged.prevCount} → ${cmp.toolsChanged.currCount} 个 (${cmp.toolsChanged.charDelta >= 0 ? '+' : ''}${formatCharsShort(cmp.toolsChanged.charDelta)})</span>
                </div>
                <div class="stti-kv"><div>工具定义位于上下文前缀顶端，变动会令整段 Prompt Cache 从头重建。可切到「完整输入」查看 tools 详情。</div></div>
            </div>
        ` : '';

        const shownRows = diffOnlyChanged ? cmp.rows.filter(row => row.status !== 'same') : cmp.rows;
        const rowsHtml = shownRows.length === 0
            ? `<div class="stti-list-empty">当前筛选下无变动消息（两次请求消息内容完全一致）。</div>`
            : shownRows.map(row => {
                const diffKey = `${baseRec.id}->${r.id}:${row.index}`;
                const autoOpen = Boolean(row.isFirstBreak && row.status === 'modified');
                const isOpenDiff = autoOpen ? !expandedDiffKeys.has(`closed:${diffKey}`) : expandedDiffKeys.has(diffKey);

                const badgeHtml = row.status === 'same'
                    ? (row.inPrefix ? '<span class="stti-diff-tag stti-diff-tag-ok">✓ 缓存前缀</span>' : '<span class="stti-diff-tag">一致</span>')
                    : row.status === 'modified'
                        ? `<span class="stti-diff-tag ${row.isFirstBreak ? 'stti-diff-tag-break' : 'stti-diff-tag-warn'}">${row.isFirstBreak ? '🔥 首次缓存断点' : '已改动'}</span>`
                        : row.status === 'added'
                            ? '<span class="stti-diff-tag stti-diff-tag-add">+ 新增消息</span>'
                            : '<span class="stti-diff-tag stti-diff-tag-del">- 已移除</span>';

                const charDiffStr = row.status === 'same'
                    ? formatCharsShort(row.currChars)
                    : `${formatCharsShort(row.baseChars)} → ${formatCharsShort(row.currChars)} (${row.charDelta >= 0 ? '+' : ''}${formatCharsShort(row.charDelta)})`;

                let bodyHtml = '';
                if (isOpenDiff) {
                    if (row.status === 'modified') {
                        const ld = computeLineDiff(row.baseMsg?.content || '', row.currMsg?.content || '');
                        bodyHtml = `
                            <div class="stti-line-diff">
                                ${ld.hunks.map(h => {
                                    if (h.type === 'skip') return `<div class="stti-dl stti-dl-skip">${escapeHtml(h.text)}</div>`;
                                    const prefix = h.type === 'add' ? '+' : h.type === 'del' ? '-' : ' ';
                                    return `<div class="stti-dl stti-dl-${h.type}"><span class="stti-dl-sign">${prefix}</span><span class="stti-dl-txt">${escapeHtml(h.text)}</span></div>`;
                                }).join('')}
                            </div>
                        `;
                    } else if (row.status === 'added') {
                        const t = row.currMsg?.content || '';
                        bodyHtml = `<pre class="stti-pre stti-diff-add-pre">${escapeHtml(t.length > 2400 ? `${t.slice(0, 2400)}\n…（剩余 ${t.length - 2400} 字请切到「完整输入」查看）` : t)}</pre>`;
                    } else if (row.status === 'removed') {
                        const t = row.baseMsg?.content || '';
                        bodyHtml = `<pre class="stti-pre stti-diff-del-pre">${escapeHtml(t.length > 2400 ? `${t.slice(0, 2400)}\n…（已省略剩余 ${t.length - 2400} 字）` : t)}</pre>`;
                    } else {
                        const t = row.currMsg?.content || '';
                        bodyHtml = `<pre class="stti-pre">${escapeHtml(t.slice(0, 400))}${t.length > 400 ? '…' : ''}</pre>`;
                    }
                }

                return `
                    <div class="stti-msg-card stti-diff-card stti-diff-card-${row.status}${row.isFirstBreak ? ' stti-diff-card-break' : ''}">
                        <div class="stti-msg-head">
                            <div class="stti-msg-title">
                                ${badgeHtml}
                                <span class="stti-role stti-role-${escapeHtml(row.role || 'user')}">${escapeHtml(row.role || 'unknown')}</span>
                                ${row.roleChanged ? `<span class="stti-diff-tag stti-diff-tag-del">原 ${escapeHtml(row.baseRole)}</span>` : ''}
                                <span class="stti-msg-idx">#${row.index}${row.name ? ` · ${escapeHtml(row.name)}` : ''}</span>
                                <span class="stti-msg-size">${escapeHtml(charDiffStr)}</span>
                            </div>
                            <div class="stti-card-actions">
                                <button type="button" class="stti-btn-mini" data-toggle-diff="${escapeHtml(diffKey)}" data-auto-open="${autoOpen ? '1' : '0'}">${isOpenDiff ? '收起对比' : '展开行级差异'}</button>
                            </div>
                        </div>
                        ${bodyHtml}
                    </div>
                `;
            }).join('');

        return `
            <div class="stti-diff-toolbar">
                <label class="stti-diff-picker">
                    <span>对比基准：</span>
                    <select class="stti-select" id="stti-diff-base">${optHtml}</select>
                </label>
                <div class="stti-card-actions">
                    <button type="button" class="stti-btn-mini ${diffOnlyChanged ? 'stti-btn-active' : ''}" data-action="toggle-diff-only">${diffOnlyChanged ? `仅看变动 (${cmp.modifiedCount + cmp.addedCount + cmp.removedCount})` : `显示全部 (${cmp.rows.length})`}</button>
                </div>
            </div>
            <div class="stti-diff-verdict stti-diff-verdict-${cmp.verdict.level}">
                <div class="stti-diff-verdict-top">
                    <strong>${escapeHtml(cmp.verdict.title)}</strong>
                    <div class="stti-card-actions">
                        <span class="stti-meta-pill">有效前缀一致度 ${cmp.effectiveCacheRatio}%</span>
                        <span class="stti-meta-pill">输入变化 ${deltaSign}${formatCharsShort(cmp.totalCharDelta)}</span>
                        ${tokDeltaHtml}
                    </div>
                </div>
                <div class="stti-diff-verdict-desc">${escapeHtml(cmp.verdict.detail)}</div>
                <div class="stti-diff-meter"><div class="stti-diff-meter-fill stti-diff-meter-${cmp.verdict.level}" style="width:${Math.max(2, Math.min(100, cmp.effectiveCacheRatio))}%"></div></div>
                ${firstBreakSnippetHtml}
            </div>
            ${toolsCardHtml}
            <div class="stti-msg-list" style="display:flex;flex-direction:column;gap:8px;">${rowsHtml}</div>
        `;
    }

    function renderDiagTab(r) {
        const tm = computeTimingMetrics(r);
        const timingRow = [
            `总耗时 ${formatDurationShort(tm.durationMs)}`,
            tm.firstByteMs !== null ? `首包 ${formatDurationShort(tm.firstByteMs)}` : '',
            tm.ttftMs !== null ? `首字 TTFT ${formatDurationShort(tm.ttftMs)}` : '',
            tm.thinkingMs !== null ? `思考阶段 ${formatDurationShort(tm.thinkingMs)}` : '',
            tm.firstContentMs !== null && tm.thinkingMs !== null ? `首正文 ${formatDurationShort(tm.firstContentMs)}` : '',
            tm.tokensPerSec !== null ? `速度 ${tm.tokensPerSec} tok/s` : (tm.charsPerSec !== null ? `速度 ~${tm.charsPerSec} 字/s` : ''),
        ].filter(Boolean).join(' · ');
        const cacheRow = tm.cachedTokens !== null || tm.cacheCreationTokens !== null
            ? [
                tm.cachedTokens !== null ? `缓存命中 ${tm.cachedTokens.toLocaleString()} tok${tm.cacheHitPct !== null ? ` (${tm.cacheHitPct}%)` : ''}` : '',
                tm.cacheCreationTokens !== null ? `缓存写入 ${tm.cacheCreationTokens.toLocaleString()} tok` : '',
            ].filter(Boolean).join(' · ')
            : '';

        return `
            <div class="stti-card">
                <div class="stti-card-head"><strong>基础诊断信息</strong></div>
                <div class="stti-kv">
                    <div><span>业务大类：</span><strong>${escapeHtml(r.categoryLabel || '探针/其他')}</strong></div>
                    <div><span>来源归类：</span><strong>${escapeHtml(r.sourceLabel)} / ${escapeHtml(r.taskLabel)}</strong></div>
                    <div><span>通道类型：</span><strong>${r.transport === 'tavern-backend' ? '酒馆后端转发 (Same-Origin · 转换前中间层)' : '浏览器直连外部端点 (Direct External · 最终真实报文)'}</strong></div>
                    <div><span>请求地址：</span><code>${escapeHtml(r.url)}</code></div>
                    <div><span>HTTP 状态：</span><strong>${r.httpStatus ?? '-'} ${escapeHtml(r.httpStatusText)}${r.status === 'error' ? escapeHtml(describeErrorStatus(r).diagNote) : ''}</strong></div>
                    <div><span>流式时间轴：</span><strong>${escapeHtml(timingRow)}</strong></div>
                    ${cacheRow ? `<div><span>缓存统计：</span><strong class="stti-cache-ok">${escapeHtml(cacheRow)}</strong></div>` : ''}
                    <div><span>Token 统计：</span><strong>${r.usage ? escapeHtml(JSON.stringify(r.usage)) : '服务端未返回 usage 字段'}</strong></div>
                    ${r.serverTransformHints?.length ? `<div><span>后端二次转换：</span><strong>${escapeHtml(r.serverTransformHints.join('；'))}</strong></div>` : ''}
                </div>
            </div>
            <div class="stti-card">
                <div class="stti-card-head"><strong>请求头（敏感项已打码）</strong></div>
                <pre class="stti-pre">${escapeHtml(JSON.stringify(r.requestHeaders ?? {}, null, 2))}</pre>
            </div>
            <div class="stti-card">
                <div class="stti-card-head">
                    <strong>JS 调用栈 (Caller Stack · 定位触发插件)</strong>
                    <button type="button" class="stti-btn-mini" data-copy-field="callerStack">复制</button>
                </div>
                <pre class="stti-pre">${escapeHtml((r.callerStack || []).join('\n') || '(无调用栈)')}</pre>
            </div>
        `;
    }

    function renderDetail() {
        const items = getFilteredRecords();
        const r = items.find(x => x.id === selectedId);
        if (!r) {
            detailEl.innerHTML = `<div class="stti-empty">请选择左侧任意一条请求记录查看完整输入与原始回复。</div>`;
            return;
        }

        const outChars = r.rawReply.length + getToolCallsCharCount(r.toolCalls);
        const tm = computeTimingMetrics(r);
        const timingBadge = formatTimingBadge(r);
        const usageBadge = r.usage
            ? (r.usage.completionTokens !== undefined
                ? `Token: ↑${(r.usage.promptTokens ?? '?').toLocaleString()} / ↓${r.usage.completionTokens.toLocaleString()}${r.usage.reasoningTokens ? ` (思考 ${r.usage.reasoningTokens})` : ''}`
                : `Token: ↑${(r.usage.promptTokens ?? r.usage.totalTokens ?? '?').toLocaleString()}`)
            : `输入 ${formatChars(r.totalInputChars)} · 输出 ${formatChars(outChars)}`;
        const cachePill = tm.cacheHitPct !== null
            ? `<span class="stti-meta-pill stti-meta-pill-cache" title="服务端回报的 Prompt Cache 命中率">缓存命中 ${tm.cacheHitPct}%</span>`
            : (tm.cacheCreationTokens !== null ? `<span class="stti-meta-pill stti-meta-pill-cache">缓存写入 ${tm.cacheCreationTokens.toLocaleString()}</span>` : '');

        let tabContent = '';
        if (activeTab === 'reply') tabContent = renderReplyTab(r);
        else if (activeTab === 'input') tabContent = renderInputTab(r);
        else if (activeTab === 'diff') tabContent = renderDiffTab(r);
        else if (activeTab === 'raw') tabContent = renderRawTab(r);
        else tabContent = renderDiagTab(r);

        detailEl.innerHTML = `
            <div class="stti-detail-head">
                <div class="stti-detail-title">
                    <button type="button" class="stti-btn-mini stti-back-btn" data-action="back-to-list">← 返回列表</button>
                    <span class="stti-badge ${escapeHtml(r.badgeClass)}">${escapeHtml(r.taskLabel)}</span>
                    <strong>#${r.id} ${escapeHtml(r.model || '(未指定模型)')}</strong>
                    <span class="stti-meta-pill">${r.stream ? '流式 SSE' : '非流式'}</span>
                    <span class="stti-meta-pill">${formatDuration(r.durationMs)}</span>
                    ${timingBadge ? `<span class="stti-meta-pill stti-meta-pill-timing">${escapeHtml(timingBadge)}</span>` : ''}
                    ${cachePill}
                    <span class="stti-meta-pill">${escapeHtml(usageBadge)}</span>
                </div>
                <div class="stti-detail-actions">
                    <button type="button" class="stti-btn-mini stti-btn-help" data-action="copy-help-card" title="复制不含聊天正文、已自动脱敏的精简 Markdown 诊断卡片，可直接贴进 Discord 论坛求助">复制求助卡</button>
                    <button type="button" class="stti-btn-mini" data-action="export-single-md">导出 MD</button>
                    <button type="button" class="stti-btn-mini" data-action="export-single-json">导出 JSON</button>
                </div>
            </div>
            <div class="stti-tabs">
                <button type="button" class="stti-tab ${activeTab === 'reply' ? 'active' : ''}" data-tab="reply">原始回复</button>
                <button type="button" class="stti-tab ${activeTab === 'input' ? 'active' : ''}" data-tab="input">完整输入 (${r.messages.length})</button>
                <button type="button" class="stti-tab ${activeTab === 'diff' ? 'active' : ''}" data-tab="diff">缓存对比</button>
                <button type="button" class="stti-tab ${activeTab === 'raw' ? 'active' : ''}" data-tab="raw">原始响应包</button>
                <button type="button" class="stti-tab ${activeTab === 'diag' ? 'active' : ''}" data-tab="diag">调用诊断</button>
            </div>
            <div class="stti-detail-scroll">${tabContent}</div>
        `;
    }

    function renderAll() {
        updateFab();
        toggleBtn.textContent = store.isEnabled() ? '暂停录制' : '恢复录制';
        toggleBtn.classList.toggle('stti-btn-warn', !store.isEnabled());
        if (!isOpen) return;
        renderFilterBars();
        renderStatsBar();
        renderList();
        renderDetail();
    }

    function open() {
        isOpen = true;
        if (layoutMode === 'portrait') {
            mobileView = 'list';
        }
        // 打开时置于 body 末尾，确保在 z-index 同为 2147483647 时稳压第三方悬浮球/看板娘之上
        if (overlay.parentNode === document.body && document.body.lastElementChild !== overlay) {
            document.body.appendChild(overlay);
        }
        overlay.classList.remove('stti-hidden');
        applyDynamicLayout();
        renderAll();
    }

    function close() {
        isOpen = false;
        overlay.classList.add('stti-hidden');
    }

    // 事件绑定
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) {
            close();
            return;
        }
        const target = e.target.closest('button, .stti-item');
        if (!target) return;

        if (target.classList.contains('stti-item')) {
            selectedId = Number(target.dataset.id);
            if (layoutMode === 'portrait') {
                mobileView = 'detail';
                modalEl.dataset.mobileView = 'detail';
            }
            renderList();
            renderDetail();
            return;
        }

        if (target.dataset.filter) {
            filterCategory = target.dataset.filter;
            // 若当前已选的二级来源在新大类下没有记录，自动重置来源筛选避免落入空列表
            if (filterSourceLabel !== 'all' && getFilteredRecords({ category: filterCategory, sourceLabel: filterSourceLabel }).length === 0) {
                filterSourceLabel = 'all';
            }
            renderFilterBars();
            renderStatsBar();
            renderList();
            renderDetail();
            return;
        }

        if (target.dataset.sourceFilter !== undefined) {
            filterSourceLabel = target.dataset.sourceFilter;
            // 若选中的具体插件在当前大类下无记录，自动切回「全部」跨大类展示该插件全部请求
            if (filterSourceLabel !== 'all' && filterCategory !== 'all' && filterCategory !== 'error' &&
                getFilteredRecords({ category: filterCategory, sourceLabel: filterSourceLabel }).length === 0) {
                filterCategory = 'all';
            }
            renderFilterBars();
            renderStatsBar();
            renderList();
            renderDetail();
            return;
        }

        if (target.dataset.tab) {
            activeTab = target.dataset.tab;
            renderDetail();
            return;
        }

        if (target.dataset.toggleMsg) {
            const k = target.dataset.toggleMsg;
            if (expandedMsgKeys.has(k)) expandedMsgKeys.delete(k);
            else expandedMsgKeys.add(k);
            renderDetail();
            return;
        }

        if (target.dataset.toggleDiff) {
            const k = target.dataset.toggleDiff;
            const autoOpen = target.dataset.autoOpen === '1';
            if (autoOpen) {
                const ck = `closed:${k}`;
                if (expandedDiffKeys.has(ck)) expandedDiffKeys.delete(ck);
                else expandedDiffKeys.add(ck);
            } else {
                if (expandedDiffKeys.has(k)) expandedDiffKeys.delete(k);
                else expandedDiffKeys.add(k);
            }
            renderDetail();
            return;
        }

        const currentRec = store.getRecords().find(r => r.id === selectedId);

        if (target.dataset.copyMsg !== undefined && currentRec) {
            const idx = Number(target.dataset.copyMsg);
            const msg = currentRec.messages[idx];
            if (msg) copyText(msg.content, target);
            return;
        }

        if (target.dataset.copyToolReadable !== undefined && currentRec) {
            const idx = Number(target.dataset.copyToolReadable);
            const tc = currentRec.toolCalls?.[idx];
            const fields = tc ? extractReadableToolFields(tc?.function?.arguments ?? tc?.arguments ?? tc) : null;
            if (fields) {
                copyText(fields.map(f => `[${f.key}]\n${f.value}`).join('\n\n'), target);
            }
            return;
        }

        if (target.dataset.copyToolCall !== undefined && currentRec) {
            const idx = Number(target.dataset.copyToolCall);
            const tc = currentRec.toolCalls?.[idx];
            if (tc) copyText(prettyMaybeJson(tc?.function?.arguments ?? tc?.arguments ?? tc), target);
            return;
        }

        if (target.dataset.copyField && currentRec) {
            const f = target.dataset.copyField;
            if (f === 'error') copyText(currentRec.errorMessage, target);
            else if (f === 'reasoning') copyText(currentRec.reasoning, target);
            else if (f === 'rawReply') copyText(currentRec.rawReply, target);
            else if (f === 'tools') copyText(JSON.stringify(currentRec.tools ?? [], null, 2), target);
            else if (f === 'customBody') {
                const blocks = [];
                if (currentRec.customIncludeBody) blocks.push(`# custom_include_body\n${currentRec.customIncludeBody}`);
                if (currentRec.customExcludeBody) blocks.push(`# custom_exclude_body\n${currentRec.customExcludeBody}`);
                copyText(blocks.join('\n\n'), target);
            }
            else if (f === 'allMessages') {
                const txt = currentRec.messages.map(m => `=== [${m.index}] ${m.role}${m.name ? ` (${m.name})` : ''} ===\n${m.content}`).join('\n\n');
                copyText(txt, target);
            } else if (f === 'rawResponsePreview') copyText(currentRec.rawResponsePreview, target);
            else if (f === 'rawRequestBody') copyText(typeof currentRec.rawRequestBody === 'string' ? currentRec.rawRequestBody : JSON.stringify(currentRec.rawRequestBody ?? {}, null, 2), target);
            else if (f === 'callerStack') copyText((currentRec.callerStack || []).join('\n'), target);
            return;
        }

        const action = target.dataset.action;
        if (action === 'close') close();
        else if (action === 'toggle-stats') {
            showStatsBar = !showStatsBar;
            renderStatsBar();
        } else if (action === 'toggle-diff-only') {
            diffOnlyChanged = !diffOnlyChanged;
            renderDetail();
        } else if (action === 'copy-help-card' && currentRec) {
            const baseRec = resolveCompareBase(currentRec);
            const cmp = baseRec ? compareRequestInputs(baseRec, currentRec) : null;
            copyText(buildDiagnosticCardMarkdown(currentRec, cmp), target);
        } else if (action === 'back-to-list') {
            mobileView = 'list';
            modalEl.dataset.mobileView = 'list';
            renderList();
        }
        else if (action === 'clear') {
            store.clear();
            selectedId = null;
            filterSourceLabel = 'all';
            mobileView = 'list';
            modalEl.dataset.mobileView = 'list';
            expandedMsgKeys.clear();
            expandedDiffKeys.clear();
            compareBaseByRec.clear();
            renderAll();
        } else if (action === 'toggle-capture') {
            const next = !store.isEnabled();
            store.setEnabled(next);
            options.onSettingsChange?.({ enabled: next });
        } else if (action === 'toggle-expand-all') {
            expandAllMsgs = !expandAllMsgs;
            renderDetail();
        } else if (action === 'export-json') {
            const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            downloadFile(`st-traffic-safe-${ts}.json`, store.buildSafeExportJson(getFilteredRecords()), 'application/json;charset=utf-8');
        } else if (action === 'export-md') {
            const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            downloadFile(`st-traffic-safe-${ts}.md`, store.buildSafeExportMarkdown(getFilteredRecords()), 'text/markdown;charset=utf-8');
        } else if (action === 'export-single-json' && currentRec) {
            downloadFile(`st-request-${currentRec.id}.json`, store.buildSafeExportJson([currentRec]), 'application/json;charset=utf-8');
        } else if (action === 'export-single-md' && currentRec) {
            downloadFile(`st-request-${currentRec.id}.md`, store.buildSafeExportMarkdown([currentRec]), 'text/markdown;charset=utf-8');
        }
    });

    listSearchEl.addEventListener('input', () => {
        searchQuery = listSearchEl.value;
        renderList();
        renderDetail();
    });

    detailEl.addEventListener('change', (e) => {
        if (e.target.id === 'stti-role-filter') {
            msgRoleFilter = e.target.value;
            updateInputMsgListOnly();
        } else if (e.target.id === 'stti-diff-base' && selectedId !== null) {
            compareBaseByRec.set(selectedId, Number(e.target.value));
            renderDetail();
        }
    });

    detailEl.addEventListener('input', (e) => {
        if (e.target.id === 'stti-msg-search') {
            msgSearchQuery = e.target.value;
            updateInputMsgListOnly();
        }
    });

    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isOpen) close();
    });

    store.subscribe(() => {
        if (!isOpen) {
            updateFab();
            return;
        }
        // 当用户在搜索框打字或展开下拉菜单时避免重绘打断焦点（兼容流式刷新期间切换对比基准）
        const activeId = document.activeElement?.id;
        if (activeId === 'stti-msg-search' || activeId === 'stti-list-search' || activeId === 'stti-diff-base' || activeId === 'stti-role-filter') {
            updateFab();
            renderFilterBars();
            renderList();
            return;
        }
        renderAll();
    });

    return {
        open,
        close,
        setShowFab: (v) => {
            showFab = Boolean(v);
            fab.classList.toggle('stti-hidden', !showFab);
        },
        refresh: renderAll,
    };
}
