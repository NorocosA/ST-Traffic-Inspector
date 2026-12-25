/**
 * ST-Traffic-Inspector 方案 B 独立 Web 审查面板逻辑
 * 支持 SSE 实时推送、按页面宽高比动态切换布局、手机竖屏单栏返回、接入地址生成器、v1.3.0 缓存对比与流式耗时分析。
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
} from '/inspector/core/analytics.js';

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

const state = {
    records: [],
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
    compareBaseByRec: new Map(),
    diffOnlyChanged: true,
    expandedDiffKeys: new Set(),
    layoutMode: 'wide',
    mobileView: 'list',
    token: new URLSearchParams(location.search).get('token') || '',
};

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
    const t = str.trim();
    if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
        try { return JSON.stringify(JSON.parse(t), null, 2); } catch { return str; }
    }
    return str;
}

async function copyText(text, btn) {
    try {
        await navigator.clipboard.writeText(text);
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
    }
    if (btn) {
        const orig = btn.textContent;
        btn.textContent = '已复制 ✓';
        setTimeout(() => { btn.textContent = orig; }, 1200);
    }
}

function authHeaders(extra = {}) {
    return state.token ? { ...extra, 'x-stti-token': state.token } : extra;
}

function authQuery(baseUrl) {
    if (!state.token) return baseUrl;
    const sep = baseUrl.includes('?') ? '&' : '?';
    return `${baseUrl}${sep}token=${encodeURIComponent(state.token)}`;
}

/**
 * 按当前页面视口宽高比动态自动调整窗口布局与侧边栏比例。
 */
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

const catFiltersEl = document.getElementById('cat-filters');
const sourceBarEl = document.getElementById('source-bar');
const statsBarEl = document.getElementById('stats-bar');
const toggleStatsBtn = document.getElementById('btn-toggle-stats');

function getRecordCategoryId(r) {
    if (r?.categoryId) return r.categoryId;
    if (r?.sourceId === 'main') return r.taskLabel === '对话 / 静默生成' ? 'plot' : 'chat';
    if (r?.sourceId === 'baibai' || r?.sourceId === 'shujuku') return 'memory';
    if (r?.sourceId === 'xiaobaix') return 'plot';
    if (r?.sourceId === 'vector') return 'vector';
    return 'probe';
}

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
            const hay = `${r.model} ${r.url} ${r.clientHint} ${r.categoryLabel || ''} ${r.sourceLabel} ${r.taskLabel} ${r.errorMessage} ${(r.rawReply || '').slice(0, 600)}`.toLowerCase();
            if (!hay.includes(kw)) return false;
        }
        return true;
    });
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
    const summary = summarizeSessionRecords(state.records);
    if (summary.totalCalls === 0) {
        statsBarEl.innerHTML = '<div style="color:#94a3b8;">当前暂无捕获记录，发送消息后将按来源实时汇总调用次数与字数开销。</div>';
        return;
    }
    const tokenPart = summary.usageCount > 0
        ? `<span>Token <strong>↑${summary.totalPromptTokens.toLocaleString()} / ↓${summary.totalCompletionTokens.toLocaleString()}</strong>${summary.avgCacheHitPct !== null ? ` · <em class="cache-ok">缓存命中 ${summary.avgCacheHitPct}%</em>` : ''}</span>`
        : '';
    const pills = summary.bySource.slice(0, 8).map(s => `
        <button type="button" class="stat-pill ${state.filterSourceLabel === s.sourceLabel ? 'active' : ''}" data-source-filter="${escapeHtml(s.sourceLabel)}">
            <strong>${escapeHtml(s.sourceLabel)}</strong>
            <span>${s.count}次</span>
            <span>入${formatCharsShort(s.inputChars)}</span>
            ${s.errorCount > 0 ? `<span class="stat-err">${s.errorCount}错</span>` : ''}
        </button>
    `).join('');
    statsBarEl.innerHTML = `
        <div class="stats-overview">
            <span>共 <strong>${summary.totalCalls}</strong> 次调用（成功 ${summary.successCount}${summary.errorCount ? ` · <em class="stat-err">失败 ${summary.errorCount}</em>` : ''}${summary.abortedCount ? ` · 中止 ${summary.abortedCount}` : ''}）</span>
            <span>累计 <strong>入 ${formatCharsShort(summary.totalInputChars)} / 出 ${formatCharsShort(summary.totalOutputChars)}</strong></span>
            ${tokenPart}
            <span>总耗时 <strong>${formatDurationShort(summary.totalDurationMs)}</strong></span>
        </div>
        <div class="stats-pills">${pills}</div>
    `;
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
        const errInfo = r.status === 'error' ? describeErrorStatus(r) : null;
        const st = r.status === 'pending'
            ? '<span class="status st-pending">进行中…</span>'
            : r.status === 'success'
                ? '<span class="status st-ok">成功</span>'
                : r.status === 'aborted'
                    ? '<span class="status st-abort">已中止</span>'
                    : `<span class="status st-err" title="${escapeHtml(errInfo.headerSuffix)}">${escapeHtml(errInfo.badgeText)}</span>`;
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
        const inner = r.toolCalls.map((tc, i) => `
            <div style="border-top:1px solid rgba(148,163,184,0.12);">
                <div class="card-head" style="color:#fcd34d;"><span>#${i + 1} <strong>${escapeHtml(tc?.function?.name || tc?.name || 'tool')}</strong></span><button class="btn-mini" data-copy-tc="${i}">复制参数</button></div>
                <pre class="pre">${escapeHtml(prettyMaybeJson(tc?.function?.arguments ?? tc?.arguments ?? tc))}</pre>
            </div>
        `).join('');
        blocks.push(`<div class="card card-tools"><div class="card-head"><strong>工具调用 (Tool Calls · ${r.toolCalls.length} 个)</strong></div>${inner}</div>`);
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
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                        <span class="role role-${escapeHtml(m.role)}">${escapeHtml(m.role)}</span>
                        <span style="font-size:11px;color:#94a3b8;">#${m.index}${m.name ? ` · ${escapeHtml(m.name)}` : ''}</span>
                        <span style="font-size:11px;color:#94a3b8;">${formatChars(m.chars || 0)} (${pct}%)</span>
                    </div>
                    <div style="display:flex;gap:6px;">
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
    const chosenId = state.compareBaseByRec.get(r.id);
    if (chosenId !== undefined) {
        const hit = state.records.find(x => x.id === chosenId && x.id !== r.id);
        if (hit) return hit;
    }
    return findDefaultCompareTarget(state.records, r);
}

