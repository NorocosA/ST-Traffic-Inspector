/**
 * ST-Traffic-Inspector v1.4.0 三端共享渲染与回放导入层（零外部依赖）
 * 供扩展端 (ui/panel.js)、独立本地反代端 (proxy/web/app.js) 与纯静态离线查看器 (viewer/app.js) 共同复用。
 */

import {
    analyzeCacheBreakAttribution,
    compareRequestInputs,
    computeLineDiff,
    describeErrorStatus,
    formatCharsShort,
    formatDurationShort,
    formatTimingBadge,
    getToolCallsCharCount,
} from './analytics.js';
import {
    applyCustomRulesToRecord,
    VALID_CATEGORY_MAP,
} from './rules.js';

export function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function formatTime(ts) {
    if (!ts) return '--:--:--';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '--:--:--';
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '0.0s';
    return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)}s`;
}

export function formatChars(n) {
    if (!Number.isFinite(n)) return '0';
    if (n >= 10000) return `${(n / 10000).toFixed(2)}万字`;
    return `${Math.round(n).toLocaleString()}字`;
}

export function prettyMaybeJson(str) {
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
 * 拆出可读文本字段（保留真实换行）以便直接阅读。
 * @param {unknown} rawArgs
 * @returns {Array<{ key: string, value: string }> | null}
 */
export function extractReadableToolFields(rawArgs) {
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

export async function copyTextWithFeedback(text, btn) {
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

export function downloadTextFile(filename, content, mime = 'text/plain;charset=utf-8') {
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

const CATEGORY_LABEL_TO_ID = Object.freeze({
    '主对话': 'chat',
    '记忆/数据库': 'memory',
    '剧情/变量': 'plot',
    '改写/润色': 'rewrite',
    '生图/语音': 'media',
    '向量/重排': 'vector',
    '探针/其他': 'probe',
});

export function getRecordCategoryId(r) {
    if (r?.categoryId && r.categoryId in VALID_CATEGORY_MAP) return r.categoryId;
    const byLabel = CATEGORY_LABEL_TO_ID[String(r?.categoryLabel || r?.category || '').trim()];
    if (byLabel) return byLabel;
    const src = String(r?.sourceLabel || r?.source || '');
    const task = String(r?.taskLabel || r?.task || '');
    const url = String(r?.url || '');
    if (/向量|重排|rerank|embedding/i.test(`${task} ${url}`) || r?.sourceId === 'vector') return 'vector';
    if (/生图|语音|tts|comfy|novelai|image/i.test(`${src} ${task} ${url}`)) return 'media';
    if (/探针|连通测试|GG缓存/i.test(`${src} ${task}`)) return 'probe';
    if (/改写|润色|审校|柏宝砚|墨韵|卢克之光/i.test(`${src} ${task}`)) return 'rewrite';
    if (/柏宝书|龙血数据库|记忆|摘要|数据库|鱼忆|LoreCodex|千千结|哈罗|Horae|WikiCore/i.test(`${src} ${task}`) || r?.sourceId === 'baibai' || r?.sourceId === 'shujuku') {
        return /剧情推进/.test(task) ? 'plot' : 'memory';
    }
    if (/小白X|故事神谕|构画|Amily2|狐神抚|MVU|导演|手机|iPhonie/i.test(`${src} ${task}`) || r?.sourceId === 'xiaobaix') return 'plot';
    if (src === '主对话' || r?.sourceId === 'main') return task === '对话 / 静默生成' ? 'plot' : 'chat';
    return 'probe';
}

/**
 * 统一渲染记录状态角标（支持 pending / success / aborted / dry-run / error）。
 */
export function renderStatusBadgeHtml(r, clsPrefix = 'stti-') {
    const p = clsPrefix;
    if (r.status === 'pending') return `<span class="${p}status ${p}st-pending">进行中…</span>`;
    if (r.status === 'dry-run' || r.dryRun) return `<span class="${p}status ${p}st-dryrun" title="网络层干跑预览（未发往上游，0 Token）">干跑</span>`;
    if (r.status === 'success') return `<span class="${p}status ${p}st-ok">成功</span>`;
    if (r.status === 'aborted') return `<span class="${p}status ${p}st-abort">已中止</span>`;
    const errInfo = describeErrorStatus(r);
    return `<span class="${p}status ${p}st-err" title="${escapeHtml(errInfo.headerSuffix)}">${escapeHtml(errInfo.badgeText)}</span>`;
}

function normalizeImportedMessages(rawMsgs) {
    if (!Array.isArray(rawMsgs)) return [];
    return rawMsgs.map((m, idx) => {
        const content = typeof m?.content === 'string'
            ? m.content
            : (m?.content !== undefined && m?.content !== null ? JSON.stringify(m.content, null, 2) : '');
        const toolCalls = Array.isArray(m?.toolCalls) ? m.toolCalls : (Array.isArray(m?.tool_calls) ? m.tool_calls : undefined);
        const chars = Number.isFinite(Number(m?.chars)) ? Number(m.chars) : content.length;
        return {
            index: Number.isFinite(Number(m?.index)) ? Number(m.index) : idx,
            role: String(m?.role || 'user'),
            name: m?.name ? String(m.name) : '',
            content,
            chars,
            ...(toolCalls?.length ? { toolCalls } : {}),
        };
    });
}

function normalizeImportedRecord(raw, fallbackId) {
    if (!raw || typeof raw !== 'object') return null;
    const startedAt = Number.isFinite(Number(raw.startedAt))
        ? Number(raw.startedAt)
        : (raw.time ? Date.parse(String(raw.time)) : Date.now());
    const safeStartedAt = Number.isFinite(startedAt) ? startedAt : Date.now();
    const durationMs = Number.isFinite(Number(raw.durationMs)) ? Number(raw.durationMs) : 0;
    const messages = normalizeImportedMessages(raw.messages);
    const computedInputChars = messages.reduce((s, m) => s + (m.chars || 0), 0);
    const totalInputChars = Number.isFinite(Number(raw.totalInputChars)) ? Number(raw.totalInputChars) : computedInputChars;

    const sourceLabel = String(raw.sourceLabel || raw.source || '未知');
    const taskLabel = String(raw.taskLabel || raw.task || sourceLabel || '请求');
    const categoryId = getRecordCategoryId({
        categoryId: raw.categoryId,
        categoryLabel: raw.categoryLabel || raw.category,
        sourceId: raw.sourceId,
        sourceLabel,
        taskLabel,
        url: raw.url,
    });
    const catMeta = VALID_CATEGORY_MAP[categoryId] || VALID_CATEGORY_MAP.probe;
    const rawReply = typeof raw.rawReply === 'string' ? raw.rawReply : '';
    const reasoning = typeof raw.reasoning === 'string' ? raw.reasoning : '';

    return {
        id: Number.isFinite(Number(raw.id)) ? Number(raw.id) : fallbackId,
        startedAt: safeStartedAt,
        finishedAt: Number.isFinite(Number(raw.finishedAt)) ? Number(raw.finishedAt) : (safeStartedAt + durationMs),
        durationMs,
        firstByteMs: Number.isFinite(Number(raw.firstByteMs)) ? Number(raw.firstByteMs) : null,
        ttftMs: Number.isFinite(Number(raw.ttftMs)) ? Number(raw.ttftMs) : null,
        firstContentMs: Number.isFinite(Number(raw.firstContentMs)) ? Number(raw.firstContentMs) : null,
        status: String(raw.status || (raw.errorMessage ? 'error' : 'success')),
        dryRun: Boolean(raw.dryRun || raw.status === 'dry-run'),
        httpStatus: raw.httpStatus !== undefined ? raw.httpStatus : null,
        httpStatusText: String(raw.httpStatusText || ''),
        method: String(raw.method || 'POST'),
        url: String(raw.url || ''),
        transport: String(raw.transport || 'tavern-backend'),
        routeMode: raw.routeMode ? String(raw.routeMode) : undefined,
        clientHint: raw.clientHint ? String(raw.clientHint) : undefined,
        kind: String(raw.kind || 'chat'),
        sourceId: String(raw.sourceId || (categoryId === 'chat' ? 'main' : 'other-ext')),
        sourceLabel,
        taskLabel,
        categoryId: catMeta.id,
        categoryLabel: catMeta.label,
        badgeClass: String(raw.badgeClass || catMeta.badgeClass),
        model: String(raw.model || ''),
        stream: Boolean(raw.stream),
        requestHeaders: raw.requestHeaders && typeof raw.requestHeaders === 'object' ? raw.requestHeaders : {},
        responseHeaders: raw.responseHeaders && typeof raw.responseHeaders === 'object' ? raw.responseHeaders : undefined,
        requestParams: raw.requestParams && typeof raw.requestParams === 'object' ? raw.requestParams : {},
        messages,
        tools: Array.isArray(raw.tools) ? raw.tools : [],
        totalInputChars,
        customIncludeBody: typeof raw.customIncludeBody === 'string' ? raw.customIncludeBody : '',
        customExcludeBody: typeof raw.customExcludeBody === 'string' ? raw.customExcludeBody : '',
        serverTransformHints: Array.isArray(raw.serverTransformHints) ? raw.serverTransformHints : [],
        rawRequestBody: raw.rawRequestBody !== undefined ? raw.rawRequestBody : null,
        rawReply,
        cleanReply: typeof raw.cleanReply === 'string' ? raw.cleanReply : rawReply,
        reasoning,
        toolCalls: Array.isArray(raw.toolCalls) ? raw.toolCalls : [],
        usage: raw.usage && typeof raw.usage === 'object' ? raw.usage : null,
        finishReason: String(raw.finishReason || ''),
        errorMessage: String(raw.errorMessage || ''),
        rawResponsePreview: typeof raw.rawResponsePreview === 'string' ? raw.rawResponsePreview : '',
        responseContentType: String(raw.responseContentType || ''),
        sseChunkCount: Number.isFinite(Number(raw.sseChunkCount)) ? Number(raw.sseChunkCount) : 0,
        callerStack: Array.isArray(raw.callerStack) ? raw.callerStack : [],
        contextSnapshot: raw.contextSnapshot && typeof raw.contextSnapshot === 'object' ? raw.contextSnapshot : null,
    };
}

/**
 * 解析并归一化导入的脱敏流量文件（支持扩展 JSON、反代 JSON、反代 JSONL、裸数组及单条记录）。
 * @param {string | object} input
 * @param {{ filename?: string, customRules?: Array<any> }} [options]
 */
export function parseImportedTrafficJson(input, options = {}) {
    let parsed = null;
    let format = 'json';
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (!trimmed) throw new Error('文件内容为空');
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            // 兼容反代落盘的 .jsonl（每行一个 JSON 对象）
            const lines = trimmed.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
            const items = [];
            for (const line of lines) {
                try {
                    const obj = JSON.parse(line);
                    if (obj && typeof obj === 'object') items.push(obj);
                } catch {
                    // 忽略损坏单行
                }
            }
            if (items.length === 0) {
                throw new Error('无法解析为有效的 JSON 或 JSONL 流量文件');
            }
            parsed = { records: items.reverse(), exporter: 'ST-Traffic-Inspector JSONL Log' };
            format = 'jsonl';
        }
    } else if (input && typeof input === 'object') {
        parsed = input;
    } else {
        throw new Error('不支持的导入数据类型');
    }

    let rawList = [];
    let meta = {
        filename: String(options.filename || 'imported-traffic.json'),
        exporter: '',
        exportedAt: '',
        wireLevel: '',
        format,
        count: 0,
    };

    if (Array.isArray(parsed)) {
        rawList = parsed;
    } else if (Array.isArray(parsed.records)) {
        rawList = parsed.records;
        meta.exporter = String(parsed.exporter || '');
        meta.exportedAt = String(parsed.exportedAt || '');
        meta.wireLevel = String(parsed.wireLevel || '');
    } else if (parsed.messages || parsed.rawReply !== undefined || parsed.url || parsed.model) {
        rawList = [parsed];
    } else {
        throw new Error('未在文件中找到 records 请求记录数组');
    }

    const normalized = [];
    const usedIds = new Set();
    for (let i = 0; i < rawList.length; i++) {
        const rec = normalizeImportedRecord(rawList[i], rawList.length - i);
        if (!rec) continue;
        while (usedIds.has(rec.id)) rec.id += 1;
        usedIds.add(rec.id);
        if (Array.isArray(options.customRules) && options.customRules.length > 0) {
            applyCustomRulesToRecord(rec, options.customRules);
        }
        normalized.push(rec);
    }

    if (normalized.length === 0) {
        throw new Error('文件中的记录为空或格式不受支持');
    }

    // 默认保持最新在前的顺序（按 id 降序，若原顺序未显式降序且时间戳明显递增则翻转）
    if (normalized.length >= 2 && normalized[0].id < normalized[normalized.length - 1].id && normalized[0].startedAt <= normalized[normalized.length - 1].startedAt) {
        normalized.reverse();
    }

    meta.count = normalized.length;
    return { records: normalized, meta };
}

/**
 * 构建脱敏 Markdown 报告（供离线查看器与共享导出使用）。
 * @param {Array<any>} subset
 * @param {{ title?: string }} [options]
 */
export function buildSharedExportMarkdown(subset, options = {}) {
    const title = options.title || '# SillyTavern 请求透视镜脱敏报告';
    const lines = [
        title,
        `- 导出时间：${new Date().toLocaleString()}`,
        `- 记录总数：${subset.length} 条（已自动脱敏 API Key / Token / 密码，目标域名保持透明可见）`,
        '',
    ];
    for (const r of subset) {
        const u = r.usage
            ? (r.usage.completionTokens !== undefined
                ? `输入 ${r.usage.promptTokens ?? '?'} / 输出 ${r.usage.completionTokens}`
                : `输入 ${r.usage.promptTokens ?? r.usage.totalTokens ?? '?'} Token`)
            : `输入约 ${r.totalInputChars || 0} 字符 / 输出 ${(r.rawReply || '').length} 字符`;
        const timingExtra = formatTimingBadge(r);
        const statusText = r.status === 'dry-run'
            ? '干跑预览 (0 Token)'
            : r.status === 'error'
                ? describeErrorStatus(r).headerSuffix
                : (r.httpStatus ?? '-');
        lines.push(`## #${r.id} [${r.categoryLabel || '其他'} · ${r.sourceLabel} · ${r.taskLabel}] ${r.model || '(未指定模型)'}`);
        lines.push(`- 时间：${new Date(r.startedAt).toLocaleTimeString()} | 耗时：${(r.durationMs / 1000).toFixed(2)}s${timingExtra ? ` (${timingExtra})` : ''} | 状态：${r.status} (${statusText})`);
        lines.push(`- 通道：${r.transport} | 流式：${r.stream ? '是' : '否'} | 地址：\`${r.url}\``);
        lines.push(`- 规模：${u}`);
        if (r.errorMessage) lines.push('', '### 报错信息', '```text', r.errorMessage, '```');
        if (r.reasoning) lines.push('', '### 思考过程 (Reasoning / Think)', '```text', r.reasoning, '```');
        if (r.rawReply) lines.push('', '### 原始未美化回复', '```text', r.rawReply, '```');
        if (r.toolCalls?.length) lines.push('', '### 工具调用 (Tool Calls)', '```json', JSON.stringify(r.toolCalls, null, 2), '```');
        lines.push('', `### 完整输入消息 (${(r.messages || []).length} 条)`);
        for (const m of r.messages || []) {
            lines.push(`#### [${m.index}] ${m.role}${m.name ? ` (${m.name})` : ''} — ${m.chars} 字符`);
            lines.push('```text', m.content, '```');
            if (m.toolCalls?.length) lines.push('```json', JSON.stringify(m.toolCalls, null, 2), '```');
        }
        lines.push('', '---', '');
    }
    return lines.join('\n');
}

