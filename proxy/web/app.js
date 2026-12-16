/**
 * ST-Traffic-Inspector 方案 B 独立 Web 审查面板逻辑
 * 支持 SSE 实时推送、按页面宽高比动态切换布局、手机竖屏单栏返回、接入地址生成器。
 */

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
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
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
        const st = r.status === 'pending'
            ? '<span class="status st-pending">进行中…</span>'
            : r.status === 'success'
                ? '<span class="status st-ok">成功</span>'
                : r.status === 'aborted'
                    ? '<span class="status st-abort">已中止</span>'
                    : `<span class="status st-err">失败 ${r.httpStatus || ''}</span>`;
        const usageStr = r.usage
            ? (r.usage.completionTokens !== undefined
                ? `↑${(r.usage.promptTokens ?? 0).toLocaleString()} ↓${r.usage.completionTokens.toLocaleString()}`
                : `↑${(r.usage.promptTokens ?? r.usage.totalTokens ?? 0).toLocaleString()}`)
            : `入${formatChars(r.totalInputChars)} · 出${formatChars((r.rawReply || '').length)}`;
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
                    ${st}
                </div>
            </div>
        `;
    }).join('');
}

function renderReplyTab(r) {
    const blocks = [];
    if (r.errorMessage) {
        blocks.push(`
            <div class="card card-error">
                <div class="card-head"><strong>上游报错原文 (HTTP ${r.httpStatus ?? '-'})</strong><button class="btn-mini" data-copy-field="error">复制</button></div>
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

function renderDiagTab(r) {
    return `
        <div class="card">
            <div class="card-head"><strong>本地反代抓包诊断（100% 最终上游真实报文）</strong></div>
            <div class="kv">
                <div><span>业务大类：</span><strong>${escapeHtml(r.categoryLabel || '探针/其他')}</strong></div>
                <div><span>来源归类：</span><strong>${escapeHtml(r.sourceLabel)} / ${escapeHtml(r.taskLabel)}</strong></div>
                <div><span>客户端识别：</span><strong>${escapeHtml(r.clientHint || '未知')}</strong></div>
                <div><span>路由方式：</span><strong>${r.routeMode === 'dynamic' ? '动态前缀 (/proxy/...)' : '默认上游转发'}</strong></div>
                <div><span>真实目标上游：</span><code>${escapeHtml(r.url)}</code></div>
                <div><span>HTTP 状态：</span><strong>${r.httpStatus ?? '-'} ${escapeHtml(r.httpStatusText)}</strong></div>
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

    const usageBadge = r.usage
        ? (r.usage.completionTokens !== undefined
            ? `Token: ↑${(r.usage.promptTokens ?? '?').toLocaleString()} / ↓${r.usage.completionTokens.toLocaleString()}`
            : `Token: ↑${(r.usage.promptTokens ?? r.usage.totalTokens ?? '?').toLocaleString()}`)
        : `入 ${formatChars(r.totalInputChars || 0)} · 出 ${formatChars((r.rawReply || '').length)}`;

    let bodyHtml = '';
    if (state.activeTab === 'reply') bodyHtml = renderReplyTab(r);
    else if (state.activeTab === 'input') bodyHtml = renderInputTab(r);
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
                <span class="meta-pill">${escapeHtml(usageBadge)}</span>
            </div>
            <div style="display:flex;gap:6px;">
                <a class="btn-mini" style="text-decoration:none;" href="${authQuery(`/inspector/api/export?format=md&id=${r.id}`)}">导出 MD</a>
                <a class="btn-mini" style="text-decoration:none;" href="${authQuery(`/inspector/api/export?format=json&id=${r.id}`)}">导出 JSON</a>
            </div>
        </div>
        <div class="tabs">
            <button type="button" class="tab ${state.activeTab === 'reply' ? 'active' : ''}" data-tab="reply">原始回复</button>
            <button type="button" class="tab ${state.activeTab === 'input' ? 'active' : ''}" data-tab="input">完整输入 (${(r.messages || []).length})</button>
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

    if (btn.dataset.toggleMsg) {
        const k = btn.dataset.toggleMsg;
        if (state.expandedMsgKeys.has(k)) state.expandedMsgKeys.delete(k);
        else state.expandedMsgKeys.add(k);
        renderDetail();
        return;
    }

    const r = state.records.find(x => x.id === state.selectedId);
    if (!r) return;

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
    }
});

detailEl.addEventListener('input', (e) => {
    if (e.target.id === 'msg-search') {
        state.msgSearchQuery = e.target.value;
        updateInputMsgListOnly();
    }
});

init();
