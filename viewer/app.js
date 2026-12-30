/**
 * ST-Traffic-Inspector 纯静态离线 JSON 查看器（零后端、零外部依赖）
 * 复用 ../core/analytics.js、../core/render-shared.js、../core/rules.js。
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
import {
    applyCustomRulesToRecord,
    loadLocalCustomRules,
    saveLocalCustomRules,
} from '../core/rules.js';

const appEl = document.getElementById('app');
const listEl = document.getElementById('record-list');
const detailEl = document.getElementById('detail-pane');
const listSearchEl = document.getElementById('list-search');
const catFiltersEl = document.getElementById('cat-filters');
const sourceBarEl = document.getElementById('source-bar');
const statsBarEl = document.getElementById('stats-bar');
const rulesBarEl = document.getElementById('rules-bar');
const replayBannerEl = document.getElementById('replay-banner');
const pasteDrawerEl = document.getElementById('paste-drawer');
const pasteTextareaEl = document.getElementById('paste-textarea');
const fileInputEl = document.getElementById('viewer-file-input');
const toggleStatsBtn = document.getElementById('btn-toggle-stats');
const toggleRulesBtn = document.getElementById('btn-toggle-rules');

const state = {
    records: [],
    meta: null,
    errorMsg: '',
    customRules: loadLocalCustomRules(),
    selectedId: null,
    activeTab: 'reply',
    filterCategory: 'all',
    filterSourceLabel: 'all',
    searchQuery: '',
    msgRoleFilter: 'all',
    msgSearchQuery: '',
    expandedMsgKeys: new Set(),
    expandAllMsgs: false,
    showStatsBar: false,
    showRulesBar: false,
    compareBaseByRec: new Map(),
    diffOnlyChanged: true,
    expandedDiffKeys: new Set(),
    layoutMode: 'wide',
    mobileView: 'list',
};

function applyDynamicLayout() {
    const vw = Math.round(window.visualViewport?.width || window.innerWidth || 1280);
    const vh = Math.round(window.visualViewport?.height || window.innerHeight || 800);
    const aspect = vw / Math.max(1, vh);

    let mode = 'wide';
    if (vw < 680 || aspect < 0.98) mode = 'portrait';
    else if (vw < 960 || aspect < 1.18) mode = 'compact';

    state.layoutMode = mode;
    appEl.dataset.layout = mode;
    appEl.dataset.mobileView = state.mobileView;
    appEl.style.setProperty('--app-w', `${vw}px`);
    appEl.style.setProperty('--app-h', `${vh}px`);

    if (mode === 'portrait') appEl.style.setProperty('--sidebar-w', '100%');
    else if (mode === 'compact') appEl.style.setProperty('--sidebar-w', `${Math.round(Math.max(215, Math.min(280, vw * 0.31)))}px`);
    else appEl.style.setProperty('--sidebar-w', `${Math.round(Math.max(270, Math.min(370, vw * 0.25)))}px`);
}

window.addEventListener('resize', applyDynamicLayout, { passive: true });
window.addEventListener('orientationchange', applyDynamicLayout, { passive: true });
window.visualViewport?.addEventListener('resize', applyDynamicLayout, { passive: true });
applyDynamicLayout();

function getFilteredRecords(opts = {}) {
    const catFilter = opts.category ?? state.filterCategory;
    const srcFilter = opts.sourceLabel ?? state.filterSourceLabel;
    const kw = state.searchQuery.trim().toLowerCase();
    return state.records.filter(r => {
        if (catFilter === 'error') {
            if (r.status !== 'error') return false;
        } else if (catFilter !== 'all') {
            if (getRecordCategoryId(r) !== catFilter) return false;
        }
        if (srcFilter !== 'all' && r.sourceLabel !== srcFilter) return false;
        if (kw) {
            const hay = `${r.model} ${r.url} ${r.categoryLabel || ''} ${r.sourceLabel} ${r.taskLabel} ${r.errorMessage} ${(r.rawReply || '').slice(0, 600)}`.toLowerCase();
            if (!hay.includes(kw)) return false;
        }
        return true;
    });
}

function renderBanner() {
    if (!state.meta && !state.errorMsg) {
        replayBannerEl.classList.add('hidden');
        return;
    }
    replayBannerEl.classList.remove('hidden');
    if (state.errorMsg) {
        replayBannerEl.classList.add('replay-error');
        replayBannerEl.innerHTML = `
            <div class="replay-info"><strong>⚠️ 解析失败</strong><span>${escapeHtml(state.errorMsg)}</span></div>
            <button type="button" class="btn-mini" data-action="dismiss-error">关闭</button>
        `;
        return;
    }
    replayBannerEl.classList.remove('replay-error');
    const m = state.meta;
    replayBannerEl.innerHTML = `
        <div class="replay-info">
            <strong>📂 已加载离线文件</strong>
            <span><code>${escapeHtml(m.filename)}</code> · 共 <strong>${m.count}</strong> 条记录${m.exporter ? ` · 来源：${escapeHtml(m.exporter)}` : ''}${m.exportedAt ? ` · 导出于 ${escapeHtml(m.exportedAt)}` : ''}</span>
        </div>
        <button type="button" class="btn-mini" data-action="open-file">更换文件</button>
    `;
}

function renderFilterBars() {
    const catCounts = { all: state.records.length, chat: 0, memory: 0, plot: 0, rewrite: 0, media: 0, vector: 0, probe: 0, error: 0 };
    const sourceCounts = new Map();
    for (const r of state.records) {
        const cid = getRecordCategoryId(r);
        if (cid in catCounts) catCounts[cid] += 1;
        if (r.status === 'error') catCounts.error += 1;
        const sLabel = r.sourceLabel || '未知';
        if (sLabel !== '识别中') sourceCounts.set(sLabel, (sourceCounts.get(sLabel) || 0) + 1);
    }

    if (state.filterSourceLabel !== 'all' && !sourceCounts.has(state.filterSourceLabel)) {
        state.filterSourceLabel = 'all';
    }

    catFiltersEl.querySelectorAll('.chip').forEach(el => {
        const key = el.dataset.filter;
        const count = catCounts[key] ?? 0;
        const isActive = key === state.filterCategory;
        el.classList.toggle('active', isActive);
        el.classList.toggle('chip-zero', count === 0 && key !== 'all' && !isActive);
        el.classList.toggle('chip-err-has', key === 'error' && count > 0);
        const cntEl = el.querySelector('.chip-count');
        if (cntEl) {
            cntEl.textContent = count > 0 ? String(count) : '';
            cntEl.classList.toggle('hidden', count === 0);
        }
    });

    const hasNonMain = [...sourceCounts.keys()].some(k => k !== '主对话');
    if (sourceCounts.size < 2 || !hasNonMain) {
        sourceBarEl.classList.add('hidden');
        return;
    }
    sourceBarEl.classList.remove('hidden');
    const sorted = [...sourceCounts.entries()].sort((a, b) => (a[0] === '主对话' ? -1 : b[0] === '主对话' ? 1 : b[1] - a[1]));
    sourceBarEl.innerHTML = [
        '<span class="source-bar-label">活跃来源：</span>',
        `<button type="button" class="subchip ${state.filterSourceLabel === 'all' ? 'active' : ''}" data-source-filter="all">全部来源</button>`,
        ...sorted.map(([label, cnt]) =>
            `<button type="button" class="subchip ${state.filterSourceLabel === label ? 'active' : ''}" data-source-filter="${escapeHtml(label)}">${escapeHtml(label)}<span class="chip-count">${cnt}</span></button>`,
        ),
    ].join('');
}

function renderStatsBar() {
    toggleStatsBtn.classList.toggle('btn-active', state.showStatsBar);
    if (!state.showStatsBar) {
        statsBarEl.classList.add('hidden');
        return;
    }
    statsBarEl.classList.remove('hidden');
    statsBarEl.innerHTML = renderStatsBarContentHtml(summarizeSessionRecords(state.records), state.filterSourceLabel, '');
}

function renderRulesBar() {
    toggleRulesBtn.classList.toggle('btn-active', state.showRulesBar);
    toggleRulesBtn.textContent = state.customRules.length > 0 ? `🏷️ 规则 (${state.customRules.length})` : '🏷️ 规则';
    if (!state.showRulesBar) {
        rulesBarEl.classList.add('hidden');
        return;
    }
    rulesBarEl.classList.remove('hidden');
    rulesBarEl.innerHTML = renderCustomRulesBarHtml(state.customRules, '');
}

function renderList() {
    const items = getFilteredRecords();
    if (state.selectedId === null && items.length > 0) state.selectedId = items[0].id;
    else if (state.selectedId !== null && !items.some(r => r.id === state.selectedId)) state.selectedId = items[0]?.id ?? null;

    if (items.length === 0) {
        listEl.innerHTML = '<div class="empty">暂无记录，请先拖入或选择脱敏 JSON / JSONL 文件</div>';
        return;
    }

    listEl.innerHTML = items.map(r => {
        const active = r.id === state.selectedId ? 'active' : '';
        const st = renderStatusBadgeHtml(r, '');
        const tm = computeTimingMetrics(r);
        const outChars = (r.rawReply || '').length + getToolCallsCharCount(r.toolCalls);
        const usageStr = r.usage
            ? (r.usage.completionTokens !== undefined
                ? `↑${(r.usage.promptTokens ?? 0).toLocaleString()} ↓${r.usage.completionTokens.toLocaleString()}`
                : `↑${(r.usage.promptTokens ?? r.usage.totalTokens ?? 0).toLocaleString()}`)
            : `入${formatChars(r.totalInputChars)} · 出${formatChars(outChars)}`;
        const ttftBadge = tm.ttftMs !== null ? `<span class="mini-metric">首${formatDurationShort(tm.ttftMs)}</span>` : '';
        const cacheBadge = tm.cacheHitPct !== null ? `<span class="mini-cache">缓${tm.cacheHitPct}%</span>` : '';
        return `
            <div class="item ${active}" data-id="${r.id}" data-category="${escapeHtml(getRecordCategoryId(r))}">
                <div class="item-top">
                    <span class="badge ${escapeHtml(r.badgeClass || 'stti-badge-main')}">${escapeHtml(r.taskLabel || '请求')}</span>
                    <span class="time">${formatTime(r.startedAt)}</span>
                </div>
                <div class="item-model" title="${escapeHtml(r.model || r.url)}">${escapeHtml(r.model || '(未指定模型)')}</div>
                <div class="item-meta">
                    <span>${r.stream ? '流式' : '非流'}</span>
                    <span>${usageStr}</span>
                    <span>${formatDuration(r.durationMs)}</span>
                    ${ttftBadge}
                    ${cacheBadge}
                    ${st}
                </div>
            </div>
        `;
    }).join('');
}

function resolveCompareBase(r) {
    const chosenId = state.compareBaseByRec.get(r.id);
    if (chosenId !== undefined) {
        const hit = state.records.find(x => x.id === chosenId && x.id !== r.id);
        if (hit) return hit;
    }
    return findDefaultCompareTarget(state.records, r);
}

function renderReplyTab(r) {
    const blocks = [];
    if (r.errorMessage) {
        const errInfo = describeErrorStatus(r);
        blocks.push(`
            <div class="card card-error">
                <div class="card-head"><strong>报错信息 (${escapeHtml(errInfo.headerSuffix)})</strong><button class="btn-mini" data-copy-field="error">复制</button></div>
                <pre class="pre">${escapeHtml(r.errorMessage)}</pre>
            </div>
        `);
    }
    if (r.reasoning) {
        blocks.push(`
            <details class="card card-think" open>
                <summary class="card-head"><strong>思考过程 / Reasoning (${formatChars(r.reasoning.length)})</strong><button class="btn-mini" data-copy-field="reasoning">复制思考</button></summary>
                <pre class="pre">${escapeHtml(r.reasoning)}</pre>
            </details>
        `);
    }
    if (r.toolCalls?.length) {
        blocks.push(renderToolCallsCardHtml(r.toolCalls, '', { copyJsonAttr: 'data-copy-tc', copyReadableAttr: 'data-copy-tc-readable' }));
    }
    blocks.push(`
        <div class="card">
            <div class="card-head">
                <strong>原始未美化回复 (${formatChars((r.rawReply || '').length)}${r.finishReason ? ` · finish: ${escapeHtml(r.finishReason)}` : ''})</strong>
                <button class="btn-mini" data-copy-field="rawReply">复制全文</button>
            </div>
            <pre class="pre">${r.rawReply ? escapeHtml(r.rawReply) : (r.status === 'dry-run' ? '(干跑预览记录：未发往上游，请切换「完整输入」或「缓存对比」查看)' : '(无文本正文输出)')}</pre>
        </div>
    `);
    return blocks.join('');
}

function renderInputMsgCards(r) {
    const msgs = r.messages || [];
    const kw = state.msgSearchQuery.trim().toLowerCase();
    const totalChars = msgs.reduce((s, m) => s + (m.chars || 0), 0) || 1;
    const filtered = msgs.filter(m => {
        if (state.msgRoleFilter !== 'all' && m.role !== state.msgRoleFilter) return false;
        if (kw) {
            const hay = `${m.role} ${m.name || ''} ${m.content} ${m.toolCalls ? JSON.stringify(m.toolCalls) : ''}`.toLowerCase();
            if (!hay.includes(kw)) return false;
        }
        return true;
    });
    const cards = filtered.map(m => {
        const key = `${r.id}:${m.index}`;
        const isLong = (m.content || '').length > 420 || Boolean(m.toolCalls?.length);
        const expanded = state.expandAllMsgs || state.expandedMsgKeys.has(key) || !isLong;
        const pct = Math.min(100, Math.max(1, Math.round(((m.chars || 0) / totalChars) * 100)));
        const shown = expanded ? m.content : `${m.content.slice(0, 420)}\n…（已折叠剩余 ${(m.content.length - 420).toLocaleString()} 字，点右侧「展开全文」查看完整内容）`;
        return `
            <div class="msg-card">
                <div class="msg-head">
                    <div class="msg-title">
                        <span class="role role-${escapeHtml(m.role)}">${escapeHtml(m.role)}</span>
                        <span class="msg-idx">#${m.index}${m.name ? ` · ${escapeHtml(m.name)}` : ''}</span>
                        <span class="msg-size">${formatChars(m.chars || 0)} (${pct}%)</span>
                    </div>
                    <div class="card-actions">
                        ${isLong ? `<button class="btn-mini" data-toggle-msg="${key}">${expanded ? '折叠' : '展开全文'}</button>` : ''}
                        <button class="btn-mini" data-copy-msg="${m.index}">复制</button>
                    </div>
                </div>
                <div class="bar"><div class="bar-fill" style="width:${pct}%"></div></div>
                <pre class="pre">${escapeHtml(shown)}</pre>
                ${expanded && m.toolCalls?.length ? `<pre class="pre pre-sub">${escapeHtml(JSON.stringify(m.toolCalls, null, 2))}</pre>` : ''}
            </div>
        `;
    }).join('');
    return cards || '<div class="empty">没有匹配该过滤条件的输入消息</div>';
}

function renderInputTab(r) {
    const msgs = r.messages || [];
    const paramsStr = Object.entries(r.requestParams || {})
        .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
        .join(' | ');
    const toolsBlock = r.tools?.length ? `
        <details class="card">
            <summary class="card-head"><strong>工具定义 (tools · ${r.tools.length} 个)</strong><button class="btn-mini" data-copy-field="tools">复制</button></summary>
            <pre class="pre">${escapeHtml(JSON.stringify(r.tools, null, 2))}</pre>
        </details>
    ` : '';
    return `
        <div class="input-bar">
            <div>共 <strong>${msgs.length}</strong> 条消息，总计 <strong>${formatChars(r.totalInputChars || 0)}</strong></div>
            <div class="input-controls">
                <select class="select" id="role-filter">
                    <option value="all" ${state.msgRoleFilter === 'all' ? 'selected' : ''}>全部角色</option>
                    <option value="system" ${state.msgRoleFilter === 'system' ? 'selected' : ''}>system</option>
                    <option value="user" ${state.msgRoleFilter === 'user' ? 'selected' : ''}>user</option>
                    <option value="assistant" ${state.msgRoleFilter === 'assistant' ? 'selected' : ''}>assistant</option>
                    <option value="tool" ${state.msgRoleFilter === 'tool' ? 'selected' : ''}>tool</option>
                </select>
                <input type="search" class="input" id="msg-search" value="${escapeHtml(state.msgSearchQuery)}" placeholder="在输入中搜索关键词..." />
                <button class="btn-mini" data-action="toggle-expand-all">${state.expandAllMsgs ? '全部折叠' : '全部展开'}</button>
                <button class="btn-mini" data-copy-field="allMessages">复制全部</button>
            </div>
        </div>
        ${paramsStr ? `<div class="params-line">${escapeHtml(paramsStr)}</div>` : ''}
        ${toolsBlock}
        <div class="msg-list" id="msg-list" style="display:flex;flex-direction:column;gap:10px;">${renderInputMsgCards(r)}</div>
    `;
}

function renderRawTab(r) {
    return `
        <div class="card">
            <div class="card-head"><strong>原始响应包</strong><button class="btn-mini" data-copy-field="rawResponsePreview">复制</button></div>
            <pre class="pre">${escapeHtml(r.rawResponsePreview || '(该导出文件未附带原始响应流样本)')}</pre>
        </div>
        <div class="card">
            <div class="card-head"><strong>完整请求体 JSON</strong><button class="btn-mini" data-copy-field="rawRequestBody">复制</button></div>
            <pre class="pre">${escapeHtml(r.rawRequestBody ? (typeof r.rawRequestBody === 'string' ? r.rawRequestBody : JSON.stringify(r.rawRequestBody, null, 2)) : JSON.stringify({ model: r.model, stream: r.stream, params: r.requestParams, messages: r.messages, tools: r.tools }, null, 2))}</pre>
        </div>
    `;
}

function renderDiagTab(r) {
    const tm = computeTimingMetrics(r);
    const timingRow = [
        `总耗时 ${formatDurationShort(tm.durationMs)}`,
        tm.firstByteMs !== null ? `首包 ${formatDurationShort(tm.firstByteMs)}` : '',
        tm.ttftMs !== null ? `首字 TTFT ${formatDurationShort(tm.ttftMs)}` : '',
        tm.thinkingMs !== null ? `思考阶段 ${formatDurationShort(tm.thinkingMs)}` : '',
        tm.tokensPerSec !== null ? `速度 ${tm.tokensPerSec} tok/s` : (tm.charsPerSec !== null ? `速度 ~${tm.charsPerSec} 字/s` : ''),
    ].filter(Boolean).join(' · ');
    return `
        <div class="card">
            <div class="card-head"><strong>调用诊断详情</strong></div>
            <div class="kv">
                <div><span>业务大类：</span><strong>${escapeHtml(r.categoryLabel || '探针/其他')}</strong></div>
                <div><span>来源归类：</span><strong>${escapeHtml(r.sourceLabel)} / ${escapeHtml(r.taskLabel)}${r.customRuleId ? '（自定义规则命中）' : ''}</strong></div>
                <div><span>请求地址：</span><code>${escapeHtml(r.url || '(无)')}</code></div>
                <div><span>HTTP 状态：</span><strong>${r.status === 'dry-run' ? '干跑预览已拦截' : `${r.httpStatus ?? '-'} ${escapeHtml(r.httpStatusText)}${r.status === 'error' ? escapeHtml(describeErrorStatus(r).diagNote) : ''}`}</strong></div>
                <div><span>流式时间轴：</span><strong>${escapeHtml(timingRow)}</strong></div>
                <div><span>Token 统计：</span><strong>${r.usage ? escapeHtml(JSON.stringify(r.usage)) : '未记录 usage'}</strong></div>
            </div>
        </div>
        <div class="card">
            <div class="card-head"><strong>请求头（已脱敏）</strong></div>
            <pre class="pre">${escapeHtml(JSON.stringify(r.requestHeaders ?? {}, null, 2))}</pre>
        </div>
        ${r.callerStack?.length ? `
        <div class="card">
            <div class="card-head"><strong>JS 调用栈</strong><button class="btn-mini" data-copy-field="callerStack">复制</button></div>
            <pre class="pre">${escapeHtml(r.callerStack.join('\n'))}</pre>
        </div>` : ''}
    `;
}

function renderWelcome() {
    detailEl.innerHTML = `
        <div class="dropzone" id="welcome-dropzone">
            <div class="dropzone-icon">📂</div>
            <h2>拖入脱敏流量文件即可离线排错</h2>
            <p>支持 SillyTavern 请求透视镜导出的 <code>st-traffic-safe-*.json</code>、反代导出的 <code>stti-proxy-safe-*.json</code> 以及 <code>proxy/logs/traffic_*.jsonl</code>（兼容 v1.0 ~ v1.4 全历史版本）。</p>
            <p class="dropzone-safe">🔒 所有解析、缓存对比、断点归因与自动体检 100% 在你的浏览器本地内存完成，绝不上传任何网络数据。</p>
            <div class="dropzone-actions">
                <button type="button" class="btn btn-accent" data-action="open-file">选择本地文件</button>
                <button type="button" class="btn" data-action="open-paste">粘贴 JSON 文本</button>
                <button type="button" class="btn" data-action="load-demo">✨ 载入内置演示样本</button>
            </div>
        </div>
    `;
}

function renderDetail() {
    if (state.records.length === 0) {
        renderWelcome();
        return;
    }
    const items = getFilteredRecords();
    const r = items.find(x => x.id === state.selectedId);
    if (!r) {
        detailEl.innerHTML = '<div class="empty">当前筛选条件下无记录，请切换上方大类或清空关键词。</div>';
        return;
    }

    const baseRec = resolveCompareBase(r);
    const cmpForDiag = baseRec ? compareRequestInputs(baseRec, r) : null;
    const attrForDiag = (baseRec && cmpForDiag) ? analyzeCacheBreakAttribution(baseRec, r, cmpForDiag) : null;
    const diagHints = diagnoseRecord(r, state.records, cmpForDiag, attrForDiag);

    const tm = computeTimingMetrics(r);
    const timingBadge = formatTimingBadge(r);
    const cachePill = tm.cacheHitPct !== null
        ? `<span class="meta-pill meta-pill-cache">缓存命中 ${tm.cacheHitPct}%</span>`
        : '';
    const usageBadge = r.usage
        ? (r.usage.completionTokens !== undefined
            ? `Token: ↑${(r.usage.promptTokens ?? '?').toLocaleString()} / ↓${r.usage.completionTokens.toLocaleString()}`
            : `Token: ↑${(r.usage.promptTokens ?? r.usage.totalTokens ?? '?').toLocaleString()}`)
        : `入 ${formatChars(r.totalInputChars || 0)} · 出 ${formatChars((r.rawReply || '').length)}`;

    let bodyHtml = '';
    if (state.activeTab === 'reply') bodyHtml = renderReplyTab(r);
    else if (state.activeTab === 'input') bodyHtml = renderInputTab(r);
    else if (state.activeTab === 'diff') {
        bodyHtml = renderDiffTabSharedHtml({
            record: r,
            allRecords: state.records,
            baseRec,
            diffOnlyChanged: state.diffOnlyChanged,
            expandedDiffKeys: state.expandedDiffKeys,
            clsPrefix: '',
            selectId: 'diff-base-select',
        });
    } else if (state.activeTab === 'raw') bodyHtml = renderRawTab(r);
    else bodyHtml = renderDiagTab(r);

    detailEl.innerHTML = `
        <div class="detail-head">
            <div class="detail-title">
                <button type="button" class="btn-mini back-btn" data-action="back-to-list">← 返回列表</button>
                <span class="badge ${escapeHtml(r.badgeClass || 'stti-badge-main')}">${escapeHtml(r.taskLabel)}</span>
                <strong>#${r.id} ${escapeHtml(r.model || '(未指定模型)')}</strong>
                <span class="meta-pill">${r.stream ? '流式 SSE' : '非流式'}</span>
                <span class="meta-pill">${formatDuration(r.durationMs)}</span>
                ${timingBadge ? `<span class="meta-pill meta-pill-timing">${escapeHtml(timingBadge)}</span>` : ''}
                ${cachePill}
                <span class="meta-pill">${escapeHtml(usageBadge)}</span>
            </div>
            <div class="card-actions">
                <button type="button" class="btn-mini btn-help" data-action="copy-help-card">复制求助卡</button>
                <button type="button" class="btn-mini" data-action="export-single-md">导出 MD</button>
            </div>
        </div>
        <div class="tabs">
            <button type="button" class="tab ${state.activeTab === 'reply' ? 'active' : ''}" data-tab="reply">原始回复</button>
            <button type="button" class="tab ${state.activeTab === 'input' ? 'active' : ''}" data-tab="input">完整输入 (${(r.messages || []).length})</button>
            <button type="button" class="tab ${state.activeTab === 'diff' ? 'active' : ''}" data-tab="diff">缓存对比</button>
            <button type="button" class="tab ${state.activeTab === 'raw' ? 'active' : ''}" data-tab="raw">原始包</button>
            <button type="button" class="tab ${state.activeTab === 'diag' ? 'active' : ''}" data-tab="diag">调用诊断</button>
        </div>
        <div class="detail-scroll">
            ${renderDiagnosticHintsHtml(diagHints, '')}
            ${bodyHtml}
        </div>
    `;
}

function renderAll() {
    renderBanner();
    renderFilterBars();
    renderStatsBar();
    renderRulesBar();
    renderList();
    renderDetail();
}

function loadText(text, filename = 'imported-traffic.json') {
    try {
        const parsed = parseImportedTrafficJson(text, {
            filename,
            customRules: state.customRules,
        });
        state.records = parsed.records;
        state.meta = parsed.meta;
        state.errorMsg = '';
        state.filterCategory = 'all';
        state.filterSourceLabel = 'all';
        state.selectedId = parsed.records[0]?.id ?? null;
        state.compareBaseByRec.clear();
        state.expandedDiffKeys.clear();
        state.expandedMsgKeys.clear();
        pasteDrawerEl.classList.add('hidden');
        renderAll();
    } catch (err) {
        state.errorMsg = err instanceof Error ? err.message : String(err);
        renderBanner();
    }
}

function loadDemoSample() {
    const now = Date.now();
    const demo = {
        exportedAt: new Date(now).toISOString(),
        exporter: 'ST-Traffic-Inspector Demo Bundle (v1.4.0)',
        redacted: true,
        records: [
            {
                id: 3,
                time: new Date(now).toISOString(),
                durationMs: 14200,
                ttftMs: 1800,
                status: 'success',
                httpStatus: 200,
                transport: 'tavern-backend',
                categoryId: 'chat',
                category: '主对话',
                source: '主对话',
                task: '主对话',
                model: 'gemini-3-pro-thinking',
                stream: true,
                url: '/api/backends/chat-completions/generate',
                finishReason: 'length',
                usage: { promptTokens: 18200, completionTokens: 2048, reasoningTokens: 2048, cachedTokens: 0 },
                requestParams: { max_tokens: 2048, temperature: 1.0 },
                contextSnapshot: {
                    worldInfoEntries: [
                        { uid: 1, world: '银月城世界观', comment: '学院禁区设定', key: '禁区', head: '学院东侧旧钟楼在午夜后禁止进入，守夜人会巡逻。', len: 120 },
                        { uid: 2, world: '银月城世界观', comment: '黑市暗号表', key: '黑市', head: '在黑市提及白鸦即可开启隐藏交易台。', len: 96 },
                    ],
                },
                messages: [
                    { index: 0, role: 'system', content: '你是沉浸式叙事引擎。\n当前时间：2026-12-30 21:42\n在黑市提及白鸦即可开启隐藏交易台。\n请严格保持角色性格一致。' },
                    { index: 1, role: 'user', content: '我们顺着阶梯走进地底黑市。' },
                    { index: 2, role: 'assistant', content: '潮湿的石壁映出摇曳的煤油灯光。' },
                    { index: 3, role: 'user', content: '我低声对柜台说出暗号。' },
                ],
                reasoning: '用户提到了黑市暗号，我需要先梳理角色心理动机、环境描写与伏笔回收……（此处思考过程持续展开并耗尽了 2048 max_tokens 预算，导致正文尚未输出即触发 length 截断）'.repeat(4),
                rawReply: '',
            },
            {
                id: 2,
                time: new Date(now - 9000).toISOString(),
                durationMs: 2400,
                status: 'success',
                httpStatus: 200,
                transport: 'direct-external',
                categoryId: 'memory',
                category: '记忆/数据库',
                source: '柏宝书',
                task: '柏宝书-记忆摘要',
                model: 'deepseek-chat',
                stream: false,
                url: 'https://api.example.com/v1/chat/completions',
                messages: [
                    { index: 0, role: 'system', content: '请为最近一轮剧情提取简洁记忆条目。' },
                    { index: 1, role: 'user', content: '主角二人进入银月城地底黑市。' },
                ],
                rawReply: '- 地点切换：银月城地底黑市\n- 关键线索：准备使用白鸦暗号',
            },
            {
                id: 1,
                time: new Date(now - 35000).toISOString(),
                durationMs: 8600,
                ttftMs: 1200,
                firstContentMs: 2900,
                status: 'success',
                httpStatus: 200,
                transport: 'tavern-backend',
                categoryId: 'chat',
                category: '主对话',
                source: '主对话',
                task: '主对话',
                model: 'gemini-3-pro-thinking',
                stream: true,
                url: '/api/backends/chat-completions/generate',
                finishReason: 'stop',
                usage: { promptTokens: 16800, completionTokens: 480, cachedTokens: 14200 },
                contextSnapshot: {
                    worldInfoEntries: [
                        { uid: 1, world: '银月城世界观', comment: '学院禁区设定', key: '禁区', head: '学院东侧旧钟楼在午夜后禁止进入，守夜人会巡逻。', len: 120 },
                    ],
                },
                messages: [
                    { index: 0, role: 'system', content: '你是沉浸式叙事引擎。\n当前时间：2026-12-30 21:40\n请严格保持角色性格一致。' },
                    { index: 1, role: 'user', content: '我们顺着阶梯走进地底黑市。' },
                ],
                reasoning: '先营造地底黑市的压迫与神秘氛围。',
                rawReply: '潮湿的石壁映出摇曳的煤油灯光。',
            },
        ],
    };
    loadText(JSON.stringify(demo), 'demo-v1.4.0-cache-and-diag.json');
}

function handleFiles(fileList) {
    const file = fileList?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => loadText(String(reader.result || ''), file.name);
    reader.onerror = () => {
        state.errorMsg = '读取文件失败';
        renderBanner();
    };
    reader.readAsText(file, 'utf-8');
}

function applyRules(nextRules) {
    state.customRules = saveLocalCustomRules(nextRules);
    for (const r of state.records) applyCustomRulesToRecord(r, state.customRules);
    renderAll();
}

// 拖拽文件
let dragCounter = 0;
appEl.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragCounter += 1;
    appEl.classList.add('drag-over');
});
appEl.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
});
appEl.addEventListener('dragleave', () => {
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) appEl.classList.remove('drag-over');
});
appEl.addEventListener('drop', (e) => {
    dragCounter = 0;
    appEl.classList.remove('drag-over');
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    handleFiles(e.dataTransfer.files);
});

fileInputEl.addEventListener('change', (e) => {
    handleFiles(e.target.files);
    e.target.value = '';
});

document.getElementById('btn-open-file').addEventListener('click', () => fileInputEl.click());
document.getElementById('btn-paste-json').addEventListener('click', () => pasteDrawerEl.classList.toggle('hidden'));
document.getElementById('btn-close-paste').addEventListener('click', () => pasteDrawerEl.classList.add('hidden'));
document.getElementById('btn-parse-paste').addEventListener('click', () => loadText(pasteTextareaEl.value, 'pasted-traffic.json'));
toggleStatsBtn.addEventListener('click', () => {
    state.showStatsBar = !state.showStatsBar;
    if (state.showStatsBar && state.layoutMode === 'portrait' && state.mobileView === 'detail') {
        state.mobileView = 'list';
        appEl.dataset.mobileView = 'list';
        renderList();
    }
    renderStatsBar();
});
toggleRulesBtn.addEventListener('click', () => {
    state.showRulesBar = !state.showRulesBar;
    if (state.showRulesBar && state.layoutMode === 'portrait' && state.mobileView === 'detail') {
        state.mobileView = 'list';
        appEl.dataset.mobileView = 'list';
        renderList();
    }
    renderRulesBar();
});
document.getElementById('btn-clear').addEventListener('click', () => {
    state.records = [];
    state.meta = null;
    state.errorMsg = '';
    state.selectedId = null;
    state.filterCategory = 'all';
    state.filterSourceLabel = 'all';
    renderAll();
});
document.getElementById('btn-export-md').addEventListener('click', () => {
    const subset = getFilteredRecords();
    if (!subset.length) return;
    downloadTextFile(`stti-viewer-export-${Date.now()}.md`, buildSharedExportMarkdown(subset), 'text/markdown;charset=utf-8');
});
document.getElementById('btn-export-json').addEventListener('click', () => {
    const subset = getFilteredRecords();
    if (!subset.length) return;
    downloadTextFile(`stti-viewer-export-${Date.now()}.json`, JSON.stringify({ exportedAt: new Date().toISOString(), redacted: true, count: subset.length, records: subset }, null, 2), 'application/json;charset=utf-8');
});

listSearchEl.addEventListener('input', () => {
    state.searchQuery = listSearchEl.value;
    renderList();
    renderDetail();
});

rulesBarEl.addEventListener('change', (e) => {
    const id = e.target?.dataset?.ruleToggle;
    if (!id) return;
    applyRules(state.customRules.map(r => (r.id === id ? { ...r, enabled: e.target.checked } : r)));
});

appEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button, .item');
    if (!btn) return;

    if (btn.classList.contains('item')) {
        state.selectedId = Number(btn.dataset.id);
        if (state.layoutMode === 'portrait') {
            state.mobileView = 'detail';
            appEl.dataset.mobileView = 'detail';
        }
        renderList();
        renderDetail();
        return;
    }
    if (btn.dataset.filter) {
        state.filterCategory = btn.dataset.filter;
        if (state.filterSourceLabel !== 'all' && getFilteredRecords({ category: state.filterCategory, sourceLabel: state.filterSourceLabel }).length === 0) {
            state.filterSourceLabel = 'all';
        }
        renderFilterBars();
        renderStatsBar();
        renderList();
        renderDetail();
        return;
    }
    if (btn.dataset.sourceFilter !== undefined) {
        state.filterSourceLabel = btn.dataset.sourceFilter;
        if (state.filterSourceLabel !== 'all' && state.filterCategory !== 'all' && state.filterCategory !== 'error' &&
            getFilteredRecords({ category: state.filterCategory, sourceLabel: state.filterSourceLabel }).length === 0) {
            state.filterCategory = 'all';
        }
        renderFilterBars();
        renderStatsBar();
        renderList();
        renderDetail();
        return;
    }
    if (btn.dataset.tab) {
        state.activeTab = btn.dataset.tab;
        renderDetail();
        return;
    }
    if (btn.dataset.ruleDelete) {
        applyRules(state.customRules.filter(r => r.id !== btn.dataset.ruleDelete));
        return;
    }

    const action = btn.dataset.action;
    if (action === 'open-file') { fileInputEl.click(); return; }
    if (action === 'open-paste') { pasteDrawerEl.classList.remove('hidden'); pasteTextareaEl.focus(); return; }
    if (action === 'load-demo') { loadDemoSample(); return; }
    if (action === 'dismiss-error') { state.errorMsg = ''; renderBanner(); return; }
    if (action === 'close-rules') { state.showRulesBar = false; renderRulesBar(); return; }
    if (action === 'back-to-list') { state.mobileView = 'list'; appEl.dataset.mobileView = 'list'; renderList(); return; }
    if (action === 'toggle-expand-all') { state.expandAllMsgs = !state.expandAllMsgs; renderDetail(); return; }
    if (action === 'toggle-diff-only') { state.diffOnlyChanged = !state.diffOnlyChanged; renderDetail(); return; }
    if (action === 'add-custom-rule') {
        const matchType = rulesBarEl.querySelector('[data-rule-field="matchType"]')?.value || 'keyword';
        const patternEl = rulesBarEl.querySelector('[data-rule-field="pattern"]');
        const pattern = String(patternEl?.value || '').trim();
        if (!pattern) { patternEl?.focus(); return; }
        const categoryId = rulesBarEl.querySelector('[data-rule-field="categoryId"]')?.value || 'probe';
        const sourceLabel = String(rulesBarEl.querySelector('[data-rule-field="sourceLabel"]')?.value || '').trim();
        const taskLabel = String(rulesBarEl.querySelector('[data-rule-field="taskLabel"]')?.value || '').trim();
        applyRules([...state.customRules, { id: `r_${Date.now().toString(36)}`, enabled: true, matchType, pattern, categoryId, sourceLabel, taskLabel }]);
        return;
    }
    if (btn.dataset.toggleDiff) {
        const k = btn.dataset.toggleDiff;
        if (btn.dataset.autoOpen === '1') {
            const ck = `closed:${k}`;
            if (state.expandedDiffKeys.has(ck)) state.expandedDiffKeys.delete(ck);
            else state.expandedDiffKeys.add(ck);
        } else {
            if (state.expandedDiffKeys.has(k)) state.expandedDiffKeys.delete(k);
            else state.expandedDiffKeys.add(k);
        }
        renderDetail();
        return;
    }
    if (btn.dataset.toggleMsg) {
        const k = btn.dataset.toggleMsg;
        if (state.expandedMsgKeys.has(k)) state.expandedMsgKeys.delete(k);
        else state.expandedMsgKeys.add(k);
        renderDetail();
        return;
    }

    const r = state.records.find(x => x.id === state.selectedId);
    if (!r) return;

    if (action === 'copy-help-card') {
        const baseRec = resolveCompareBase(r);
        const cmp = baseRec ? compareRequestInputs(baseRec, r) : null;
        const attr = (baseRec && cmp) ? analyzeCacheBreakAttribution(baseRec, r, cmp) : null;
        const hints = diagnoseRecord(r, state.records, cmp, attr);
        copyTextWithFeedback(buildDiagnosticCardMarkdown(r, cmp, attr, hints), btn);
        return;
    }
    if (action === 'export-single-md') {
        downloadTextFile(`st-request-${r.id}.md`, buildSharedExportMarkdown([r]), 'text/markdown;charset=utf-8');
        return;
    }
    if (btn.dataset.copyMsg !== undefined) {
        const m = r.messages?.[Number(btn.dataset.copyMsg)];
        if (m) copyTextWithFeedback(m.content, btn);
        return;
    }
    if (btn.dataset.copyTcReadable !== undefined) {
        const tc = r.toolCalls?.[Number(btn.dataset.copyTcReadable)];
        const fields = tc ? extractReadableToolFields(tc?.function?.arguments ?? tc?.arguments ?? tc) : null;
        if (fields) copyTextWithFeedback(fields.map(f => `[${f.key}]\n${f.value}`).join('\n\n'), btn);
        return;
    }
    if (btn.dataset.copyTc !== undefined) {
        const tc = r.toolCalls?.[Number(btn.dataset.copyTc)];
        if (tc) copyTextWithFeedback(prettyMaybeJson(tc?.function?.arguments ?? tc?.arguments ?? tc), btn);
        return;
    }
    if (btn.dataset.copyField) {
        const f = btn.dataset.copyField;
        if (f === 'error') copyTextWithFeedback(r.errorMessage, btn);
        else if (f === 'reasoning') copyTextWithFeedback(r.reasoning, btn);
        else if (f === 'rawReply') copyTextWithFeedback(r.rawReply, btn);
        else if (f === 'tools') copyTextWithFeedback(JSON.stringify(r.tools ?? [], null, 2), btn);
        else if (f === 'rawResponsePreview') copyTextWithFeedback(r.rawResponsePreview, btn);
        else if (f === 'rawRequestBody') copyTextWithFeedback(typeof r.rawRequestBody === 'string' ? r.rawRequestBody : JSON.stringify(r.rawRequestBody ?? {}, null, 2), btn);
        else if (f === 'callerStack') copyTextWithFeedback((r.callerStack || []).join('\n'), btn);
        else if (f === 'allMessages') copyTextWithFeedback((r.messages || []).map(m => `=== [${m.index}] ${m.role} ===\n${m.content}`).join('\n\n'), btn);
    }
});

detailEl.addEventListener('change', (e) => {
    if (e.target.id === 'role-filter') {
        state.msgRoleFilter = e.target.value;
        const wrap = detailEl.querySelector('#msg-list');
        const r = state.records.find(x => x.id === state.selectedId);
        if (wrap && r) wrap.innerHTML = renderInputMsgCards(r);
    } else if (e.target.id === 'diff-base-select' && state.selectedId !== null) {
        state.compareBaseByRec.set(state.selectedId, Number(e.target.value));
        renderDetail();
    }
});

detailEl.addEventListener('input', (e) => {
    if (e.target.id === 'msg-search') {
        state.msgSearchQuery = e.target.value;
        const wrap = detailEl.querySelector('#msg-list');
        const r = state.records.find(x => x.id === state.selectedId);
        if (wrap && r) wrap.innerHTML = renderInputMsgCards(r);
    }
});

globalThis.STTIViewer = { loadText, loadDemoSample };
renderAll();