/**
 * 渲染详情页顶部「自动体检预警条」。
 * @param {Array<{ id: string, level: string, title: string, detail: string }>} hints
 * @param {string} [clsPrefix]
 */
export function renderDiagnosticHintsHtml(hints, clsPrefix = 'stti-') {
    if (!Array.isArray(hints) || hints.length === 0) return '';
    const p = clsPrefix;
    const iconMap = { danger: '🚨', warn: '⚠️', info: '💡' };
    return `
        <div class="${p}diag-banner">
            ${hints.map(h => {
                const icon = h.id === 'dry_run_preview' ? '🧪' : (iconMap[h.level] || '💡');
                return `
                <div class="${p}diag-hint ${p}diag-hint-${escapeHtml(h.level || 'info')}" data-hint-id="${escapeHtml(h.id)}">
                    <div class="${p}diag-hint-title"><span>${icon}</span><strong>${escapeHtml(h.title)}</strong></div>
                    <div class="${p}diag-hint-detail">${escapeHtml(h.detail)}</div>
                </div>
            `;
            }).join('')}
        </div>
    `;
}

/**
 * 渲染缓存断点归因提示卡（点名世界书 / 改写脚本 / 滑窗裁切 / 动态时间宏）。
 * @param {ReturnType<typeof analyzeCacheBreakAttribution> | null} attribution
 * @param {string} [clsPrefix]
 */
