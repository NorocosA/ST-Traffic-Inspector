/**
 * ST-Traffic-Inspector 方案 B 独立 Web 审查面板逻辑
 * v1.4.0：复用 core/render-shared.js，支持 SSE 实时推送、离线 JSON/JSONL 导入回放、缓存断点归因、自动体检条、可读工具参数与自定义归类规则。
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
} from '/inspector/core/analytics.js';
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
} from '/inspector/core/render-shared.js';
import {
    applyCustomRulesToRecord,
    loadLocalCustomRules,
    saveLocalCustomRules,
} from '/inspector/core/rules.js';

const appEl = document.getElementById('app');
const listEl = document.getElementById('record-list');
const detailEl = document.getElementById('detail-pane');
const setupDrawerEl = document.getElementById('setup-drawer');
const liveDotEl = document.getElementById('live-dot');
const listSearchEl = document.getElementById('list-search');
const toggleCaptureBtn = document.getElementById('btn-toggle-capture');
const dynInputEl = document.getElementById('dyn-upstream-input');
const dynLocalEl = document.getElementById('dyn-local-url');
const dynLanWrapEl = document.getElementById('dyn-lan-wrap');
const dynLanEl = document.getElementById('dyn-lan-url');
const defaultUpstreamEl = document.getElementById('default-upstream-input');
const optPersistEl = document.getElementById('opt-persist');
const lanHintEl = document.getElementById('lan-hint');
const catFiltersEl = document.getElementById('cat-filters');
const sourceBarEl = document.getElementById('source-bar');
const statsBarEl = document.getElementById('stats-bar');
const rulesBarEl = document.getElementById('rules-bar');
const replayBannerEl = document.getElementById('replay-banner');
const toggleStatsBtn = document.getElementById('btn-toggle-stats');
const toggleRulesBtn = document.getElementById('btn-toggle-rules');
const importFileInput = document.getElementById('import-file-input');

const state = {
    records: [],
    replaySession: null,
    importError: '',
    customRules: loadLocalCustomRules(),
    config: { enabled: true, defaultUpstream: '', persist: true, port: 18090, host: '127.0.0.1' },
    addresses: { local: location.origin, lan: [] },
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
    token: new URLSearchParams(location.search).get('token') || '',
};

function getActiveRecords() {
    return state.replaySession ? state.replaySession.records : state.records;
}

function authHeaders(extra = {}) {
    return state.token ? { ...extra, 'x-stti-token': state.token } : extra;
}

function authQuery(baseUrl) {
    if (!state.token) return baseUrl;
    const sep = baseUrl.includes('?') ? '&' : '?';
    return `${baseUrl}${sep}token=${encodeURIComponent(state.token)}`;
}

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

    if (mode === 'portrait') {
        appEl.style.setProperty('--sidebar-w', '100%');
    } else if (mode === 'compact') {
        appEl.style.setProperty('--sidebar-w', `${Math.round(Math.max(215, Math.min(280, vw * 0.31)))}px`);
    } else {
        appEl.style.setProperty('--sidebar-w', `${Math.round(Math.max(270, Math.min(370, vw * 0.25)))}px`);
    }
}

window.addEventListener('resize', applyDynamicLayout, { passive: true });
window.addEventListener('orientationchange', applyDynamicLayout, { passive: true });
window.visualViewport?.addEventListener('resize', applyDynamicLayout, { passive: true });
applyDynamicLayout();

function updateDynamicUrls() {
    const target = (dynInputEl.value || '').trim() || 'https://api.openai.com/v1';
    const localBase = state.addresses.local || location.origin;
    dynLocalEl.textContent = `${localBase}/proxy/${target}`;
    if (state.addresses.lan?.length) {
        dynLanWrapEl.classList.remove('hidden');
        dynLanEl.textContent = `${state.addresses.lan[0]}/proxy/${target}`;
        lanHintEl.textContent = `局域网已开启，手机端可访问：${state.addresses.lan.join(' / ')}`;
    } else {
        dynLanWrapEl.classList.add('hidden');
        lanHintEl.textContent = '当前仅监听本机 127.0.0.1；如需手机端 Luker / TauriTavern 连接，请加 --lan 启动反代。';
    }
}

function getFilteredRecords(opts = {}) {
    const catFilter = opts.category ?? state.filterCategory;
    const srcFilter = opts.sourceLabel ?? state.filterSourceLabel;
    const kw = state.searchQuery.trim().toLowerCase();
    return getActiveRecords().filter(r => {
        if (catFilter === 'error') {
            if (r.status !== 'error') return false;
        } else if (catFilter !== 'all') {
            if (getRecordCategoryId(r) !== catFilter) return false;
        }
        if (srcFilter !== 'all' && r.sourceLabel !== srcFilter) return false;
        if (kw) {
            const hay = `${r.model} ${r.url} ${r.clientHint || ''} ${r.categoryLabel || ''} ${r.sourceLabel} ${r.taskLabel} ${r.errorMessage} ${(r.rawReply || '').slice(0, 600)}`.toLowerCase();
            if (!hay.includes(kw)) return false;
        }
        return true;
    });
}

function renderReplayBanner() {
    if (!replayBannerEl) return;
    if (!state.replaySession && !state.importError) {
        replayBannerEl.classList.add('hidden');
        return;
    }
    replayBannerEl.classList.remove('hidden');
    if (state.replaySession) {
        const m = state.replaySession.meta;
        replayBannerEl.classList.remove('replay-error');
        replayBannerEl.innerHTML = `
            <div class="replay-info">
                <strong>📂 离线回放模式</strong>
                <span>正在查看 <code>${escapeHtml(m.filename)}</code>（共 ${m.count} 条；本地反代后台实时记录保留 ${state.records.length} 条）</span>
            </div>
            <div class="card-actions">
                <button type="button" class="btn-mini" data-action="import-json">更换文件</button>
                <button type="button" class="btn-mini btn-active" data-action="exit-replay">返回实时反代</button>
            </div>
        `;
    } else {
        replayBannerEl.classList.add('replay-error');
        replayBannerEl.innerHTML = `
            <div class="replay-info">
                <strong>⚠️ 导入失败</strong>
                <span>${escapeHtml(state.importError)}</span>
            </div>
            <button type="button" class="btn-mini" data-action="dismiss-import-error">关闭</button>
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
        if (sLabel !== '识别中') sourceCounts.set(sLabel, (sourceCounts.get(sLabel) || 0) + 1);
    }

    if (state.filterSourceLabel !== 'all' && !sourceCounts.has(state.filterSourceLabel)) {
        state.filterSourceLabel = 'all';
    }

    catFiltersEl?.querySelectorAll('.chip').forEach(el => {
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
    if (!sourceBarEl || sourceCounts.size < 2 || !hasNonMain) {
        sourceBarEl?.classList.add('hidden');
        return;
    }
    sourceBarEl.classList.remove('hidden');
    const sorted = [...sourceCounts.entries()].sort((a, b) => {
        if (a[0] === '主对话') return -1;
        if (b[0] === '主对话') return 1;
        return b[1] - a[1];
    });
    sourceBarEl.innerHTML = [
        '<span class="source-bar-label">活跃来源：</span>',
        `<button type="button" class="subchip ${state.filterSourceLabel === 'all' ? 'active' : ''}" data-source-filter="all">全部来源</button>`,
        ...sorted.map(([label, cnt]) =>
            `<button type="button" class="subchip ${state.filterSourceLabel === label ? 'active' : ''}" data-source-filter="${escapeHtml(label)}">${escapeHtml(label)}<span class="chip-count">${cnt}</span></button>`,
        ),
    ].join('');
}

function renderStatsBar() {
    if (!statsBarEl) return;
    toggleStatsBtn?.classList.toggle('btn-active', state.showStatsBar);
    if (!state.showStatsBar) {
        statsBarEl.classList.add('hidden');
        return;
    }
    statsBarEl.classList.remove('hidden');
    const summary = summarizeSessionRecords(getActiveRecords());
    statsBarEl.innerHTML = renderStatsBarContentHtml(summary, state.filterSourceLabel, '');
}

function renderRulesBar() {
    if (!rulesBarEl) return;
    toggleRulesBtn?.classList.toggle('btn-active', state.showRulesBar);
    if (toggleRulesBtn) {
        toggleRulesBtn.textContent = state.customRules.length > 0 ? `🏷️ 规则 (${state.customRules.length})` : '🏷️ 规则';
    }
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
        listEl.innerHTML = '<div class="empty">暂无匹配的请求记录</div>';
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

function renderReplyTab(r) {
    const blocks = [];
    if (r.errorMessage) {
        const errInfo = describeErrorStatus(r);
        blocks.push(`
            <div class="card card-error">
                <div class="card-head"><strong>上游报错原文 (${escapeHtml(errInfo.headerSuffix)})</strong><button class="btn-mini" data-copy-field="error">复制</button></div>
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
            <pre class="pre">${r.rawReply ? escapeHtml(r.rawReply) : (r.status === 'pending' ? '(流式生成中…)' : '(无文本正文输出，请查看工具调用或原始响应包)')}</pre>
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

    return cards || '<div class="empty">无匹配消息（若为非标准 JSON 请求体，请切到「原始响应包」查看完整请求体）</div>';
}

function updateInputMsgListOnly() {
    const wrap = detailEl.querySelector('#msg-list');
    if (!wrap) {
        renderDetail();
        return;
    }
    const r = getFilteredRecords().find(x => x.id === state.selectedId);
    if (!r) return;
    wrap.innerHTML = renderInputMsgCards(r);
}

function renderInputTab(r) {
    const msgs = r.messages || [];
    const paramsStr = Object.entries(r.requestParams || {})
        .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
        .join(' | ');

    const toolsBlock = r.tools?.length ? `
        <details class="card">
            <summary class="card-head"><strong>最终发给上游的工具定义 (tools · ${r.tools.length} 个)</strong><button class="btn-mini" data-copy-field="tools">复制</button></summary>
            <pre class="pre">${escapeHtml(JSON.stringify(r.tools, null, 2))}</pre>
        </details>
    ` : '';

    return `
        <div class="input-bar">
            <div>最终发往上游：共 <strong>${msgs.length}</strong> 条消息，总计 <strong>${formatChars(r.totalInputChars || 0)}</strong></div>
            <div class="input-controls">
                <select class="select" id="role-filter">
                    <option value="all" ${state.msgRoleFilter === 'all' ? 'selected' : ''}>全部角色</option>
                    <option value="system" ${state.msgRoleFilter === 'system' ? 'selected' : ''}>system</option>
                    <option value="user" ${state.msgRoleFilter === 'user' ? 'selected' : ''}>user</option>
                    <option value="assistant" ${state.msgRoleFilter === 'assistant' ? 'selected' : ''}>assistant</option>
                    <option value="tool" ${state.msgRoleFilter === 'tool' ? 'selected' : ''}>tool</option>
                </select>
                <input type="search" class="input" id="msg-search" value="${escapeHtml(state.msgSearchQuery)}" placeholder="在最终输入中搜索关键词..." />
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
            <div class="card-head"><strong>上游原始响应包（已脱敏 · ${escapeHtml(r.responseContentType || 'unknown')}${r.sseChunkCount ? ` · ${r.sseChunkCount} 个 SSE 事件` : ''}）</strong><button class="btn-mini" data-copy-field="rawResponsePreview">复制</button></div>
            <pre class="pre">${escapeHtml(r.rawResponsePreview || '(无原始响应)')}</pre>
        </div>
        <div class="card">
            <div class="card-head"><strong>最终发往上游的完整请求体 JSON（已脱敏）</strong><button class="btn-mini" data-copy-field="rawRequestBody">复制</button></div>
            <pre class="pre">${escapeHtml(typeof r.rawRequestBody === 'string' ? r.rawRequestBody : JSON.stringify(r.rawRequestBody ?? {}, null, 2))}</pre>
        </div>
    `;
}

function resolveCompareBase(r) {
    const all = getActiveRecords();
    const chosenId = state.compareBaseByRec.get(r.id);
    if (chosenId !== undefined) {
        const hit = all.find(x => x.id === chosenId && x.id !== r.id);
        if (hit) return hit;
    }
    return findDefaultCompareTarget(all, r);
}

function renderDiffTab(r) {
    return renderDiffTabSharedHtml({
        record: r,
        allRecords: getActiveRecords(),
        baseRec: resolveCompareBase(r),
        diffOnlyChanged: state.diffOnlyChanged,
        expandedDiffKeys: state.expandedDiffKeys,
        clsPrefix: '',
        selectId: 'diff-base-select',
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
    return `
        <div class="card">
            <div class="card-head"><strong>本地反代抓包诊断（100% 最终上游真实报文）</strong></div>
            <div class="kv">
                <div><span>业务大类：</span><strong>${escapeHtml(r.categoryLabel || '探针/其他')}</strong></div>
                <div><span>来源归类：</span><strong>${escapeHtml(r.sourceLabel)} / ${escapeHtml(r.taskLabel)}${r.customRuleId ? '（自定义规则命中）' : ''}</strong></div>
                <div><span>客户端识别：</span><strong>${escapeHtml(r.clientHint || '未知')}</strong></div>
                <div><span>路由方式：</span><strong>${r.routeMode === 'dynamic' ? '动态前缀 (/proxy/...)' : (r.routeMode ? '默认上游转发' : '离线导入记录')}</strong></div>
                <div><span>真实目标上游：</span><code>${escapeHtml(r.url)}</code></div>
                <div><span>HTTP 状态：</span><strong>${r.httpStatus ?? '-'} ${escapeHtml(r.httpStatusText)}${r.status === 'error' ? escapeHtml(describeErrorStatus(r).diagNote) : ''}</strong></div>
                <div><span>流式时间轴：</span><strong>${escapeHtml(timingRow)}</strong></div>
                ${cacheRow ? `<div><span>缓存统计：</span><strong class="cache-ok">${escapeHtml(cacheRow)}</strong></div>` : ''}
                <div><span>Token 统计：</span><strong>${r.usage ? escapeHtml(JSON.stringify(r.usage)) : '上游未返回 usage 字段'}</strong></div>
            </div>
        </div>
        <div class="card">
            <div class="card-head"><strong>发往上游的请求头（密钥已打码）</strong></div>
            <pre class="pre">${escapeHtml(JSON.stringify(r.requestHeaders ?? {}, null, 2))}</pre>
        </div>
        ${r.responseHeaders ? `
        <div class="card">
            <div class="card-head"><strong>上游响应头（敏感项已打码）</strong></div>
            <pre class="pre">${escapeHtml(JSON.stringify(r.responseHeaders, null, 2))}</pre>
        </div>` : ''}
        ${r.callerStack?.length ? `
        <div class="card">
            <div class="card-head"><strong>JS 调用栈（导入自扩展记录）</strong></div>
            <pre class="pre">${escapeHtml(r.callerStack.join('\n'))}</pre>
        </div>` : ''}
    `;
}

function renderDetail() {
    const items = getFilteredRecords();
    const r = items.find(x => x.id === state.selectedId);
    if (!r) {
        detailEl.innerHTML = '<div class="empty">请选择左侧任意一条记录查看 100% 最终上游真实输入与原始回复；或点击右上角「📂 导入」/ 直接拖入脱敏 JSON 离线回放。</div>';
        return;
    }

    const all = getActiveRecords();
    const baseRec = resolveCompareBase(r);
    const cmpForDiag = baseRec ? compareRequestInputs(baseRec, r) : null;
    const attrForDiag = (baseRec && cmpForDiag) ? analyzeCacheBreakAttribution(baseRec, r, cmpForDiag) : null;
    const diagHints = diagnoseRecord(r, all, cmpForDiag, attrForDiag);

    const tm = computeTimingMetrics(r);
    const timingBadge = formatTimingBadge(r);
    const cachePill = tm.cacheHitPct !== null
        ? `<span class="meta-pill meta-pill-cache">缓存命中 ${tm.cacheHitPct}%</span>`
        : (tm.cacheCreationTokens !== null ? `<span class="meta-pill meta-pill-cache">缓存写入 ${tm.cacheCreationTokens.toLocaleString()}</span>` : '');
    const usageBadge = r.usage
        ? (r.usage.completionTokens !== undefined
            ? `Token: ↑${(r.usage.promptTokens ?? '?').toLocaleString()} / ↓${r.usage.completionTokens.toLocaleString()}`
            : `Token: ↑${(r.usage.promptTokens ?? r.usage.totalTokens ?? '?').toLocaleString()}`)
        : `入 ${formatChars(r.totalInputChars || 0)} · 出 ${formatChars((r.rawReply || '').length)}`;

    let bodyHtml = '';
    if (state.activeTab === 'reply') bodyHtml = renderReplyTab(r);
    else if (state.activeTab === 'input') bodyHtml = renderInputTab(r);
    else if (state.activeTab === 'diff') bodyHtml = renderDiffTab(r);
    else if (state.activeTab === 'raw') bodyHtml = renderRawTab(r);
    else bodyHtml = renderDiagTab(r);

    const singleExportHtml = state.replaySession
        ? `<button type="button" class="btn-mini" data-action="export-replay-single-md">导出 MD</button>
           <button type="button" class="btn-mini" data-action="export-replay-single-json">导出 JSON</button>`
        : `<a class="btn-mini" style="text-decoration:none;" href="${authQuery(`/inspector/api/export?format=md&id=${r.id}`)}">导出 MD</a>
           <a class="btn-mini" style="text-decoration:none;" href="${authQuery(`/inspector/api/export?format=json&id=${r.id}`)}">导出 JSON</a>`;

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
                <button type="button" class="btn-mini btn-help" data-action="copy-help-card" title="复制不含聊天正文、已自动脱敏的精简 Markdown 诊断卡片">复制求助卡</button>
                ${singleExportHtml}
            </div>
        </div>
        <div class="tabs">
            <button type="button" class="tab ${state.activeTab === 'reply' ? 'active' : ''}" data-tab="reply">原始回复</button>
            <button type="button" class="tab ${state.activeTab === 'input' ? 'active' : ''}" data-tab="input">完整输入 (${(r.messages || []).length})</button>
            <button type="button" class="tab ${state.activeTab === 'diff' ? 'active' : ''}" data-tab="diff">缓存对比</button>
            <button type="button" class="tab ${state.activeTab === 'raw' ? 'active' : ''}" data-tab="raw">原始响应包</button>
            <button type="button" class="tab ${state.activeTab === 'diag' ? 'active' : ''}" data-tab="diag">网络与诊断</button>
        </div>
        <div class="detail-scroll">
            ${renderDiagnosticHintsHtml(diagHints, '')}
            ${bodyHtml}
        </div>
    `;
}

function renderAll() {
    toggleCaptureBtn.textContent = state.config.enabled ? '暂停录制' : '恢复录制';
    toggleCaptureBtn.classList.toggle('btn-warn', !state.config.enabled);
    renderReplayBanner();
    renderFilterBars();
    renderStatsBar();
    renderRulesBar();
    renderList();
    if (document.activeElement?.id !== 'msg-search' && document.activeElement?.id !== 'diff-base-select' && document.activeElement?.id !== 'role-filter') {
        renderDetail();
    }
}

function loadImportedText(text, filename = 'imported-traffic.json') {
    try {
        const parsed = parseImportedTrafficJson(text, {
            filename,
            customRules: state.customRules,
        });
        state.replaySession = parsed;
        state.importError = '';
        state.filterCategory = 'all';
        state.filterSourceLabel = 'all';
        state.selectedId = parsed.records[0]?.id ?? null;
        state.compareBaseByRec.clear();
        state.expandedDiffKeys.clear();
        state.expandedMsgKeys.clear();
        if (state.layoutMode === 'portrait') {
            state.mobileView = 'list';
            appEl.dataset.mobileView = 'list';
        }
        renderAll();
    } catch (err) {
        state.importError = err instanceof Error ? err.message : String(err);
        renderReplayBanner();
    }
}

function handleImportFiles(fileList) {
    const file = fileList?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => loadImportedText(String(reader.result || ''), file.name);
    reader.onerror = () => {
        state.importError = '读取本地文件失败';
        renderReplayBanner();
    };
    reader.readAsText(file, 'utf-8');
}

async function applyCustomRulesUpdate(nextRules) {
    state.customRules = saveLocalCustomRules(nextRules);
    for (const r of state.records) applyCustomRulesToRecord(r, state.customRules);
    if (state.replaySession) {
        for (const r of state.replaySession.records) applyCustomRulesToRecord(r, state.customRules);
    }
    renderAll();
    try {
        await fetch('/inspector/api/config', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ customRules: state.customRules }),
        });
    } catch {
        // 忽略同步失败，本地规则仍已保存生效
    }
}

function upsertRecord(rec) {
    if (state.customRules.length > 0) applyCustomRulesToRecord(rec, state.customRules);
    const idx = state.records.findIndex(x => x.id === rec.id);
    if (idx >= 0) state.records[idx] = rec;
    else state.records.unshift(rec);
    if (state.replaySession) {
        renderReplayBanner();
        return;
    }
    renderAll();
}

async function init() {
    const res = await fetch('/inspector/api/state', { headers: authHeaders() });
    if (res.status === 401) {
        const t = prompt('请输入本地反代访问密码 (--token):') || '';
        state.token = t;
        return init();
    }
    const data = await res.json();
    state.config = data.config;
    state.addresses = data.addresses;
    if (Array.isArray(data.config?.customRules) && data.config.customRules.length > 0) {
        state.customRules = saveLocalCustomRules(data.config.customRules);
    } else if (state.customRules.length > 0) {
        fetch('/inspector/api/config', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ customRules: state.customRules }),
        }).catch(() => {});
    }
    state.records = (data.records || []).map(r => {
        if (state.customRules.length > 0) applyCustomRulesToRecord(r, state.customRules);
        return r;
    });
    defaultUpstreamEl.value = state.config.defaultUpstream || '';
    optPersistEl.checked = Boolean(state.config.persist);
    updateDynamicUrls();
    renderAll();

    const es = new EventSource(authQuery('/inspector/events'));
    es.onopen = () => liveDotEl.classList.remove('offline');
    es.onerror = () => liveDotEl.classList.add('offline');
    es.addEventListener('record', (e) => {
        try { upsertRecord(JSON.parse(e.data)); } catch {}
    });
    es.addEventListener('clear', () => {
        state.records = [];
        if (!state.replaySession) {
            state.selectedId = null;
            state.filterSourceLabel = 'all';
            state.compareBaseByRec.clear();
            state.expandedDiffKeys.clear();
            state.mobileView = 'list';
            appEl.dataset.mobileView = 'list';
        }
        renderAll();
    });
    es.addEventListener('config', (e) => {
        try {
            const cfg = JSON.parse(e.data);
            Object.assign(state.config, cfg);
            if (Array.isArray(cfg.customRules)) {
                state.customRules = saveLocalCustomRules(cfg.customRules);
                for (const r of state.records) applyCustomRulesToRecord(r, state.customRules);
            }
            defaultUpstreamEl.value = state.config.defaultUpstream || '';
            optPersistEl.checked = Boolean(state.config.persist);
            renderAll();
        } catch {}
    });
}

// 拖拽导入 JSON / JSONL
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
    handleImportFiles(e.dataTransfer.files);
});

importFileInput?.addEventListener('change', (e) => {
    handleImportFiles(e.target.files);
    e.target.value = '';
});

// 交互事件绑定
toggleStatsBtn?.addEventListener('click', () => {
    state.showStatsBar = !state.showStatsBar;
    if (state.showStatsBar && state.layoutMode === 'portrait' && state.mobileView === 'detail') {
        state.mobileView = 'list';
        appEl.dataset.mobileView = 'list';
        renderList();
    }
    renderStatsBar();
});

toggleRulesBtn?.addEventListener('click', () => {
    state.showRulesBar = !state.showRulesBar;
    if (state.showRulesBar && state.layoutMode === 'portrait' && state.mobileView === 'detail') {
        state.mobileView = 'list';
        appEl.dataset.mobileView = 'list';
        renderList();
    }
    renderRulesBar();
});

document.getElementById('btn-import-json')?.addEventListener('click', () => {
    importFileInput?.click();
});

document.getElementById('btn-setup').addEventListener('click', () => {
    setupDrawerEl.classList.toggle('hidden');
});

dynInputEl.addEventListener('input', updateDynamicUrls);

document.getElementById('btn-save-config').addEventListener('click', async () => {
    await fetch('/inspector/api/config', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
            defaultUpstream: defaultUpstreamEl.value.trim(),
            persist: optPersistEl.checked,
        }),
    });
    const btn = document.getElementById('btn-save-config');
    btn.textContent = '已生效 ✓';
    setTimeout(() => { btn.textContent = '保存生效'; }, 1200);
});

optPersistEl.addEventListener('change', async () => {
    await fetch('/inspector/api/config', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ persist: optPersistEl.checked }),
    });
});

toggleCaptureBtn.addEventListener('click', async () => {
    const next = !state.config.enabled;
    await fetch('/inspector/api/config', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ enabled: next }),
    });
});

document.getElementById('btn-clear').addEventListener('click', async () => {
    if (state.replaySession) {
        state.replaySession = null;
        state.importError = '';
        state.selectedId = state.records[0]?.id ?? null;
        renderAll();
        return;
    }
    await fetch('/inspector/api/clear', { method: 'POST', headers: authHeaders() });
});

document.getElementById('btn-export-md').addEventListener('click', () => {
    if (state.replaySession) {
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        downloadTextFile(`stti-replay-${ts}.md`, buildSharedExportMarkdown(getFilteredRecords()), 'text/markdown;charset=utf-8');
        return;
    }
    location.href = authQuery('/inspector/api/export?format=md');
});

document.getElementById('btn-export-json').addEventListener('click', () => {
    if (state.replaySession) {
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        downloadTextFile(`stti-replay-${ts}.json`, JSON.stringify({
            exportedAt: new Date().toISOString(),
            exporter: 'ST-Traffic-Inspector Replay Export',
            redacted: true,
            count: getFilteredRecords().length,
            records: getFilteredRecords(),
        }, null, 2), 'application/json;charset=utf-8');
        return;
    }
    location.href = authQuery('/inspector/api/export?format=json');
});

listSearchEl.addEventListener('input', () => {
    state.searchQuery = listSearchEl.value;
    renderList();
    renderDetail();
});

rulesBarEl?.addEventListener('change', (e) => {
    const toggleId = e.target?.dataset?.ruleToggle;
    if (!toggleId) return;
    const next = state.customRules.map(r => (r.id === toggleId ? { ...r, enabled: e.target.checked } : r));
    void applyCustomRulesUpdate(next);
});

appEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button, .item');
    if (!btn) return;

    if (btn.dataset.copyTarget) {
        const el = document.getElementById(btn.dataset.copyTarget);
        if (el) copyTextWithFeedback(el.textContent || '', btn);
        return;
    }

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
        const next = state.customRules.filter(r => r.id !== btn.dataset.ruleDelete);
        void applyCustomRulesUpdate(next);
        return;
    }

    const action = btn.dataset.action;
    if (action === 'back-to-list') {
        state.mobileView = 'list';
        appEl.dataset.mobileView = 'list';
        renderList();
        return;
    }
    if (action === 'import-json') {
        importFileInput?.click();
        return;
    }
    if (action === 'exit-replay') {
        state.replaySession = null;
        state.importError = '';
        state.selectedId = state.records[0]?.id ?? null;
        state.filterCategory = 'all';
        state.filterSourceLabel = 'all';
        state.compareBaseByRec.clear();
        state.expandedDiffKeys.clear();
        renderAll();
        return;
    }
    if (action === 'dismiss-import-error') {
        state.importError = '';
        renderReplayBanner();
        return;
    }
    if (action === 'close-rules') {
        state.showRulesBar = false;
        renderRulesBar();
        return;
    }
    if (action === 'add-custom-rule') {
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
            ...state.customRules,
            { id: `r_${Date.now().toString(36)}`, enabled: true, matchType, pattern, categoryId, sourceLabel, taskLabel },
        ];
        void applyCustomRulesUpdate(next);
        return;
    }
    if (action === 'toggle-expand-all') {
        state.expandAllMsgs = !state.expandAllMsgs;
        renderDetail();
        return;
    }
    if (action === 'toggle-diff-only') {
        state.diffOnlyChanged = !state.diffOnlyChanged;
        renderDetail();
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

    const r = getActiveRecords().find(x => x.id === state.selectedId);
    if (!r) return;

    if (action === 'copy-help-card') {
        const all = getActiveRecords();
        const baseRec = resolveCompareBase(r);
        const cmp = baseRec ? compareRequestInputs(baseRec, r) : null;
        const attr = (baseRec && cmp) ? analyzeCacheBreakAttribution(baseRec, r, cmp) : null;
        const hints = diagnoseRecord(r, all, cmp, attr);
        copyTextWithFeedback(buildDiagnosticCardMarkdown(r, cmp, attr, hints), btn);
        return;
    }
    if (action === 'export-replay-single-md') {
        downloadTextFile(`st-request-${r.id}.md`, buildSharedExportMarkdown([r]), 'text/markdown;charset=utf-8');
        return;
    }
    if (action === 'export-replay-single-json') {
        downloadTextFile(`st-request-${r.id}.json`, JSON.stringify({ exportedAt: new Date().toISOString(), redacted: true, count: 1, records: [r] }, null, 2), 'application/json;charset=utf-8');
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
        else if (f === 'allMessages') {
            copyTextWithFeedback((r.messages || []).map(m => `=== [${m.index}] ${m.role} ===\n${m.content}`).join('\n\n'), btn);
        }
    }
});

detailEl.addEventListener('change', (e) => {
    if (e.target.id === 'role-filter') {
        state.msgRoleFilter = e.target.value;
        updateInputMsgListOnly();
    } else if (e.target.id === 'diff-base-select' && state.selectedId !== null) {
        state.compareBaseByRec.set(state.selectedId, Number(e.target.value));
        renderDetail();
    }
});

detailEl.addEventListener('input', (e) => {
    if (e.target.id === 'msg-search') {
        state.msgSearchQuery = e.target.value;
        updateInputMsgListOnly();
    }
});

// 便于自动化测试或高级用户直接以脚本导入文本回放
globalThis.STTIProxyUI = {
    importTrafficText: loadImportedText,
    getActiveRecords,
};

init();