function renderDiffTab(r) {
    const candidates = state.records.filter(x => x.id !== r.id && Array.isArray(x.messages) && x.messages.length > 0);
    if (candidates.length === 0) {
        return '<div class="empty">至少捕获 2 条带消息输入的请求后，这里会自动对比前后两次最终上游输入并标出 Prompt Cache 失效断点。</div>';
    }
    const baseRec = resolveCompareBase(r) || candidates[0];
    const cmp = compareRequestInputs(baseRec, r);
    if (!cmp) return '<div class="empty">无法生成对比结果</div>';

    const optHtml = candidates.map(c => {
        const sel = c.id === baseRec.id ? 'selected' : '';
        return `<option value="${c.id}" ${sel}>${escapeHtml(`#${c.id} [${c.sourceLabel || '请求'}] ${c.model || '(无模型)'} · ${formatTime(c.startedAt)} (${c.messages.length}条)`)}</option>`;
    }).join('');
    const deltaSign = cmp.totalCharDelta >= 0 ? '+' : '';
    const tokDeltaHtml = cmp.promptTokenDelta !== null
        ? `<span class="meta-pill">Prompt Token ${cmp.promptTokenDelta >= 0 ? '+' : ''}${cmp.promptTokenDelta.toLocaleString()}</span>`
        : '';
    const firstBreakHtml = cmp.firstDiff && cmp.firstDiff.kind !== 'added' ? `
        <div class="diff-break-box">
            <div class="diff-break-line diff-del"><span>基准 #${baseRec.id}</span><code>${escapeHtml(cmp.firstDiff.baseSnippet)}</code></div>
            <div class="diff-break-line diff-add"><span>当前 #${r.id}</span><code>${escapeHtml(cmp.firstDiff.currSnippet)}</code></div>
        </div>
    ` : '';
    const toolsCardHtml = cmp.toolsChanged ? `
        <div class="card card-error">
            <div class="card-head"><strong>🔥 tools 工具定义变动</strong><span>${cmp.toolsChanged.prevCount} → ${cmp.toolsChanged.currCount} 个 (${cmp.toolsChanged.charDelta >= 0 ? '+' : ''}${formatCharsShort(cmp.toolsChanged.charDelta)})</span></div>
            <div class="kv"><div>工具定义变动会令整段 Prompt Cache 从头重建。</div></div>
        </div>
    ` : '';
    const shownRows = state.diffOnlyChanged ? cmp.rows.filter(row => row.status !== 'same') : cmp.rows;
    const rowsHtml = shownRows.length === 0
        ? '<div class="empty">当前筛选下无变动消息（两次最终上游输入完全一致）。</div>'
        : shownRows.map(row => {
            const diffKey = `${baseRec.id}->${r.id}:${row.index}`;
            const autoOpen = Boolean(row.isFirstBreak && row.status === 'modified');
            const isOpenDiff = autoOpen ? !state.expandedDiffKeys.has(`closed:${diffKey}`) : state.expandedDiffKeys.has(diffKey);
            const badgeHtml = row.status === 'same'
                ? (row.inPrefix ? '<span class="diff-tag diff-tag-ok">✓ 缓存前缀</span>' : '<span class="diff-tag">一致</span>')
                : row.status === 'modified'
                    ? `<span class="diff-tag ${row.isFirstBreak ? 'diff-tag-break' : 'diff-tag-warn'}">${row.isFirstBreak ? '🔥 首次缓存断点' : '已改动'}</span>`
                    : row.status === 'added'
                        ? '<span class="diff-tag diff-tag-add">+ 新增消息</span>'
                        : '<span class="diff-tag diff-tag-del">- 已移除</span>';
            const charStr = row.status === 'same'
                ? formatCharsShort(row.currChars)
                : `${formatCharsShort(row.baseChars)} → ${formatCharsShort(row.currChars)} (${row.charDelta >= 0 ? '+' : ''}${formatCharsShort(row.charDelta)})`;
            let bodyHtml = '';
            if (isOpenDiff) {
                if (row.status === 'modified') {
                    const ld = computeLineDiff(row.baseMsg?.content || '', row.currMsg?.content || '');
                    bodyHtml = `<div class="line-diff">${ld.hunks.map(h => h.type === 'skip'
                        ? `<div class="dl dl-skip">${escapeHtml(h.text)}</div>`
                        : `<div class="dl dl-${h.type}"><span class="dl-sign">${h.type === 'add' ? '+' : h.type === 'del' ? '-' : ' '}</span><span>${escapeHtml(h.text)}</span></div>`).join('')}</div>`;
                } else if (row.status === 'added') {
                    const t = row.currMsg?.content || '';
                    bodyHtml = `<pre class="pre diff-add-pre">${escapeHtml(t.slice(0, 2400))}${t.length > 2400 ? '…' : ''}</pre>`;
                } else if (row.status === 'removed') {
                    const t = row.baseMsg?.content || '';
                    bodyHtml = `<pre class="pre diff-del-pre">${escapeHtml(t.slice(0, 2400))}${t.length > 2400 ? '…' : ''}</pre>`;
                } else {
                    const t = row.currMsg?.content || '';
                    bodyHtml = `<pre class="pre">${escapeHtml(t.slice(0, 400))}${t.length > 400 ? '…' : ''}</pre>`;
                }
            }
            return `
                <div class="msg-card diff-card-${row.status}${row.isFirstBreak ? ' diff-card-break' : ''}">
                    <div class="msg-head">
                        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                            ${badgeHtml}
                            <span class="role role-${escapeHtml(row.role || 'user')}">${escapeHtml(row.role || 'unknown')}</span>
                            ${row.roleChanged ? `<span class="diff-tag diff-tag-del">原 ${escapeHtml(row.baseRole)}</span>` : ''}
                            <span style="font-size:11px;color:#94a3b8;">#${row.index}${row.name ? ` · ${escapeHtml(row.name)}` : ''}</span>
                            <span style="font-size:11px;color:#94a3b8;">${escapeHtml(charStr)}</span>
                        </div>
                        <button type="button" class="btn-mini" data-toggle-diff="${escapeHtml(diffKey)}" data-auto-open="${autoOpen ? '1' : '0'}">${isOpenDiff ? '收起对比' : '展开行级差异'}</button>
                    </div>
                    ${bodyHtml}
                </div>
            `;
        }).join('');

    return `
        <div class="diff-toolbar">
            <label class="diff-picker"><span>对比基准：</span><select class="select" id="diff-base-select">${optHtml}</select></label>
            <button type="button" class="btn-mini ${state.diffOnlyChanged ? 'btn-active' : ''}" data-action="toggle-diff-only">${state.diffOnlyChanged ? `仅看变动 (${cmp.modifiedCount + cmp.addedCount + cmp.removedCount})` : `显示全部 (${cmp.rows.length})`}</button>
        </div>
        <div class="diff-verdict diff-verdict-${cmp.verdict.level}">
            <div class="diff-verdict-top">
                <strong>${escapeHtml(cmp.verdict.title)}</strong>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                    <span class="meta-pill">有效前缀一致度 ${cmp.effectiveCacheRatio}%</span>
                    <span class="meta-pill">输入变化 ${deltaSign}${formatCharsShort(cmp.totalCharDelta)}</span>
                    ${tokDeltaHtml}
                </div>
            </div>
            <div style="font-size:12px;color:#cbd5e1;line-height:1.5;">${escapeHtml(cmp.verdict.detail)}</div>
            <div class="diff-meter"><div class="diff-meter-fill diff-meter-${cmp.verdict.level}" style="width:${Math.max(2, Math.min(100, cmp.effectiveCacheRatio))}%"></div></div>
            ${firstBreakHtml}
        </div>
        ${toolsCardHtml}
        <div style="display:flex;flex-direction:column;gap:8px;">${rowsHtml}</div>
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
        <div class="card">
            <div class="card-head"><strong>本地反代抓包诊断（100% 最终上游真实报文）</strong></div>
            <div class="kv">
                <div><span>业务大类：</span><strong>${escapeHtml(r.categoryLabel || '探针/其他')}</strong></div>
                <div><span>来源归类：</span><strong>${escapeHtml(r.sourceLabel)} / ${escapeHtml(r.taskLabel)}</strong></div>
                <div><span>客户端识别：</span><strong>${escapeHtml(r.clientHint || '未知')}</strong></div>
                <div><span>路由方式：</span><strong>${r.routeMode === 'dynamic' ? '动态前缀 (/proxy/...)' : '默认上游转发'}</strong></div>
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
        <div class="card">
            <div class="card-head"><strong>上游响应头（敏感项已打码）</strong></div>
            <pre class="pre">${escapeHtml(JSON.stringify(r.responseHeaders ?? {}, null, 2))}</pre>
        </div>
    `;
}