export function renderCacheAttributionHtml(attribution, clsPrefix = 'stti-') {
    if (!attribution?.hasAttribution || !Array.isArray(attribution.causes) || attribution.causes.length === 0) {
        return '';
    }
    const p = clsPrefix;
    const confLabel = { high: '高置信度', medium: '中置信度', low: '参考' };
    return `
        <div class="${p}attr-box">
            <div class="${p}attr-head">🎯 疑似缓存破坏源归因（自动定位）</div>
            <div class="${p}attr-list">
                ${attribution.causes.map(c => `
                    <div class="${p}attr-item ${p}attr-conf-${escapeHtml(c.confidence)}">
                        <div class="${p}attr-item-top">
                            <span class="${p}attr-conf-tag">${escapeHtml(confLabel[c.confidence] || '参考')}</span>
                            <strong>${escapeHtml(c.title)}</strong>
                        </div>
                        <div class="${p}attr-item-desc">${escapeHtml(c.detail)}</div>
                    </div>
                `).join('')}
            </div>
        </div>
    `;
}

/**
 * 渲染可读工具调用区块（三端统一支持 soliumbra_reply 等多行 JSON 字段展开阅读 + 原始 JSON 折叠）。
 */
export function renderToolCallsCardHtml(toolCalls, clsPrefix = 'stti-', opts = {}) {
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) return '';
    const p = clsPrefix;
    const copyJsonAttr = opts.copyJsonAttr || 'data-copy-tool-call';
    const copyReadableAttr = opts.copyReadableAttr || 'data-copy-tool-readable';
    const toolsHtml = toolCalls.map((tc, i) => {
        const rawArgs = tc?.function?.arguments ?? tc?.arguments ?? tc;
        const readableFields = extractReadableToolFields(rawArgs);
        const readableBlock = readableFields
            ? `<div class="${p}tool-readable">${readableFields.map(f => `
                <div class="${p}tool-field">
                    <div class="${p}sub-label">${escapeHtml(f.key)} (${formatChars(f.value.length)})</div>
                    <pre class="${p}pre">${escapeHtml(f.value)}</pre>
                </div>
            `).join('')}</div>
            <details class="${p}tool-raw-details">
                <summary class="${p}sub-label">查看原始 JSON 参数</summary>
                <pre class="${p}pre">${escapeHtml(prettyMaybeJson(rawArgs))}</pre>
            </details>`
            : `<pre class="${p}pre">${escapeHtml(prettyMaybeJson(rawArgs))}</pre>`;
        return `
            <div class="${p}tool-item">
                <div class="${p}tool-head">
                    <span>#${i + 1} <strong>${escapeHtml(tc?.function?.name || tc?.name || 'unknown_tool')}</strong> ${tc?.id ? `<code>${escapeHtml(tc.id)}</code>` : ''}</span>
                    <div class="${p}card-actions">
                        ${readableFields ? `<button type="button" class="${p}btn-mini" ${copyReadableAttr}="${i}">复制可读文本</button>` : ''}
                        <button type="button" class="${p}btn-mini" ${copyJsonAttr}="${i}">复制 JSON</button>
                    </div>
                </div>
                ${readableBlock}
            </div>
        `;
    }).join('');
    return `
        <div class="${p}card ${p}card-tools">
            <div class="${p}card-head">
                <strong>工具调用 (Tool Calls · ${toolCalls.length} 个 · ${formatChars(getToolCallsCharCount(toolCalls))})</strong>
            </div>
            ${toolsHtml}
        </div>
    `;
}

