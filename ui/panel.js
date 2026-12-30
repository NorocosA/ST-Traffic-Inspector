/**
 * 请求透视镜可视化面板 UI（零外部依赖，兼容桌面端、分屏与移动端竖屏）。
 * v1.4.0：复用 core/render-shared.js，支持离线 JSON 导入回放、缓存断点归因、自动体检条、网络层单次干跑与自定义归类规则。
 */

import {
    analyzeCacheBreakAttribution,
    buildDiagnosticCardMarkdown,
    compareRequestInputs,
    computeTimingMetrics,
    describeErrorStatus,
    diagnoseRecord,
    findDefaultCompareTarget,
    formatDurationShort,
    formatTimingBadge,
    getToolCallsCharCount,
    summarizeSessionRecords,
} from '../core/analytics.js';
import {
    buildSharedExportMarkdown,
    copyTextWithFeedback,
    downloadTextFile,
    escapeHtml,
    extractReadableToolFields,
    formatChars,
    formatDuration,
    formatTime,
    getRecordCategoryId,
    parseImportedTrafficJson,
    prettyMaybeJson,
    renderCustomRulesBarHtml,
    renderDiagnosticHintsHtml,
    renderDiffTabSharedHtml,
    renderStatsBarContentHtml,
    renderStatusBadgeHtml,
    renderToolCallsCardHtml,
} from '../core/render-shared.js';
import { applyCustomRulesToRecord } from '../core/rules.js';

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
    let filterSourceLabel = 'all'; // 'all' 或具体插件 sourceLabel
    let searchQuery = '';
    let msgRoleFilter = 'all';
    let msgSearchQuery = '';
    let expandedMsgKeys = new Set();
    let expandAllMsgs = false;
    let showStatsBar = false;
    let showRulesBar = false;
    let compareBaseByRec = new Map();
    let diffOnlyChanged = true;
    let expandedDiffKeys = new Set();
    let showFab = options.showFab ?? true;
    let layoutMode = 'wide'; // 'wide' | 'compact' | 'portrait'
    let mobileView = 'list'; // 'list' | 'detail'
    /** @type {{ records: Array<any>, meta: any } | null} */
    let replaySession = null;
    let importFeedbackMsg = '';

    function getActiveRecords() {
        return replaySession ? replaySession.records : store.getRecords();
    }

    // 1. 悬浮按钮（可拖拽）
    const fab = document.createElement('button');
    fab.id = 'stti-fab';
    fab.type = 'button';
    fab.title = '打开请求透视镜 (Traffic Inspector)';
    fab.innerHTML = `<span class="stti-fab-dot"></span><span class="stti-fab-label">透视</span><span class="stti-fab-count">0</span>`;
    if (!showFab) fab.classList.add('stti-hidden');
    document.body.appendChild(fab);

    const FAB_POS_KEY = 'stti_fab_pos_v1';
    let fabRight = 18;
    let fabBottomOffset = 218;
    try {
        const savedPos = JSON.parse(localStorage.getItem(FAB_POS_KEY) || 'null');
        if (savedPos && Number.isFinite(savedPos.right) && Number.isFinite(savedPos.bottom)) {
            fabRight = savedPos.right;
            fabBottomOffset = savedPos.bottom;
        }
    } catch {
        // 忽略本地存储异常
    }

    function getViewportOffsetTop() {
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
                // ignore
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
                    <span class="stti-subtitle">完整输入 & 原始未美化回复（已自动脱敏 Key · 支持拖入 JSON 回放）</span>
                </div>
                <div class="stti-header-actions">
                    <button type="button" class="stti-btn" data-action="arm-dry-run" title="拦截下一次发送（在发往上游前中止，0 Token 消耗，可看改写/转义后的最终报文）">🧪 干跑一包</button>
                    <button type="button" class="stti-btn" data-action="toggle-stats" title="按大类/插件汇总本轮调用次数与开销">📊 统计</button>
                    <button type="button" class="stti-btn" data-action="toggle-rules" title="配置自定义归类规则（按插件名/域名/关键词归入 7 大类）">🏷️ 规则</button>
                    <button type="button" class="stti-btn" data-action="import-json" title="导入他人或历史导出的脱敏 JSON / JSONL 文件离线回放">📂 导入</button>
                    <button type="button" class="stti-btn" data-action="toggle-capture">暂停录制</button>
                    <button type="button" class="stti-btn" data-action="export-md" title="导出可读 Markdown 脱敏排查报告">导出 MD</button>
                    <button type="button" class="stti-btn" data-action="export-json" title="导出完整 JSON 脱敏数据">导出 JSON</button>
                    <button type="button" class="stti-btn stti-btn-danger" data-action="clear">清空</button>
                    <button type="button" class="stti-btn stti-btn-close" data-action="close" title="关闭 (ESC)">✕</button>
                </div>
                <input type="file" id="stti-import-file" accept=".json,.jsonl,application/json" style="display:none;" />
            </div>

            <div class="stti-replay-banner stti-hidden" id="stti-replay-banner"></div>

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
                <div class="stti-rules-bar stti-hidden" id="stti-rules-bar"></div>
            </div>

            <div class="stti-body">
                <aside class="stti-sidebar">
                    <div class="stti-list" id="stti-list"></div>
                </aside>
                <section class="stti-detail" id="stti-detail">
                    <div class="stti-empty">发送任意消息后，这里会按大类自动归集主对话、记忆库、剧情/变量、改写、生图/语音及向量重排请求；也可以点击右上角「📂 导入」或直接拖入脱敏 JSON 离线回放。</div>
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
    const rulesBarEl = overlay.querySelector('#stti-rules-bar');
    const replayBannerEl = overlay.querySelector('#stti-replay-banner');
    const importFileInput = overlay.querySelector('#stti-import-file');
    const dryRunBtn = overlay.querySelector('[data-action="arm-dry-run"]');
    const statsBtn = overlay.querySelector('[data-action="toggle-stats"]');
    const rulesBtn = overlay.querySelector('[data-action="toggle-rules"]');
    const toggleBtn = overlay.querySelector('[data-action="toggle-capture"]');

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

    function getFilteredRecords(opts = {}) {
        const catFilter = opts.category ?? filterCategory;
        const srcFilter = opts.sourceLabel ?? filterSourceLabel;
        const all = getActiveRecords();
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
                const hay = `${r.model} ${r.categoryLabel || ''} ${r.sourceLabel} ${r.taskLabel} ${r.errorMessage} ${(r.rawReply || '').slice(0, 600)} ${tcText}`.toLowerCase();
                if (!hay.includes(kw)) return false;
            }
            return true;
        });
    }

    function renderReplayBanner() {
        if (!replayBannerEl) return;
        if (!replaySession && !importFeedbackMsg) {
            replayBannerEl.classList.add('stti-hidden');
            return;
        }
        replayBannerEl.classList.remove('stti-hidden');
        if (replaySession) {
            const m = replaySession.meta;
            const liveCount = store.getRecords().length;
            replayBannerEl.classList.remove('stti-replay-error');
            replayBannerEl.innerHTML = `
                <div class="stti-replay-info">
                    <strong>📂 离线回放模式</strong>
                    <span>正在查看 <code>${escapeHtml(m.filename)}</code>（共 ${m.count} 条${m.wireLevel ? ' · 反代最终报文' : ''}；本机实时录制仍在后台保留 ${liveCount} 条）</span>
                </div>
                <div class="stti-card-actions">
                    <button type="button" class="stti-btn-mini" data-action="import-json">更换文件</button>
                    <button type="button" class="stti-btn-mini stti-btn-active" data-action="exit-replay">返回实时录制</button>
                </div>
            `;
        } else {
            replayBannerEl.classList.add('stti-replay-error');
            replayBannerEl.innerHTML = `
                <div class="stti-replay-info">
                    <strong>⚠️ 导入失败</strong>
                    <span>${escapeHtml(importFeedbackMsg)}</span>
                </div>
                <button type="button" class="stti-btn-mini" data-action="dismiss-import-error">关闭</button>
            `;
        }
    }

    function renderFilterBars() {
        const all = getActiveRecords();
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
        const summary = summarizeSessionRecords(getActiveRecords());
        statsBarEl.innerHTML = renderStatsBarContentHtml(summary, filterSourceLabel, 'stti-');
    }

    function renderRulesBar() {
        if (!rulesBarEl) return;
        const rules = store.getCustomRules();
        rulesBtn?.classList.toggle('stti-btn-active', showRulesBar);
        if (rulesBtn) {
            rulesBtn.textContent = rules.length > 0 ? `🏷️ 规则 (${rules.length})` : '🏷️ 规则';
        }
        if (!showRulesBar) {
            rulesBarEl.classList.add('stti-hidden');
            return;
        }
        rulesBarEl.classList.remove('stti-hidden');
        rulesBarEl.innerHTML = renderCustomRulesBarHtml(rules, 'stti-');
    }

    function updateFab() {
        const all = store.getRecords();
        const hasPending = all.some(r => r.status === 'pending');
        const isArmed = store.isDryRunArmed();
        fab.classList.toggle('stti-fab-pending', hasPending);
        fab.classList.toggle('stti-fab-paused', !store.isEnabled());
        fab.classList.toggle('stti-fab-dryrun', isArmed);
        const labelEl = fab.querySelector('.stti-fab-label');
        if (labelEl) labelEl.textContent = isArmed ? '干跑待拦' : '透视';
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
            const statusIcon = renderStatusBadgeHtml(r, 'stti-');
            const outChars = (r.rawReply || '').length + getToolCallsCharCount(r.toolCalls);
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
            parts.push(renderToolCallsCardHtml(r.toolCalls, 'stti-'));
        }

        const emptyReplyText = r.status === 'dry-run' || r.dryRun
            ? '(网络层干跑预览：本包已在发往上游前拦截，未产生真实模型回复，请切换至「完整输入」或「缓存对比」核验最终发包内容)'
            : (r.status === 'pending' ? '(正在等待模型返回…)' : '(无文本正文输出，请查看上方工具调用或原始响应包)');

        parts.push(`
            <div class="stti-card">
                <div class="stti-card-head">
                    <strong>原始未美化回复 (${formatChars((r.rawReply || '').length)}${r.finishReason ? ` · finish: ${escapeHtml(r.finishReason)}` : ''})</strong>
                    <div class="stti-card-actions">
                        <button type="button" class="stti-btn-mini" data-copy-field="rawReply">复制全文</button>
                    </div>
                </div>
                <pre class="stti-pre">${r.rawReply ? escapeHtml(r.rawReply) : emptyReplyText}</pre>
            </div>
        `);

        return parts.join('');
    }

    function renderInputMsgCards(r) {
        const kw = msgSearchQuery.trim().toLowerCase();
        const totalMsgChars = (r.messages || []).reduce((s, m) => s + (m.chars || 0), 0) || 1;

        const filteredMsgs = (r.messages || []).filter(m => {
            if (msgRoleFilter !== 'all' && m.role !== msgRoleFilter) return false;
            if (kw) {
                const hay = `${m.role} ${m.name || ''} ${m.content} ${m.toolCalls ? JSON.stringify(m.toolCalls) : ''}`.toLowerCase();
                if (!hay.includes(kw)) return false;
            }
            return true;
        });

        const msgCards = filteredMsgs.map(m => {
            const key = `${r.id}:${m.index}`;
            const isLong = (m.content || '').length > 420 || Boolean(m.toolCalls?.length);
            const isExpanded = expandAllMsgs || expandedMsgKeys.has(key) || !isLong;
            const pct = Math.min(100, Math.max(1, Math.round(((m.chars || 0) / totalMsgChars) * 100)));
            const remainChars = Math.max(0, (m.content || '').length - 420);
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
                    共 <strong>${(r.messages || []).length}</strong> 条消息，总计 <strong>${formatChars(r.totalInputChars)}</strong>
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
        const all = getActiveRecords();
        const chosenId = compareBaseByRec.get(r.id);
        if (chosenId !== undefined) {
            const hit = all.find(x => x.id === chosenId && x.id !== r.id);
            if (hit) return hit;
        }
        return findDefaultCompareTarget(all, r);
    }

    function renderDiffTab(r) {
        const all = getActiveRecords();
        const baseRec = resolveCompareBase(r);
        return renderDiffTabSharedHtml({
            record: r,
            allRecords: all,
            baseRec,
            diffOnlyChanged,
            expandedDiffKeys,
            clsPrefix: 'stti-',
            selectId: 'stti-diff-base',
        });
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
        const wiCount = r.contextSnapshot?.worldInfoEntries?.length || 0;

        return `
            <div class="stti-card">
                <div class="stti-card-head"><strong>基础诊断信息</strong></div>
                <div class="stti-kv">
                    <div><span>业务大类：</span><strong>${escapeHtml(r.categoryLabel || '探针/其他')}</strong></div>
                    <div><span>来源归类：</span><strong>${escapeHtml(r.sourceLabel)} / ${escapeHtml(r.taskLabel)}${r.customRuleId ? '（自定义规则命中）' : ''}</strong></div>
                    <div><span>通道类型：</span><strong>${r.transport === 'local-reverse-proxy' ? '本地反代最终真实报文' : (r.transport === 'tavern-backend' ? '酒馆后端转发 (Same-Origin · 转换前中间层)' : '浏览器直连外部端点 (Direct External · 最终真实报文)')}</strong></div>
                    <div><span>请求地址：</span><code>${escapeHtml(r.url)}</code></div>
                    <div><span>HTTP 状态：</span><strong>${r.status === 'dry-run' ? '干跑预览已拦截（未发往上游）' : `${r.httpStatus ?? '-'} ${escapeHtml(r.httpStatusText)}${r.status === 'error' ? escapeHtml(describeErrorStatus(r).diagNote) : ''}`}</strong></div>
                    <div><span>流式时间轴：</span><strong>${escapeHtml(timingRow)}</strong></div>
                    ${cacheRow ? `<div><span>缓存统计：</span><strong class="stti-cache-ok">${escapeHtml(cacheRow)}</strong></div>` : ''}
                    ${wiCount > 0 ? `<div><span>世界书激活快照：</span><strong>本轮激活 ${wiCount} 条（已接入缓存断点归因）</strong></div>` : ''}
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

        const all = getActiveRecords();
        const baseRec = resolveCompareBase(r);
        const cmpForDiag = baseRec ? compareRequestInputs(baseRec, r) : null;
        const attrForDiag = (baseRec && cmpForDiag) ? analyzeCacheBreakAttribution(baseRec, r, cmpForDiag) : null;
        const diagHints = diagnoseRecord(r, all, cmpForDiag, attrForDiag);

        const outChars = (r.rawReply || '').length + getToolCallsCharCount(r.toolCalls);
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
                <button type="button" class="stti-tab ${activeTab === 'input' ? 'active' : ''}" data-tab="input">完整输入 (${(r.messages || []).length})</button>
                <button type="button" class="stti-tab ${activeTab === 'diff' ? 'active' : ''}" data-tab="diff">缓存对比</button>
                <button type="button" class="stti-tab ${activeTab === 'raw' ? 'active' : ''}" data-tab="raw">原始响应包</button>
                <button type="button" class="stti-tab ${activeTab === 'diag' ? 'active' : ''}" data-tab="diag">调用诊断</button>
            </div>
            <div class="stti-detail-scroll">
                ${renderDiagnosticHintsHtml(diagHints, 'stti-')}
                ${tabContent}
            </div>
        `;
    }

    function renderAll() {
        updateFab();
        toggleBtn.textContent = store.isEnabled() ? '暂停录制' : '恢复录制';
        toggleBtn.classList.toggle('stti-btn-warn', !store.isEnabled());
        const isArmed = store.isDryRunArmed();
        if (dryRunBtn) {
            dryRunBtn.textContent = isArmed ? '🧪 待拦包(点取消)' : '🧪 干跑一包';
            dryRunBtn.classList.toggle('stti-btn-dryrun-armed', isArmed);
        }
        if (!isOpen) return;
        renderReplayBanner();
        renderFilterBars();
        renderStatsBar();
        renderRulesBar();
        renderList();
        renderDetail();
    }

    function loadImportedText(text, filename = 'imported-traffic.json') {
        try {
            const parsed = parseImportedTrafficJson(text, {
                filename,
                customRules: store.getCustomRules(),
            });
            replaySession = parsed;
            importFeedbackMsg = '';
            filterCategory = 'all';
            filterSourceLabel = 'all';
            selectedId = parsed.records[0]?.id ?? null;
            compareBaseByRec.clear();
            expandedDiffKeys.clear();
            expandedMsgKeys.clear();
            if (layoutMode === 'portrait') {
                mobileView = 'list';
                modalEl.dataset.mobileView = 'list';
            }
            renderAll();
        } catch (err) {
            importFeedbackMsg = err instanceof Error ? err.message : String(err);
            renderReplayBanner();
        }
    }

    function handleImportFiles(fileList) {
        const file = fileList?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => loadImportedText(String(reader.result || ''), file.name);
        reader.onerror = () => {
            importFeedbackMsg = '读取本地文件失败';
            renderReplayBanner();
        };
        reader.readAsText(file, 'utf-8');
    }

    function applyRulesUpdate(nextRules) {
        store.setCustomRules(nextRules);
        const saved = store.getCustomRules();
        if (replaySession) {
            for (const rec of replaySession.records) {
                applyCustomRulesToRecord(rec, saved);
            }
        }
        options.onSettingsChange?.({ customRules: saved });
        renderAll();
    }

    function open() {
        isOpen = true;
        if (layoutMode === 'portrait') {
            mobileView = 'list';
        }
        if (overlay.parentNode === document.body && document.body.lastElementChild !== overlay) {
            document.body.appendChild(overlay);
        }
        overlay.classList.remove('stti-hidden');
        applyDynamicLayout();
        renderAll();
    }

    function openRecord(recordId, tab = 'reply') {
        replaySession = null;
        filterCategory = 'all';
        filterSourceLabel = 'all';
        selectedId = recordId;
        activeTab = tab;
        isOpen = true;
        if (layoutMode === 'portrait') {
            mobileView = 'detail';
        }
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

    // 拖拽 JSON / JSONL 文件到弹窗直接进入回放模式
    let dragCounter = 0;
    modalEl.addEventListener('dragenter', (e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
        dragCounter += 1;
        modalEl.classList.add('stti-drag-over');
    });
    modalEl.addEventListener('dragover', (e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
    });
    modalEl.addEventListener('dragleave', () => {
        dragCounter = Math.max(0, dragCounter - 1);
        if (dragCounter === 0) modalEl.classList.remove('stti-drag-over');
    });
    modalEl.addEventListener('drop', (e) => {
        dragCounter = 0;
        modalEl.classList.remove('stti-drag-over');
        if (!e.dataTransfer?.files?.length) return;
        e.preventDefault();
        handleImportFiles(e.dataTransfer.files);
    });

    importFileInput?.addEventListener('change', (e) => {
        handleImportFiles(e.target.files);
        e.target.value = '';
    });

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

        if (target.dataset.ruleDelete) {
            const delId = target.dataset.ruleDelete;
            const next = store.getCustomRules().filter(r => r.id !== delId);
            applyRulesUpdate(next);
            return;
        }

        const currentRec = getActiveRecords().find(r => r.id === selectedId);

        if (target.dataset.copyMsg !== undefined && currentRec) {
            const idx = Number(target.dataset.copyMsg);
            const msg = currentRec.messages?.[idx];
            if (msg) copyTextWithFeedback(msg.content, target);
            return;
        }

        if (target.dataset.copyToolReadable !== undefined && currentRec) {
            const idx = Number(target.dataset.copyToolReadable);
            const tc = currentRec.toolCalls?.[idx];
            const fields = tc ? extractReadableToolFields(tc?.function?.arguments ?? tc?.arguments ?? tc) : null;
            if (fields) {
                copyTextWithFeedback(fields.map(f => `[${f.key}]\n${f.value}`).join('\n\n'), target);
            }
            return;
        }

        if (target.dataset.copyToolCall !== undefined && currentRec) {
            const idx = Number(target.dataset.copyToolCall);
            const tc = currentRec.toolCalls?.[idx];
            if (tc) copyTextWithFeedback(prettyMaybeJson(tc?.function?.arguments ?? tc?.arguments ?? tc), target);
            return;
        }

        if (target.dataset.copyField && currentRec) {
            const f = target.dataset.copyField;
            if (f === 'error') copyTextWithFeedback(currentRec.errorMessage, target);
            else if (f === 'reasoning') copyTextWithFeedback(currentRec.reasoning, target);
            else if (f === 'rawReply') copyTextWithFeedback(currentRec.rawReply, target);
            else if (f === 'tools') copyTextWithFeedback(JSON.stringify(currentRec.tools ?? [], null, 2), target);
            else if (f === 'customBody') {
                const blocks = [];
                if (currentRec.customIncludeBody) blocks.push(`# custom_include_body\n${currentRec.customIncludeBody}`);
                if (currentRec.customExcludeBody) blocks.push(`# custom_exclude_body\n${currentRec.customExcludeBody}`);
                copyTextWithFeedback(blocks.join('\n\n'), target);
            } else if (f === 'allMessages') {
                const txt = (currentRec.messages || []).map(m => `=== [${m.index}] ${m.role}${m.name ? ` (${m.name})` : ''} ===\n${m.content}`).join('\n\n');
                copyTextWithFeedback(txt, target);
            } else if (f === 'rawResponsePreview') copyTextWithFeedback(currentRec.rawResponsePreview, target);
            else if (f === 'rawRequestBody') copyTextWithFeedback(typeof currentRec.rawRequestBody === 'string' ? currentRec.rawRequestBody : JSON.stringify(currentRec.rawRequestBody ?? {}, null, 2), target);
            else if (f === 'callerStack') copyTextWithFeedback((currentRec.callerStack || []).join('\n'), target);
            return;
        }

        const action = target.dataset.action;
        if (action === 'close') close();
        else if (action === 'arm-dry-run') {
            const nextArmed = !store.isDryRunArmed();
            if (nextArmed && !store.isEnabled()) {
                store.setEnabled(true);
                options.onSettingsChange?.({ enabled: true });
            }
            store.setDryRunArmed(nextArmed);
            if (nextArmed) {
                try {
                    globalThis.toastr?.info?.(
                        '干跑抓包已武装：请照常发送一条消息，本插件会在发往上游前自动拦截（0 Token 消耗）并弹开完整输入预览。',
                        '请求透视镜 · 干跑就绪',
                        { timeOut: 4500 },
                    );
                } catch { /* ignore */ }
                close();
            } else {
                renderAll();
            }
        } else if (action === 'toggle-stats') {
            showStatsBar = !showStatsBar;
            if (showStatsBar && layoutMode === 'portrait' && mobileView === 'detail') {
                mobileView = 'list';
                modalEl.dataset.mobileView = 'list';
                renderList();
            }
            renderStatsBar();
        } else if (action === 'toggle-rules') {
            showRulesBar = !showRulesBar;
            if (showRulesBar && layoutMode === 'portrait' && mobileView === 'detail') {
                mobileView = 'list';
                modalEl.dataset.mobileView = 'list';
                renderList();
            }
            renderRulesBar();
        } else if (action === 'close-rules') {
            showRulesBar = false;
            renderRulesBar();
        } else if (action === 'add-custom-rule') {
            const matchType = rulesBarEl?.querySelector('[data-rule-field="matchType"]')?.value || 'keyword';
            const patternEl = rulesBarEl?.querySelector('[data-rule-field="pattern"]');
            const pattern = String(patternEl?.value || '').trim();
            if (!pattern) {
                patternEl?.focus();
                return;
            }
            const categoryId = rulesBarEl?.querySelector('[data-rule-field="categoryId"]')?.value || 'probe';
            const sourceLabel = String(rulesBarEl?.querySelector('[data-rule-field="sourceLabel"]')?.value || '').trim();
            const taskLabel = String(rulesBarEl?.querySelector('[data-rule-field="taskLabel"]')?.value || '').trim();
            const next = [
                ...store.getCustomRules(),
                { id: `r_${Date.now().toString(36)}`, enabled: true, matchType, pattern, categoryId, sourceLabel, taskLabel },
            ];
            applyRulesUpdate(next);
        } else if (action === 'import-json') {
            importFileInput?.click();
        } else if (action === 'exit-replay') {
            replaySession = null;
            importFeedbackMsg = '';
            selectedId = store.getRecords()[0]?.id ?? null;
            filterCategory = 'all';
            filterSourceLabel = 'all';
            compareBaseByRec.clear();
            expandedDiffKeys.clear();
            renderAll();
        } else if (action === 'dismiss-import-error') {
            importFeedbackMsg = '';
            renderReplayBanner();
        } else if (action === 'toggle-diff-only') {
            diffOnlyChanged = !diffOnlyChanged;
            renderDetail();
        } else if (action === 'copy-help-card' && currentRec) {
            const all = getActiveRecords();
            const baseRec = resolveCompareBase(currentRec);
            const cmp = baseRec ? compareRequestInputs(baseRec, currentRec) : null;
            const attr = (baseRec && cmp) ? analyzeCacheBreakAttribution(baseRec, currentRec, cmp) : null;
            const hints = diagnoseRecord(currentRec, all, cmp, attr);
            copyTextWithFeedback(buildDiagnosticCardMarkdown(currentRec, cmp, attr, hints), target);
        } else if (action === 'back-to-list') {
            mobileView = 'list';
            modalEl.dataset.mobileView = 'list';
            renderList();
        } else if (action === 'clear') {
            if (replaySession) {
                replaySession = null;
                importFeedbackMsg = '';
            } else {
                store.clear();
            }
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
            downloadTextFile(`st-traffic-safe-${ts}.json`, store.buildSafeExportJson(getFilteredRecords()), 'application/json;charset=utf-8');
        } else if (action === 'export-md') {
            const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const md = replaySession ? buildSharedExportMarkdown(getFilteredRecords()) : store.buildSafeExportMarkdown(getFilteredRecords());
            downloadTextFile(`st-traffic-safe-${ts}.md`, md, 'text/markdown;charset=utf-8');
        } else if (action === 'export-single-json' && currentRec) {
            downloadTextFile(`st-request-${currentRec.id}.json`, store.buildSafeExportJson([currentRec]), 'application/json;charset=utf-8');
        } else if (action === 'export-single-md' && currentRec) {
            const md = replaySession ? buildSharedExportMarkdown([currentRec]) : store.buildSafeExportMarkdown([currentRec]);
            downloadTextFile(`st-request-${currentRec.id}.md`, md, 'text/markdown;charset=utf-8');
        }
    });

    rulesBarEl?.addEventListener('change', (e) => {
        const toggleId = e.target?.dataset?.ruleToggle;
        if (!toggleId) return;
        const next = store.getCustomRules().map(r => (r.id === toggleId ? { ...r, enabled: e.target.checked } : r));
        applyRulesUpdate(next);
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
        // 回放模式下后台继续抓包但仅刷新顶部统计数字，不抢占当前离线回放视图
        if (replaySession) {
            updateFab();
            renderReplayBanner();
            return;
        }
        const activeId = document.activeElement?.id;
        if (activeId === 'stti-msg-search' || activeId === 'stti-list-search' || activeId === 'stti-diff-base' || activeId === 'stti-role-filter') {
            updateFab();
            renderFilterBars();
            renderList();
            return;
        }
        if (rulesBarEl?.contains(document.activeElement)) {
            updateFab();
            return;
        }
        renderAll();
    });

    return {
        open,
        openRecord,
        close,
        importTrafficText: loadImportedText,
        setShowFab: (v) => {
            showFab = Boolean(v);
            fab.classList.toggle('stti-hidden', !showFab);
        },
        refresh: renderAll,
    };
}