function renderDetail() {
    const items = getFilteredRecords();
    const r = items.find(x => x.id === state.selectedId);
    if (!r) {
        detailEl.innerHTML = '<div class="empty">请选择左侧任意一条记录查看 100% 最终上游真实输入与原始回复。</div>';
        return;
    }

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
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="btn-mini btn-help" data-action="copy-help-card" title="复制不含聊天正文、已自动脱敏的精简 Markdown 诊断卡片">复制求助卡</button>
                <a class="btn-mini" style="text-decoration:none;" href="${authQuery(`/inspector/api/export?format=md&id=${r.id}`)}">导出 MD</a>
                <a class="btn-mini" style="text-decoration:none;" href="${authQuery(`/inspector/api/export?format=json&id=${r.id}`)}">导出 JSON</a>
            </div>
        </div>
        <div class="tabs">
            <button type="button" class="tab ${state.activeTab === 'reply' ? 'active' : ''}" data-tab="reply">原始回复</button>
            <button type="button" class="tab ${state.activeTab === 'input' ? 'active' : ''}" data-tab="input">完整输入 (${(r.messages || []).length})</button>
            <button type="button" class="tab ${state.activeTab === 'diff' ? 'active' : ''}" data-tab="diff">缓存对比</button>
            <button type="button" class="tab ${state.activeTab === 'raw' ? 'active' : ''}" data-tab="raw">原始响应包</button>
            <button type="button" class="tab ${state.activeTab === 'diag' ? 'active' : ''}" data-tab="diag">网络与诊断</button>
        </div>
        <div class="detail-scroll">${bodyHtml}</div>
    `;
}

function renderAll() {
    toggleCaptureBtn.textContent = state.config.enabled ? '暂停录制' : '恢复录制';
    toggleCaptureBtn.classList.toggle('btn-warn', !state.config.enabled);
    renderFilterBars();
    renderStatsBar();
    renderList();
    if (document.activeElement?.id !== 'msg-search') {
        renderDetail();
    }
}

function upsertRecord(rec) {
    const idx = state.records.findIndex(x => x.id === rec.id);
    if (idx >= 0) state.records[idx] = rec;
    else state.records.unshift(rec);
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
    state.records = data.records || [];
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
        state.selectedId = null;
        state.filterSourceLabel = 'all';
        state.compareBaseByRec.clear();
        state.expandedDiffKeys.clear();
        state.mobileView = 'list';
        appEl.dataset.mobileView = 'list';
        renderAll();
    });
    es.addEventListener('config', (e) => {
        try {
            Object.assign(state.config, JSON.parse(e.data));
            defaultUpstreamEl.value = state.config.defaultUpstream || '';
            optPersistEl.checked = Boolean(state.config.persist);
            renderAll();
        } catch {}
    });
}

// 交互事件绑定
toggleStatsBtn?.addEventListener('click', () => {
    state.showStatsBar = !state.showStatsBar;
    renderStatsBar();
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
    await fetch('/inspector/api/clear', { method: 'POST', headers: authHeaders() });
});

document.getElementById('btn-export-md').addEventListener('click', () => {
    location.href = authQuery('/inspector/api/export?format=md');
});

document.getElementById('btn-export-json').addEventListener('click', () => {
    location.href = authQuery('/inspector/api/export?format=json');
});

listSearchEl.addEventListener('input', () => {
    state.searchQuery = listSearchEl.value;
    renderList();
    renderDetail();
});

appEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button, .item');
    if (!btn) return;

    if (btn.dataset.copyTarget) {
        const el = document.getElementById(btn.dataset.copyTarget);
        if (el) copyText(el.textContent || '', btn);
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

    if (btn.dataset.action === 'back-to-list') {
        state.mobileView = 'list';
        appEl.dataset.mobileView = 'list';
        renderList();
        return;
    }

    if (btn.dataset.action === 'toggle-expand-all') {
        state.expandAllMsgs = !state.expandAllMsgs;
        renderDetail();
        return;
    }

    if (btn.dataset.action === 'toggle-diff-only') {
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

    const r = state.records.find(x => x.id === state.selectedId);
    if (!r) return;

    if (btn.dataset.action === 'copy-help-card') {
        const baseRec = resolveCompareBase(r);
        const cmp = baseRec ? compareRequestInputs(baseRec, r) : null;
        copyText(buildDiagnosticCardMarkdown(r, cmp), btn);
        return;
    }

    if (btn.dataset.copyMsg !== undefined) {
        const m = r.messages?.[Number(btn.dataset.copyMsg)];
        if (m) copyText(m.content, btn);
        return;
    }
    if (btn.dataset.copyTc !== undefined) {
        const tc = r.toolCalls?.[Number(btn.dataset.copyTc)];
        if (tc) copyText(prettyMaybeJson(tc?.function?.arguments ?? tc?.arguments ?? tc), btn);
        return;
    }
    if (btn.dataset.copyField) {
        const f = btn.dataset.copyField;
        if (f === 'error') copyText(r.errorMessage, btn);
        else if (f === 'reasoning') copyText(r.reasoning, btn);
        else if (f === 'rawReply') copyText(r.rawReply, btn);
        else if (f === 'tools') copyText(JSON.stringify(r.tools ?? [], null, 2), btn);
        else if (f === 'rawResponsePreview') copyText(r.rawResponsePreview, btn);
        else if (f === 'rawRequestBody') copyText(typeof r.rawRequestBody === 'string' ? r.rawRequestBody : JSON.stringify(r.rawRequestBody ?? {}, null, 2), btn);
        else if (f === 'allMessages') {
            copyText((r.messages || []).map(m => `=== [${m.index}] ${m.role} ===\n${m.content}`).join('\n\n'), btn);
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

init();