/**
 * 渲染统计汇总条（三端共用）。
 */
export function renderStatsBarContentHtml(summary, filterSourceLabel, clsPrefix = 'stti-') {
    const p = clsPrefix;
    if (!summary || summary.totalCalls === 0) {
        return `<div class="${p}stats-empty">当前暂无捕获记录，发送消息或导入脱敏 JSON 后将按来源实时汇总调用次数与字数开销。</div>`;
    }
    const tokenPart = summary.usageCount > 0
        ? `<span>Token <strong>↑${summary.totalPromptTokens.toLocaleString()} / ↓${summary.totalCompletionTokens.toLocaleString()}</strong>${summary.avgCacheHitPct !== null ? ` · <em class="${p}cache-ok">缓存命中 ${summary.avgCacheHitPct}%</em>` : ''}</span>`
        : '';
    const srcPills = summary.bySource.slice(0, 8).map(s => `
        <button type="button" class="${p}stat-pill ${filterSourceLabel === s.sourceLabel ? 'active' : ''}" data-source-filter="${escapeHtml(s.sourceLabel)}" title="点击仅看 ${escapeHtml(s.sourceLabel)} 的请求">
            <strong>${escapeHtml(s.sourceLabel)}</strong>
            <span>${s.count}次</span>
            <span>入${formatCharsShort(s.inputChars)}</span>
            ${s.errorCount > 0 ? `<span class="${p}stat-err">${s.errorCount}错</span>` : ''}
        </button>
    `).join('');
    return `
        <div class="${p}stats-overview">
            <span>共 <strong>${summary.totalCalls}</strong> 次调用（成功 ${summary.successCount}${summary.errorCount ? ` · <em class="${p}stat-err">失败 ${summary.errorCount}</em>` : ''}${summary.abortedCount ? ` · 中止 ${summary.abortedCount}` : ''}）</span>
            <span>累计 <strong>入 ${formatCharsShort(summary.totalInputChars)} / 出 ${formatCharsShort(summary.totalOutputChars)}</strong></span>
            ${tokenPart}
            <span>总耗时 <strong>${formatDurationShort(summary.totalDurationMs)}</strong></span>
        </div>
        <div class="${p}stats-pills">${srcPills}</div>
    `;
}

/**
 * 渲染完整的缓存对比标签页（含对比基准下拉、前缀一致度、断点归因、工具变动与行级红绿 Diff，三端完全一致）。
 */
export function renderDiffTabSharedHtml(params) {
    const {
        record: r,
        allRecords,
        baseRec,
        diffOnlyChanged,
        expandedDiffKeys,
        clsPrefix = 'stti-',
        selectId = 'stti-diff-base',
    } = params;
    const p = clsPrefix;
    const candidates = (allRecords || []).filter(x => x && x.id !== r.id && Array.isArray(x.messages) && x.messages.length > 0);
    if (candidates.length === 0) {
        return `
            <div class="${p}notice">
                <div class="${p}notice-title">尚无可供对比的另一条请求</div>
                <div>至少捕获或导入 2 条带消息输入的请求后，这里会自动对比前后两次发送的完整上下文，一键标出破坏 Prompt Cache 前缀的具体位置与疑似破坏源。</div>
            </div>
        `;
    }
    const chosenBase = baseRec || candidates[0];
    const cmp = compareRequestInputs(chosenBase, r);
    if (!cmp) return `<div class="${p}list-empty">无法生成对比结果</div>`;
    const attribution = analyzeCacheBreakAttribution(chosenBase, r, cmp);

    const optHtml = candidates.map(c => {
        const sel = c.id === chosenBase.id ? 'selected' : '';
        const label = `#${c.id} [${c.sourceLabel || '请求'}] ${c.model || '(无模型)'} · ${formatTime(c.startedAt)} (${c.messages.length}条 / ${formatCharsShort(c.totalInputChars || 0)})`;
        return `<option value="${c.id}" ${sel}>${escapeHtml(label)}</option>`;
    }).join('');

    const deltaSign = cmp.totalCharDelta >= 0 ? '+' : '';
    const tokDeltaHtml = cmp.promptTokenDelta !== null
        ? `<span class="${p}meta-pill">Prompt Token ${cmp.promptTokenDelta >= 0 ? '+' : ''}${cmp.promptTokenDelta.toLocaleString()}</span>`
        : '';

    const firstBreakSnippetHtml = cmp.firstDiff && cmp.firstDiff.kind !== 'added' ? `
        <div class="${p}diff-break-box">
            <div class="${p}diff-break-line ${p}diff-del"><span>基准 #${chosenBase.id}</span><code>${escapeHtml(cmp.firstDiff.baseSnippet)}</code></div>
            <div class="${p}diff-break-line ${p}diff-add"><span>当前 #${r.id}</span><code>${escapeHtml(cmp.firstDiff.currSnippet)}</code></div>
        </div>
    ` : '';

    const toolsCardHtml = cmp.toolsChanged ? `
        <div class="${p}card ${p}card-error">
            <div class="${p}card-head">
                <strong>🔥 工具定义变动 (tools)</strong>
                <span>${cmp.toolsChanged.prevCount} → ${cmp.toolsChanged.currCount} 个 (${cmp.toolsChanged.charDelta >= 0 ? '+' : ''}${formatCharsShort(cmp.toolsChanged.charDelta)})</span>
            </div>
            <div class="${p}kv"><div>工具定义位于上下文前缀顶端，变动会令整段 Prompt Cache 从头重建。可切到「完整输入」查看 tools 详情。</div></div>
        </div>
    ` : '';

    const shownRows = diffOnlyChanged ? cmp.rows.filter(row => row.status !== 'same') : cmp.rows;
    const rowsHtml = shownRows.length === 0
        ? `<div class="${p}list-empty">当前筛选下无变动消息（两次请求消息内容完全一致）。</div>`
        : shownRows.map(row => {
            const diffKey = `${chosenBase.id}->${r.id}:${row.index}`;
            const autoOpen = Boolean(row.isFirstBreak && row.status === 'modified');
            const isOpenDiff = autoOpen ? !expandedDiffKeys.has(`closed:${diffKey}`) : expandedDiffKeys.has(diffKey);

            const badgeHtml = row.status === 'same'
                ? (row.inPrefix ? `<span class="${p}diff-tag ${p}diff-tag-ok">✓ 缓存前缀</span>` : `<span class="${p}diff-tag">一致</span>`)
                : row.status === 'modified'
                    ? `<span class="${p}diff-tag ${row.isFirstBreak ? `${p}diff-tag-break` : `${p}diff-tag-warn`}">${row.isFirstBreak ? '🔥 首次缓存断点' : '已改动'}</span>`
                    : row.status === 'added'
                        ? `<span class="${p}diff-tag ${p}diff-tag-add">+ 新增消息</span>`
                        : `<span class="${p}diff-tag ${p}diff-tag-del">- 已移除</span>`;

            const charDiffStr = row.status === 'same'
                ? formatCharsShort(row.currChars)
                : `${formatCharsShort(row.baseChars)} → ${formatCharsShort(row.currChars)} (${row.charDelta >= 0 ? '+' : ''}${formatCharsShort(row.charDelta)})`;

            let bodyHtml = '';
            if (isOpenDiff) {
                if (row.status === 'modified') {
                    const ld = computeLineDiff(row.baseMsg?.content || '', row.currMsg?.content || '');
                    bodyHtml = `
                        <div class="${p}line-diff">
                            ${ld.hunks.map(h => {
                                if (h.type === 'skip') return `<div class="${p}dl ${p}dl-skip">${escapeHtml(h.text)}</div>`;
                                const prefix = h.type === 'add' ? '+' : h.type === 'del' ? '-' : ' ';
                                return `<div class="${p}dl ${p}dl-${h.type}"><span class="${p}dl-sign">${prefix}</span><span class="${p}dl-txt">${escapeHtml(h.text)}</span></div>`;
                            }).join('')}
                        </div>
                    `;
                } else if (row.status === 'added') {
                    const t = row.currMsg?.content || '';
                    bodyHtml = `<pre class="${p}pre ${p}diff-add-pre">${escapeHtml(t.length > 2400 ? `${t.slice(0, 2400)}\n…（剩余 ${t.length - 2400} 字请切到「完整输入」查看）` : t)}</pre>`;
                } else if (row.status === 'removed') {
                    const t = row.baseMsg?.content || '';
                    bodyHtml = `<pre class="${p}pre ${p}diff-del-pre">${escapeHtml(t.length > 2400 ? `${t.slice(0, 2400)}\n…（已省略剩余 ${t.length - 2400} 字）` : t)}</pre>`;
                } else {
                    const t = row.currMsg?.content || '';
                    bodyHtml = `<pre class="${p}pre">${escapeHtml(t.slice(0, 400))}${t.length > 400 ? '…' : ''}</pre>`;
                }
            }

            return `
                <div class="${p}msg-card ${p}diff-card ${p}diff-card-${row.status}${row.isFirstBreak ? ` ${p}diff-card-break` : ''}">
                    <div class="${p}msg-head">
                        <div class="${p}msg-title">
                            ${badgeHtml}
                            <span class="${p}role ${p}role-${escapeHtml(row.role || 'user')}">${escapeHtml(row.role || 'unknown')}</span>
                            ${row.roleChanged ? `<span class="${p}diff-tag ${p}diff-tag-del">原 ${escapeHtml(row.baseRole)}</span>` : ''}
                            <span class="${p}msg-idx">#${row.index}${row.name ? ` · ${escapeHtml(row.name)}` : ''}</span>
                            <span class="${p}msg-size">${escapeHtml(charDiffStr)}</span>
                        </div>
                        <div class="${p}card-actions">
                            <button type="button" class="${p}btn-mini" data-toggle-diff="${escapeHtml(diffKey)}" data-auto-open="${autoOpen ? '1' : '0'}">${isOpenDiff ? '收起对比' : '展开行级差异'}</button>
                        </div>
                    </div>
                    ${bodyHtml}
                </div>
            `;
        }).join('');

    return `
        <div class="${p}diff-toolbar">
            <label class="${p}diff-picker">
                <span>对比基准：</span>
                <select class="${p}select" id="${escapeHtml(selectId)}">${optHtml}</select>
            </label>
            <div class="${p}card-actions">
                <button type="button" class="${p}btn-mini ${diffOnlyChanged ? `${p}btn-active` : ''}" data-action="toggle-diff-only">${diffOnlyChanged ? `仅看变动 (${cmp.modifiedCount + cmp.addedCount + cmp.removedCount})` : `显示全部 (${cmp.rows.length})`}</button>
            </div>
        </div>
        <div class="${p}diff-verdict ${p}diff-verdict-${cmp.verdict.level}">
            <div class="${p}diff-verdict-top">
                <strong>${escapeHtml(cmp.verdict.title)}</strong>
                <div class="${p}card-actions">
                    <span class="${p}meta-pill">有效前缀一致度 ${cmp.effectiveCacheRatio}%</span>
                    <span class="${p}meta-pill">输入变化 ${deltaSign}${formatCharsShort(cmp.totalCharDelta)}</span>
                    ${tokDeltaHtml}
                </div>
            </div>
            <div class="${p}diff-verdict-desc">${escapeHtml(cmp.verdict.detail)}</div>
            <div class="${p}diff-meter"><div class="${p}diff-meter-fill ${p}diff-meter-${cmp.verdict.level}" style="width:${Math.max(2, Math.min(100, cmp.effectiveCacheRatio))}%"></div></div>
            ${firstBreakSnippetHtml}
        </div>
        ${renderCacheAttributionHtml(attribution, p)}
        ${toolsCardHtml}
        <div class="${p}msg-list" style="display:flex;flex-direction:column;gap:8px;">${rowsHtml}</div>
    `;
}

/**
 * 渲染自定义归类规则折叠面板 HTML（三端共用）。
 */
export function renderCustomRulesBarHtml(rules, clsPrefix = 'stti-') {
    const p = clsPrefix;
    const matchLabels = { ext: '插件名/调用栈', url: 'URL/域名', keyword: '关键词/模型' };
    const catOptions = Object.values(VALID_CATEGORY_MAP)
        .map(c => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.label)}</option>`)
        .join('');
    const listHtml = !Array.isArray(rules) || rules.length === 0
        ? `<div class="${p}rules-empty">尚未添加自定义规则。若遇到未专项适配的小众/闭源插件或特殊中转端点，可在此按插件名、域名或提示词关键词一键归入对应大类（支持普通文本或 <code>/正则/i</code>）。</div>`
        : rules.map(rule => {
            const cat = VALID_CATEGORY_MAP[rule.categoryId] || VALID_CATEGORY_MAP.probe;
            return `
                <div class="${p}rule-row ${rule.enabled ? '' : `${p}rule-disabled`}" data-rule-id="${escapeHtml(rule.id)}">
                    <label class="${p}rule-toggle">
                        <input type="checkbox" data-rule-toggle="${escapeHtml(rule.id)}" ${rule.enabled ? 'checked' : ''} />
                        <span class="${p}rule-type">${escapeHtml(matchLabels[rule.matchType] || '关键词')}</span>
                    </label>
                    <code class="${p}rule-pattern">${escapeHtml(rule.pattern)}</code>
                    <span class="${p}rule-arrow">→</span>
                    <span class="${p}badge ${escapeHtml(cat.badgeClass)}">${escapeHtml(cat.label)}</span>
                    ${rule.sourceLabel ? `<span class="${p}meta-pill">来源: ${escapeHtml(rule.sourceLabel)}</span>` : ''}
                    ${rule.taskLabel ? `<span class="${p}meta-pill">任务: ${escapeHtml(rule.taskLabel)}</span>` : ''}
                    <button type="button" class="${p}btn-mini ${p}btn-danger" data-rule-delete="${escapeHtml(rule.id)}" title="删除此规则">删除</button>
                </div>
            `;
        }).join('');

    return `
        <div class="${p}rules-header">
            <strong>🏷️ 自定义归类规则（实时生效，已存本地 · 共 ${Array.isArray(rules) ? rules.length : 0} 条）</strong>
            <button type="button" class="${p}btn-mini" data-action="close-rules">收起</button>
        </div>
        <div class="${p}rules-form">
            <select class="${p}select" data-rule-field="matchType" title="匹配维度">
                <option value="ext">插件目录/来源</option>
                <option value="url">URL/域名</option>
                <option value="keyword">关键词/模型</option>
            </select>
            <input type="text" class="${p}search ${p}search-sm" data-rule-field="pattern" placeholder="匹配词或 /正则/i（如 my-plugin 或 api.foo.com）" />
            <select class="${p}select" data-rule-field="categoryId" title="归入业务大类">
                ${catOptions}
            </select>
            <input type="text" class="${p}search ${p}search-sm" data-rule-field="sourceLabel" placeholder="显示来源名（可选）" />
            <input type="text" class="${p}search ${p}search-sm" data-rule-field="taskLabel" placeholder="任务标签（可选）" />
            <button type="button" class="${p}btn-mini ${p}btn-active" data-action="add-custom-rule">+ 添加规则</button>
        </div>
        <div class="${p}rules-list">${listHtml}</div>
    `;
}
