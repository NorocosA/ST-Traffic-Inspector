/**
 * ST-Traffic-Inspector v1.4.0 共享分析引擎（零外部依赖，扩展端、独立代理端与离线查看器共用）
 *
 * 包含核心能力：
 * 1. Prompt Cache 前缀 Diff 与缓存失效定位（compareRequestInputs / computeLineDiff）
 * 2. 缓存断点归因点名（analyzeCacheBreakAttribution：世界书变动 / 改写脚本 / 滑窗裁切 / 动态时间与状态宏）
 * 3. 纯本地规则自动体检预警条（diagnoseRecord）
 * 4. 流式性能指标：TTFT 首字延迟、首正文延迟、思考耗时、吐字速度、缓存命中率（computeTimingMetrics）
 * 5. 会话调用开销汇总（summarizeSessionRecords）
 * 6. 防剧透脱敏求助卡片生成（buildDiagnosticCardMarkdown）
 */

const INLINE_THINK_CLOSED_RE = /<(?:think|thinking|thought|think_nya|think_fox~?|lk_cot|fix_think)\b[^>]*>[\s\S]*?<\/(?:think|thinking|thought|think_nya|think_fox~?|lk_cot|fix_think)\s*>/gi;
const INLINE_THINK_OPEN_RE = /^<(?:think|thinking|thought|think_nya|think_fox~?|lk_cot|fix_think)\b[^>]*>/i;

/**
 * 轻量 FNV-1a 32-bit 字符串哈希，用于无正文复制的上下文拼装指纹比对。
 * @param {string} str
 * @returns {string}
 */
export function hashStringFnv1a(str) {
    const s = String(str ?? '');
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * 判断流式增量快照是否已输出非思考可见正文或工具调用（用于区分首字 TTFT 与首正文延迟）。
 * @param {{ rawText?: string, toolCalls?: any[] }} snap
 * @returns {boolean}
 */
export function hasVisibleMainOutput(snap) {
    if (!snap || typeof snap !== 'object') return false;
    if (Array.isArray(snap.toolCalls) && snap.toolCalls.length > 0) return true;
    const raw = typeof snap.rawText === 'string' ? snap.rawText : '';
    if (!raw.trim()) return false;
    const withoutClosed = raw.replace(INLINE_THINK_CLOSED_RE, '').trim();
    if (!withoutClosed) return false;
    if (INLINE_THINK_OPEN_RE.test(withoutClosed)) return false;
    return true;
}

export function getToolCallsCharCount(toolCalls) {
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) return 0;
    let total = 0;
    for (const tc of toolCalls) {
        const args = tc?.function?.arguments ?? tc?.arguments;
        if (typeof args === 'string') total += args.length;
        else if (args && typeof args === 'object') total += JSON.stringify(args).length;
    }
    return total;
}

export function getRecordOutputChars(rec) {
    if (!rec || typeof rec !== 'object') return 0;
    const rawLen = typeof rec.rawReply === 'string' ? rec.rawReply.length : 0;
    const cleanLen = typeof rec.cleanReply === 'string' ? rec.cleanReply.length : rawLen;
    const reasonLen = typeof rec.reasoning === 'string' ? rec.reasoning.length : 0;
    const textLen = Math.max(rawLen, cleanLen + reasonLen);
    return textLen + getToolCallsCharCount(rec.toolCalls);
}

export function formatCharsShort(n) {
    if (!Number.isFinite(n)) return '0字';
    const sign = n < 0 ? '-' : '';
    const abs = Math.abs(n);
    if (abs >= 10000) return `${sign}${(abs / 10000).toFixed(2)}万字`;
    return `${sign}${Math.round(abs).toLocaleString()}字`;
}

export function formatDurationShort(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '-';
    if (ms === 0) return '0.0s';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)}s`;
}

/**
 * 计算单条请求的流式时间轴、吐字速度与缓存命中率指标。
 * @param {any} rec
 */
export function computeTimingMetrics(rec) {
    const durationMs = Number.isFinite(rec?.durationMs) && rec.durationMs >= 0 ? rec.durationMs : 0;
    const firstByteMs = Number.isFinite(rec?.firstByteMs) && rec.firstByteMs >= 0 ? rec.firstByteMs : null;
    const ttftMs = Number.isFinite(rec?.ttftMs) && rec.ttftMs >= 0 ? rec.ttftMs : null;
    const firstContentMs = Number.isFinite(rec?.firstContentMs) && rec.firstContentMs >= 0 ? rec.firstContentMs : null;
    const thinkingMs = (ttftMs !== null && firstContentMs !== null && firstContentMs > ttftMs + 150)
        ? (firstContentMs - ttftMs)
        : null;

    const outChars = getRecordOutputChars(rec);
    const genMs = ttftMs !== null && durationMs > ttftMs ? (durationMs - ttftMs) : durationMs;
    const charsPerSec = (rec?.stream && genMs >= 250 && outChars >= 8)
        ? Math.round(outChars / (genMs / 1000))
        : null;
    const completionTokens = Number(rec?.usage?.completionTokens);
    const tokensPerSec = (rec?.stream && genMs >= 250 && Number.isFinite(completionTokens) && completionTokens > 0)
        ? Number((completionTokens / (genMs / 1000)).toFixed(1))
        : null;

    const promptTokens = Number(rec?.usage?.promptTokens);
    const cachedTokens = Number(rec?.usage?.cachedTokens);
    const cacheCreationTokens = Number(rec?.usage?.cacheCreationTokens);
    const cacheHitPct = (Number.isFinite(promptTokens) && promptTokens > 0 && Number.isFinite(cachedTokens) && cachedTokens > 0)
        ? Math.min(100, Math.round((cachedTokens / promptTokens) * 100))
        : null;

    return {
        durationMs,
        firstByteMs,
        ttftMs,
        firstContentMs,
        thinkingMs,
        genMs,
        outChars,
        charsPerSec,
        tokensPerSec,
        cacheHitPct,
        cachedTokens: Number.isFinite(cachedTokens) && cachedTokens > 0 ? cachedTokens : null,
        cacheCreationTokens: Number.isFinite(cacheCreationTokens) && cacheCreationTokens > 0 ? cacheCreationTokens : null,
    };
}

/**
 * 将失败记录的 HTTP 状态与报错语义归一化为清晰角标，避免 HTTP 200 开流后断流或响应体/流内报错被误显示成「失败 200」。
 * @param {any} rec
 * @returns {{ badgeText: string, headerSuffix: string, diagNote: string, upstreamCode: number | null, isStreamBreak: boolean }}
 */
export function describeErrorStatus(rec) {
    const httpStatus = Number(rec?.httpStatus);
    const hasHttpStatus = Number.isFinite(httpStatus) && httpStatus > 0;
    const errMsg = String(rec?.errorMessage || '');
    const isStreamBreak = /(?:premature close|流式连接中断|流式传输中断|响应读取中断|network error|err_incomplete_chunked_encoding|econnreset|socket hang up|\bterminated\b)/i.test(errMsg);

    // 仅从报错文本中提取明确的 4xx/5xx 上游错误码（如 [503 UNAVAILABLE]、[429]、HTTP 502、code: 500）
    let upstreamCode = null;
    const codeMatch = errMsg.match(/(?:\[\s*([45]\d{2})(?:\s+[A-Z_]+)?\s*\]|(?:HTTP|Upstream|status|code|错误码)[\s:=：]{1,3}([45]\d{2})\b)/i);
    if (codeMatch) {
        const parsed = Number(codeMatch[1] || codeMatch[2]);
        if (Number.isFinite(parsed) && parsed >= 400 && parsed <= 599) {
            upstreamCode = parsed;
        }
    }

    if (hasHttpStatus && httpStatus >= 400) {
        return {
            badgeText: `失败 ${httpStatus}`,
            headerSuffix: `HTTP ${httpStatus}`,
            diagNote: '',
            upstreamCode: httpStatus,
            isStreamBreak,
        };
    }

    if (hasHttpStatus && httpStatus >= 200 && httpStatus < 300) {
        if (isStreamBreak) {
            return {
                badgeText: '断流',
                headerSuffix: `HTTP ${httpStatus} 开流后中断`,
                diagNote: `（已收到 HTTP ${httpStatus} 响应头开流，但传输中途连接被上游提前断开）`,
                upstreamCode: null,
                isStreamBreak: true,
            };
        }
        if (upstreamCode !== null) {
            return {
                badgeText: `失败 ${upstreamCode}`,
                headerSuffix: `上游 ${upstreamCode} · 外层 HTTP ${httpStatus}`,
                diagNote: `（外层 HTTP ${httpStatus} 建连，但响应体/SSE 流内返回了上游错误码 ${upstreamCode}）`,
                upstreamCode,
                isStreamBreak: false,
            };
        }
        return {
            badgeText: rec?.stream ? '流内报错' : '响应报错',
            headerSuffix: `HTTP ${httpStatus} · 响应体内报错`,
            diagNote: `（外层 HTTP ${httpStatus}，但后端或上游在响应体/SSE 流内返回了报错信息）`,
            upstreamCode: null,
            isStreamBreak: false,
        };
    }

    if (!hasHttpStatus) {
        return {
            badgeText: '连接失败',
            headerSuffix: '未收到 HTTP 响应',
            diagNote: '',
            upstreamCode: null,
            isStreamBreak,
        };
    }

    return {
        badgeText: `失败 ${httpStatus}`,
        headerSuffix: `HTTP ${httpStatus}`,
        diagNote: '',
        upstreamCode: null,
        isStreamBreak,
    };
}

/**
 * 生成适合详情栏与列表展示的精简耗时摘要。
 * @param {any} rec
 * @returns {string}
 */
export function formatTimingBadge(rec) {
    const m = computeTimingMetrics(rec);
    const parts = [];
    if (m.ttftMs !== null) parts.push(`首字 ${formatDurationShort(m.ttftMs)}`);
    if (m.thinkingMs !== null && m.firstContentMs !== null) {
        parts.push(`首正文 ${formatDurationShort(m.firstContentMs)}`);
    }
    if (m.tokensPerSec !== null) parts.push(`${m.tokensPerSec} tok/s`);
    else if (m.charsPerSec !== null) parts.push(`${m.charsPerSec} 字/s`);
    return parts.join(' · ');
}

/**
 * 为当前记录挑选最合理的默认对比基准（优先同大类同来源的上一条带 messages 的记录）。
 * @param {Array<any>} records 最新在前
 * @param {any} currRec
 * @returns {any | null}
 */
export function findDefaultCompareTarget(records, currRec) {
    if (!Array.isArray(records) || !currRec) return null;
    const currIdx = records.findIndex(r => r && r.id === currRec.id);
    const older = records.filter((r, idx) => {
        if (!r || r.id === currRec.id) return false;
        if (Number.isFinite(currRec.id) && Number.isFinite(r.id)) return r.id < currRec.id;
        return currIdx >= 0 ? idx > currIdx : false;
    });
    const withMsgs = older.filter(r => Array.isArray(r.messages) && r.messages.length > 0);
    if (withMsgs.length === 0) return older[0] || null;

    const cat = currRec.categoryId || '';
    const src = currRec.sourceLabel || '';
    const task = currRec.taskLabel || '';
    const model = String(currRec.model || '').trim();
    return (
        (model && withMsgs.find(r => (r.categoryId || '') === cat && (r.sourceLabel || '') === src && (r.taskLabel || '') === task && String(r.model || '').trim() === model)) ||
        (model && withMsgs.find(r => (r.categoryId || '') === cat && (r.sourceLabel || '') === src && String(r.model || '').trim() === model)) ||
        withMsgs.find(r => (r.categoryId || '') === cat && (r.sourceLabel || '') === src && (r.taskLabel || '') === task) ||
        withMsgs.find(r => (r.categoryId || '') === cat && (r.sourceLabel || '') === src) ||
        withMsgs.find(r => (r.categoryId || '') === cat) ||
        withMsgs[0]
    );
}

function stableJson(v) {
    if (v === undefined || v === null) return '';
    try { return JSON.stringify(v); } catch { return String(v); }
}

function messagesEqual(a, b) {
    if (!a || !b) return false;
    if ((a.role || '') !== (b.role || '')) return false;
    if ((a.name || '') !== (b.name || '')) return false;
    if ((a.content || '') !== (b.content || '')) return false;
    return stableJson(a.toolCalls || null) === stableJson(b.toolCalls || null);
}

function firstCharDiffOffset(a, b) {
    const sa = String(a || '');
    const sb = String(b || '');
    const len = Math.min(sa.length, sb.length);
    for (let i = 0; i < len; i++) {
        if (sa.charCodeAt(i) !== sb.charCodeAt(i)) return i;
    }
    return sa.length === sb.length ? -1 : len;
}

function snippetAround(str, offset, radius = 36) {
    const s = String(str || '');
    if (!s) return '(空)';
    const start = Math.max(0, offset - Math.floor(radius * 0.5));
    const end = Math.min(s.length, offset + radius);
    const body = s.slice(start, end).replace(/\r?\n/g, '↵');
    return `${start > 0 ? '…' : ''}${body}${end < s.length ? '…' : ''}`;
}

/**
 * 快速行级 Diff（先裁剪首尾相同行，再对中段做带上限的 LCS，确保大卡不卡顿）。
 * @param {string} oldText
 * @param {string} newText
 * @param {{ maxMiddleLines?: number, contextLines?: number }} [options]
 */
export function computeLineDiff(oldText, newText, options = {}) {
    const maxMid = options.maxMiddleLines ?? 180;
    const ctxRadius = options.contextLines ?? 2;
    const a = String(oldText ?? '').split(/\r?\n/);
    const b = String(newText ?? '').split(/\r?\n/);

    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;

    let suffix = 0;
    while (
        suffix < a.length - prefix &&
        suffix < b.length - prefix &&
        a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
    ) {
        suffix++;
    }

    const midA = a.slice(prefix, a.length - suffix);
    const midB = b.slice(prefix, b.length - suffix);
    const rawOps = [];

    if (prefix > 0) {
        const keepStart = Math.max(0, prefix - ctxRadius);
        if (keepStart > 0) rawOps.push({ type: 'skip', skippedCount: keepStart, text: `… 省略前方 ${keepStart} 行相同内容 …` });
        for (let i = keepStart; i < prefix; i++) rawOps.push({ type: 'ctx', oldLine: i + 1, newLine: i + 1, text: a[i] });
    }

    let addedLines = 0;
    let removedLines = 0;
    let truncated = false;

    if (midA.length === 0 && midB.length === 0) {
        // 完全一致
    } else if (midA.length <= maxMid && midB.length <= maxMid) {
        const m = midA.length;
        const n = midB.length;
        const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
        for (let i = m - 1; i >= 0; i--) {
            for (let j = n - 1; j >= 0; j--) {
                if (midA[i] === midB[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
                else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
            }
        }
        let i = 0;
        let j = 0;
        while (i < m && j < n) {
            if (midA[i] === midB[j]) {
                rawOps.push({ type: 'ctx', oldLine: prefix + i + 1, newLine: prefix + j + 1, text: midA[i] });
                i++;
                j++;
            } else if (dp[i + 1][j] >= dp[i][j + 1]) {
                rawOps.push({ type: 'del', oldLine: prefix + i + 1, text: midA[i] });
                removedLines++;
                i++;
            } else {
                rawOps.push({ type: 'add', newLine: prefix + j + 1, text: midB[j] });
                addedLines++;
                j++;
            }
        }
        while (i < m) { rawOps.push({ type: 'del', oldLine: prefix + i + 1, text: midA[i] }); removedLines++; i++; }
        while (j < n) { rawOps.push({ type: 'add', newLine: prefix + j + 1, text: midB[j] }); addedLines++; j++; }
    } else {
        // 超大差异块降级：展示中段首尾差异，绝不阻塞主线程
        truncated = true;
        const cap = Math.floor(maxMid / 2);
        removedLines = midA.length;
        addedLines = midB.length;
        midA.slice(0, cap).forEach((line, idx) => rawOps.push({ type: 'del', oldLine: prefix + idx + 1, text: line }));
        if (midA.length > cap) rawOps.push({ type: 'skip', skippedCount: midA.length - cap, text: `… 旧版本尚有 ${midA.length - cap} 行已省略 …` });
        midB.slice(0, cap).forEach((line, idx) => rawOps.push({ type: 'add', newLine: prefix + idx + 1, text: line }));
        if (midB.length > cap) rawOps.push({ type: 'skip', skippedCount: midB.length - cap, text: `… 新版本尚有 ${midB.length - cap} 行已省略 …` });
    }

    if (suffix > 0) {
        const keepEnd = Math.min(suffix, ctxRadius);
        const startA = a.length - suffix;
        const startB = b.length - suffix;
        for (let k = 0; k < keepEnd; k++) {
            rawOps.push({ type: 'ctx', oldLine: startA + k + 1, newLine: startB + k + 1, text: a[startA + k] });
        }
        if (suffix > keepEnd) {
            rawOps.push({ type: 'skip', skippedCount: suffix - keepEnd, text: `… 省略后方 ${suffix - keepEnd} 行相同内容 …` });
        }
    }

    // 折叠中段连续的相同上下文行
    const hunks = [];
    let runCtx = [];
    const flushCtx = (isEdge) => {
        if (runCtx.length === 0) return;
        if (isEdge || runCtx.length <= ctxRadius * 2 + 1) {
            hunks.push(...runCtx);
        } else {
            hunks.push(...runCtx.slice(0, ctxRadius));
            const midSkip = runCtx.length - ctxRadius * 2;
            hunks.push({ type: 'skip', skippedCount: midSkip, text: `… 折叠中间 ${midSkip} 行相同内容 …` });
            hunks.push(...runCtx.slice(runCtx.length - ctxRadius));
        }
        runCtx = [];
    };
    for (const op of rawOps) {
        if (op.type === 'ctx') runCtx.push(op);
        else { flushCtx(false); hunks.push(op); }
    }
    flushCtx(true);

    return { hunks, addedLines, removedLines, truncated };
}

/**
 * 对比两条请求的完整输入（基准旧请求 vs 当前新请求），定位 Prompt Cache 前缀失效点。
 * @param {any} baseRec 较旧请求
 * @param {any} currRec 当前请求
 */
export function compareRequestInputs(baseRec, currRec) {
    if (!baseRec || !currRec) return null;
    const baseMsgs = Array.isArray(baseRec.messages) ? baseRec.messages : [];
    const currMsgs = Array.isArray(currRec.messages) ? currRec.messages : [];

    const baseToolsJson = stableJson(baseRec.tools || []);
    const currToolsJson = stableJson(currRec.tools || []);
    const toolsChanged = baseToolsJson !== currToolsJson
        ? {
            prevCount: Array.isArray(baseRec.tools) ? baseRec.tools.length : 0,
            currCount: Array.isArray(currRec.tools) ? currRec.tools.length : 0,
            charDelta: currToolsJson.length - baseToolsJson.length,
        }
        : null;

    const baseModel = String(baseRec.model || '').trim();
    const currModel = String(currRec.model || '').trim();
    const modelChanged = Boolean(baseModel && currModel && baseModel !== currModel)
        ? { prev: baseModel, curr: currModel }
        : null;

    const baseMsgChars = baseMsgs.reduce((s, m) => s + (m.chars ?? (m.content || '').length), 0);
    const currMsgChars = currMsgs.reduce((s, m) => s + (m.chars ?? (m.content || '').length), 0);
    const baseTotalChars = Number.isFinite(baseRec.totalInputChars) ? baseRec.totalInputChars : baseMsgChars;
    const currTotalChars = Number.isFinite(currRec.totalInputChars) ? currRec.totalInputChars : currMsgChars;

    let sharedPrefixCount = 0;
    let sharedPrefixChars = 0;
    const minLen = Math.min(baseMsgs.length, currMsgs.length);
    for (let i = 0; i < minLen; i++) {
        if (messagesEqual(baseMsgs[i], currMsgs[i])) {
            sharedPrefixCount++;
            sharedPrefixChars += baseMsgs[i].chars ?? (baseMsgs[i].content || '').length;
        } else {
            break;
        }
    }

    const maxLen = Math.max(baseMsgs.length, currMsgs.length);
    const rows = [];
    let firstDiff = null;
    let modifiedCount = 0;
    let addedCount = 0;
    let removedCount = 0;

    for (let i = 0; i < maxLen; i++) {
        const bm = baseMsgs[i] || null;
        const cm = currMsgs[i] || null;
        const bChars = bm ? (bm.chars ?? (bm.content || '').length) : 0;
        const cChars = cm ? (cm.chars ?? (cm.content || '').length) : 0;

        if (bm && cm) {
            if (messagesEqual(bm, cm)) {
                rows.push({
                    index: i,
                    status: 'same',
                    inPrefix: i < sharedPrefixCount,
                    role: cm.role,
                    name: cm.name || '',
                    baseChars: bChars,
                    currChars: cChars,
                    charDelta: 0,
                    baseMsg: bm,
                    currMsg: cm,
                });
            } else {
                modifiedCount++;
                const roleChanged = (bm.role || '') !== (cm.role || '');
                const diffOffset = firstCharDiffOffset(bm.content || '', cm.content || '');
                const row = {
                    index: i,
                    status: 'modified',
                    inPrefix: false,
                    isFirstBreak: firstDiff === null,
                    role: cm.role,
                    baseRole: bm.role,
                    roleChanged,
                    name: cm.name || '',
                    baseChars: bChars,
                    currChars: cChars,
                    charDelta: cChars - bChars,
                    diffOffset,
                    baseSnippet: diffOffset >= 0
                        ? snippetAround(bm.content || '', diffOffset)
                        : (roleChanged ? `(角色 role: ${bm.role || 'unknown'})` : '(仅工具调用或 name 字段变化)'),
                    currSnippet: diffOffset >= 0
                        ? snippetAround(cm.content || '', diffOffset)
                        : (roleChanged ? `(角色 role: ${cm.role || 'unknown'})` : '(仅工具调用或 name 字段变化)'),
                    baseMsg: bm,
                    currMsg: cm,
                };
                rows.push(row);
                if (!firstDiff) {
                    firstDiff = {
                        index: i,
                        kind: roleChanged ? 'role_changed' : 'modified',
                        role: cm.role,
                        baseRole: bm.role,
                        charDelta: cChars - bChars,
                        diffOffset,
                        baseSnippet: row.baseSnippet,
                        currSnippet: row.currSnippet,
                    };
                }
            }
        } else if (!bm && cm) {
            addedCount++;
            const row = {
                index: i,
                status: 'added',
                inPrefix: false,
                isFirstBreak: firstDiff === null,
                role: cm.role,
                name: cm.name || '',
                baseChars: 0,
                currChars: cChars,
                charDelta: cChars,
                baseMsg: null,
                currMsg: cm,
            };
            rows.push(row);
            if (!firstDiff) {
                firstDiff = {
                    index: i,
                    kind: 'added',
                    role: cm.role,
                    charDelta: cChars,
                    diffOffset: 0,
                    baseSnippet: '(基准请求到此结束)',
                    currSnippet: snippetAround(cm.content || '', 0, 48),
                };
            }
        } else if (bm && !cm) {
            removedCount++;
            const row = {
                index: i,
                status: 'removed',
                inPrefix: false,
                isFirstBreak: firstDiff === null,
                role: bm.role,
                name: bm.name || '',
                baseChars: bChars,
                currChars: 0,
                charDelta: -bChars,
                baseMsg: bm,
                currMsg: null,
            };
            rows.push(row);
            if (!firstDiff) {
                firstDiff = {
                    index: i,
                    kind: 'removed',
                    role: bm.role,
                    charDelta: -bChars,
                    diffOffset: 0,
                    baseSnippet: snippetAround(bm.content || '', 0, 48),
                    currSnippet: '(当前请求已移除此条)',
                };
            }
        }
    }

    const messagePrefixRatio = baseMsgChars > 0
        ? Number(((sharedPrefixChars / baseMsgChars) * 100).toFixed(1))
        : (currMsgs.length === 0 ? 100 : 0);
    const effectiveCacheRatio = (modelChanged || toolsChanged) ? 0 : messagePrefixRatio;

    const onlyTailAppended = sharedPrefixCount === baseMsgs.length && currMsgs.length > baseMsgs.length;
    const completelyIdentical = !modelChanged && !toolsChanged && sharedPrefixCount === baseMsgs.length && baseMsgs.length === currMsgs.length;

    let verdict;
    if (completelyIdentical) {
        verdict = {
            code: 'identical',
            level: 'ok',
            title: '✅ 两次请求输入 100% 一致',
            detail: `共 ${currMsgs.length} 条消息（${formatCharsShort(currTotalChars)}）完全未变，重Roll/补发场景理论上可满额命中前缀缓存。`,
        };
    } else if (modelChanged) {
        verdict = {
            code: 'model_changed',
            level: 'info',
            title: `ℹ️ 模型已切换（${modelChanged.prev} → ${modelChanged.curr}）`,
            detail: `跨模型通常不共享 Prompt Cache；消息前缀本身一致度为 ${messagePrefixRatio}%（前 ${sharedPrefixCount}/${baseMsgs.length} 条相同）。`,
        };
    } else if (toolsChanged) {
        verdict = {
            code: 'tools_busted',
            level: 'danger',
            title: `🔥 tools 工具定义变动（${toolsChanged.prevCount} → ${toolsChanged.currCount} 个，${toolsChanged.charDelta >= 0 ? '+' : ''}${formatCharsShort(toolsChanged.charDelta)}）`,
            detail: `工具声明位于上下文最前方，任何细微变化都会导致整段前缀缓存失效（消息前缀本身一致度 ${messagePrefixRatio}%）。`,
        };
    } else if (onlyTailAppended) {
        verdict = {
            code: 'cache_friendly',
            level: 'ok',
            title: `✅ 缓存前缀 100% 稳定（前 ${sharedPrefixCount} 条零改动）`,
            detail: `完整保留了旧请求全部 ${formatCharsShort(baseMsgChars)} 历史前缀，仅在尾部追加了 ${addedCount} 条新消息（+${formatCharsShort(currMsgChars - baseMsgChars)}），对 Prompt Cache 最友好。`,
        };
    } else if (firstDiff) {
        const lostPct = Math.max(0, Number((100 - messagePrefixRatio).toFixed(1)));
        const isLateMinor = messagePrefixRatio >= 85;
        verdict = {
            code: 'prefix_busted',
            level: isLateMinor ? 'warn' : 'danger',
            title: `${isLateMinor ? '⚠️' : '🔥'} 第 #${firstDiff.index} 条 [${firstDiff.role}] 消息发生变动（缓存断点）`,
            detail: `前 ${sharedPrefixCount} 条（占比 ${messagePrefixRatio}%）保持一致；从第 #${firstDiff.index} 条起（字符偏移 ${firstDiff.diffOffset >= 0 ? firstDiff.diffOffset : 0}）出现差异，导致其后约 ${lostPct}% 旧历史前缀无法命中缓存。`,
        };
    } else {
        verdict = {
            code: 'changed',
            level: 'warn',
            title: '⚠️ 输入结构发生变化',
            detail: `消息数 ${baseMsgs.length} → ${currMsgs.length}，前缀一致度 ${messagePrefixRatio}%。`,
        };
    }

    const basePromptTokens = Number(baseRec.usage?.promptTokens);
    const currPromptTokens = Number(currRec.usage?.promptTokens);
    const promptTokenDelta = (Number.isFinite(basePromptTokens) && Number.isFinite(currPromptTokens))
        ? (currPromptTokens - basePromptTokens)
        : null;

    return {
        baseId: baseRec.id,
        currId: currRec.id,
        modelChanged,
        toolsChanged,
        baseMsgCount: baseMsgs.length,
        currMsgCount: currMsgs.length,
        sharedPrefixCount,
        sharedPrefixChars,
        baseMsgChars,
        currMsgChars,
        baseTotalChars,
        currTotalChars,
        totalCharDelta: currTotalChars - baseTotalChars,
        promptTokenDelta,
        messagePrefixRatio,
        effectiveCacheRatio,
        modifiedCount,
        addedCount,
        removedCount,
        firstDiff,
        verdict,
        rows,
    };
}

/**
 * 按大类与来源汇总当前会话捕获到的全部请求开销。
 * @param {Array<any>} records
 */
export function summarizeSessionRecords(records) {
    const list = Array.isArray(records) ? records : [];
    const catMap = new Map();
    const srcMap = new Map();

    let successCount = 0;
    let errorCount = 0;
    let abortedCount = 0;
    let pendingCount = 0;
    let totalInputChars = 0;
    let totalOutputChars = 0;
    let totalDurationMs = 0;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalCachedTokens = 0;
    let usagePromptWithCacheBase = 0;
    let usageCount = 0;

    for (const r of list) {
        if (!r || typeof r !== 'object') continue;
        if (r.status === 'success') successCount++;
        else if (r.status === 'error') errorCount++;
        else if (r.status === 'aborted') abortedCount++;
        else if (r.status === 'pending') pendingCount++;

        const inChars = Number(r.totalInputChars) || 0;
        const outChars = getRecordOutputChars(r);
        const dur = Number(r.durationMs) || 0;
        totalInputChars += inChars;
        totalOutputChars += outChars;
        totalDurationMs += dur;

        const pt = Number(r.usage?.promptTokens);
        const ct = Number(r.usage?.completionTokens);
        const cached = Number(r.usage?.cachedTokens);
        if (Number.isFinite(pt) || Number.isFinite(ct)) {
            usageCount++;
            if (Number.isFinite(pt)) totalPromptTokens += pt;
            if (Number.isFinite(ct)) totalCompletionTokens += ct;
            if (Number.isFinite(cached) && cached > 0 && Number.isFinite(pt) && pt > 0) {
                totalCachedTokens += cached;
                usagePromptWithCacheBase += pt;
            }
        }

        const catId = r.categoryId || 'probe';
        const catLabel = r.categoryLabel || '探针/其他';
        if (!catMap.has(catId)) {
            catMap.set(catId, {
                categoryId: catId,
                categoryLabel: catLabel,
                count: 0,
                errorCount: 0,
                inputChars: 0,
                outputChars: 0,
                durationMs: 0,
            });
        }
        const ce = catMap.get(catId);
        ce.count++;
        if (r.status === 'error') ce.errorCount++;
        ce.inputChars += inChars;
        ce.outputChars += outChars;
        ce.durationMs += dur;

        const srcLabel = r.sourceLabel || '未知';
        if (!srcMap.has(srcLabel)) {
            srcMap.set(srcLabel, {
                sourceLabel: srcLabel,
                categoryId: catId,
                count: 0,
                errorCount: 0,
                inputChars: 0,
                outputChars: 0,
                durationMs: 0,
            });
        }
        const se = srcMap.get(srcLabel);
        se.count++;
        if (r.status === 'error') se.errorCount++;
        se.inputChars += inChars;
        se.outputChars += outChars;
        se.durationMs += dur;
    }

    const avgCacheHitPct = usagePromptWithCacheBase > 0
        ? Math.min(100, Math.round((totalCachedTokens / usagePromptWithCacheBase) * 100))
        : null;

    const byCategory = [...catMap.values()].sort((a, b) => {
        if (a.categoryId === 'chat') return -1;
        if (b.categoryId === 'chat') return 1;
        return b.count - a.count || b.inputChars - a.inputChars;
    });
    const bySource = [...srcMap.values()].sort((a, b) => {
        if (a.sourceLabel === '主对话') return -1;
        if (b.sourceLabel === '主对话') return 1;
        return b.count - a.count || b.inputChars - a.inputChars;
    });

    return {
        totalCalls: list.length,
        successCount,
        errorCount,
        abortedCount,
        pendingCount,
        totalInputChars,
        totalOutputChars,
        totalDurationMs,
        totalPromptTokens,
        totalCompletionTokens,
        totalCachedTokens,
        usageCount,
        avgCacheHitPct,
        byCategory,
        bySource,
    };
}

function extractToolNameSet(tools) {
    const names = [];
    if (!Array.isArray(tools)) return names;
    for (const t of tools) {
        const name = String(t?.function?.name || t?.name || '').trim();
        if (name) names.push(name);
    }
    return names;
}

function makeWiKey(entry) {
    if (!entry || typeof entry !== 'object') return '';
    return `${entry.world || ''}::${entry.uid ?? ''}::${entry.comment || entry.key || ''}`;
}

function formatWiLabel(entry) {
    const title = String(entry?.comment || entry?.key || `#${entry?.uid ?? '?'}`).trim();
    return entry?.world ? `《${title}》(${entry.world})` : `《${title}》`;
}

/**
 * 分析 Prompt Cache 前缀断点的疑似破坏源（结合只读世界书/拼装快照与报文结构特征）。
 * 在反代模式或离线回放无快照时，仍可依靠滑窗错位检测、工具名称 Diff 与动态时间/状态/转义特征精准归因。
 * @param {any} baseRec
 * @param {any} currRec
 * @param {ReturnType<typeof compareRequestInputs> | null} [compareResult]
 * @returns {{ hasAttribution: boolean, primaryCause: any | null, causes: Array<{ kind: string, confidence: 'high' | 'medium' | 'low', title: string, detail: string }> }}
 */
export function analyzeCacheBreakAttribution(baseRec, currRec, compareResult = null) {
    const empty = { hasAttribution: false, primaryCause: null, causes: [] };
    if (!baseRec || !currRec) return empty;
    const cmp = compareResult || compareRequestInputs(baseRec, currRec);
    if (!cmp) return empty;
    if (cmp.verdict?.code === 'identical' || cmp.verdict?.code === 'cache_friendly' || cmp.verdict?.code === 'model_changed') {
        return empty;
    }

    const causes = [];

    // 1. tools 定义变动点名具体增减工具
    if (cmp.toolsChanged) {
        const baseNames = new Set(extractToolNameSet(baseRec.tools));
        const currNames = new Set(extractToolNameSet(currRec.tools));
        const added = [...currNames].filter(n => !baseNames.has(n));
        const removed = [...baseNames].filter(n => !currNames.has(n));
        const parts = [];
        if (added.length) parts.push(`新增 ${added.slice(0, 4).join('、')}${added.length > 4 ? ` 等 ${added.length} 个` : ''}`);
        if (removed.length) parts.push(`移除 ${removed.slice(0, 4).join('、')}${removed.length > 4 ? ` 等 ${removed.length} 个` : ''}`);
        if (parts.length === 0) parts.push('工具参数 Schema 或描述文本发生变化');
        causes.push({
            kind: 'tools_changed',
            confidence: 'high',
            title: '工具定义 (tools) 发生变化',
            detail: `${parts.join('；')}。tools 位于上下文最前方，变化会令整段缓存重建。`,
        });
    }

    const fd = cmp.firstDiff;
    const baseMsgs = Array.isArray(baseRec.messages) ? baseRec.messages : [];
    const currMsgs = Array.isArray(currRec.messages) ? currRec.messages : [];

    if (fd) {
        const idx = fd.index;
        const baseMsg = baseMsgs[idx] || null;
        const currMsg = currMsgs[idx] || null;
        const baseContent = String(baseMsg?.content || '');
        const currContent = String(currMsg?.content || '');

        // 2. 上下文滑动窗口裁切 / 前置插入错位检测（极常见于大卡触顶 max_context）
        if (fd.kind === 'modified' || fd.kind === 'role_changed') {
            let shiftedFrom = -1;
            for (let shift = 1; shift <= 4; shift++) {
                if (baseMsgs[idx + shift] && messagesEqual(baseMsgs[idx + shift], currMsg)) {
                    shiftedFrom = shift;
                    break;
                }
            }
            if (shiftedFrom > 0) {
                causes.push({
                    kind: 'context_shift',
                    confidence: 'high',
                    title: `上下文窗口滑动裁切（前移了 ${shiftedFrom} 条消息）`,
                    detail: `基准请求第 #${idx + shiftedFrom} 条消息完整出现在当前第 #${idx} 条位置，说明最旧的 ${shiftedFrom} 条历史记录被上下文上限（max_context）滑出或手动删除，导致其后整段缓存前缀错位失效。`,
                });
            } else {
                let insertedShift = -1;
                for (let shift = 1; shift <= 4; shift++) {
                    if (currMsgs[idx + shift] && messagesEqual(baseMsg, currMsgs[idx + shift])) {
                        insertedShift = shift;
                        break;
                    }
                }
                if (insertedShift > 0) {
                    causes.push({
                        kind: 'prefix_insert',
                        confidence: 'high',
                        title: `在 #${idx} 位置前置插入了 ${insertedShift} 条新消息块`,
                        detail: `基准第 #${idx} 条消息被整体后推至当前第 #${idx + insertedShift} 条（常见于新激活的世界书、记忆插件注入块或系统提示插入），导致插入点之后的历史前缀全部错位。`,
                    });
                }
            }
        }

        // 3. 发包前拼装快照对比：精准区分「ST 内部变动」vs「防路由/改写插件发包前改写」
        const basePre = Array.isArray(baseRec.contextSnapshot?.promptReadyDigests) ? baseRec.contextSnapshot.promptReadyDigests : null;
        const currPre = Array.isArray(currRec.contextSnapshot?.promptReadyDigests) ? currRec.contextSnapshot.promptReadyDigests : null;
        if (basePre && currPre && idx < basePre.length && idx < currPre.length) {
            let prePrefixSame = true;
            for (let i = 0; i <= idx; i++) {
                if (basePre[i]?.role !== currPre[i]?.role || basePre[i]?.hash !== currPre[i]?.hash) {
                    prePrefixSame = false;
                    break;
                }
            }
            if (prePrefixSame) {
                causes.push({
                    kind: 'post_rewrite',
                    confidence: 'high',
                    title: '发包前脚本 / 防路由插件改写了前缀',
                    detail: `SillyTavern 拼装完成时（CHAT_COMPLETION_PROMPT_READY）前 ${idx + 1} 条消息 100% 一致，但最终发出的网络报文在 #${idx} 处出现差异，说明是防路由转义、随机塞垃圾、正则或扩展 fetch 拦截层改动了前缀。`,
                });
            }
        }

        // 4. 世界书条目变动点名（基于只读旁听的 WORLD_INFO_ACTIVATED 快照）
        const baseWi = Array.isArray(baseRec.contextSnapshot?.worldInfoEntries) ? baseRec.contextSnapshot.worldInfoEntries : [];
        const currWi = Array.isArray(currRec.contextSnapshot?.worldInfoEntries) ? currRec.contextSnapshot.worldInfoEntries : [];
        if (baseWi.length > 0 || currWi.length > 0) {
            const baseWiMap = new Map(baseWi.map(e => [makeWiKey(e), e]));
            const currWiMap = new Map(currWi.map(e => [makeWiKey(e), e]));
            const addedWi = currWi.filter(e => !baseWiMap.has(makeWiKey(e)));
            const removedWi = baseWi.filter(e => !currWiMap.has(makeWiKey(e)));

            const directHits = [];
            const indirectChanges = [];
            const checkHit = (entry, actionLabel, contentToCheck) => {
                const head = String(entry?.head || '').trim().slice(0, 60);
                const probe = head.length >= 12 ? head.slice(0, 32) : '';
                const matched = Boolean(probe && contentToCheck.includes(probe));
                const desc = `${actionLabel} ${formatWiLabel(entry)}`;
                if (matched) directHits.push(desc);
                else indirectChanges.push(desc);
            };
            for (const e of addedWi) checkHit(e, '新激活', currContent);
            for (const e of removedWi) checkHit(e, '取消激活', baseContent);

            if (directHits.length > 0) {
                causes.push({
                    kind: 'world_info',
                    confidence: 'high',
                    title: `世界书条目变动直接命中第 #${idx} 条断点`,
                    detail: `${directHits.slice(0, 4).join('、')}${directHits.length > 4 ? ` 等 ${directHits.length} 条` : ''}。建议将高频跳动的世界书条目移至上下文尾部（深度注入）或固定常驻以保护前缀缓存。`,
                });
            } else if (indirectChanges.length > 0) {
                causes.push({
                    kind: 'world_info',
                    confidence: 'medium',
                    title: '本轮激活的世界书条目集合发生变化',
                    detail: `${indirectChanges.slice(0, 4).join('、')}${indirectChanges.length > 4 ? ` 等 ${indirectChanges.length} 条` : ''}。若这些条目位于系统前缀区，会导致后续缓存失效。`,
                });
            }
        }

        // 5. 差异行文本特征扫描（动态时间/日期宏、随机/防路由字符、状态栏变量变动）
        if (fd.kind === 'modified' && baseContent !== currContent) {
            const ld = computeLineDiff(baseContent, currContent, { maxMiddleLines: 80, contextLines: 0 });
            const delLines = ld.hunks.filter(h => h.type === 'del').map(h => h.text).slice(0, 20);
            const addLines = ld.hunks.filter(h => h.type === 'add').map(h => h.text).slice(0, 20);
            const changedBlock = `${delLines.join('\n')}\n${addLines.join('\n')}`;

            const timeRe = /\b\d{4}[-/年]\d{1,2}[-/月]\d{1,2}\b|\b\d{1,2}:\d{2}(?::\d{2})?\b|\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|星期[一二三四五六日天]|周[一二三四五六日天])\b|\b1[678]\d{8,11}\b/i;
            if (delLines.some(l => timeRe.test(l)) && addLines.some(l => timeRe.test(l))) {
                causes.push({
                    kind: 'dynamic_time',
                    confidence: 'high',
                    title: '前缀包含动态时间 / 日期宏（如 {{time}} / {{date}}）',
                    detail: `第 #${idx} 条差异行中存在随每轮变化的时间或日期字段。把时间宏从系统提示前部移至最新用户消息附近，可大幅提高 Prompt Cache 命中率。`,
                });
            }

            const obfuscationRe = /[\u3105-\u312F\u200B-\u200F\uFEFF]|session[_\s-]?id|nonce|PG_CACHE_CTRL/i;
            if (obfuscationRe.test(changedBlock) && !causes.some(c => c.kind === 'post_rewrite')) {
                causes.push({
                    kind: 'obfuscation_noise',
                    confidence: 'medium',
                    title: '检测到防路由转义 / 注音 / 随机扰动字符变化',
                    detail: `第 #${idx} 条差异行包含注音/零宽字符或会话随机标记，若随机种子每轮刷新会破坏前缀缓存（可检查防路由脚本的「缓存优先」选项）。`,
                });
            }

            const varBlockRe = /<(?:status|state|variables?|var|mvu|memory|summary|table|stat|update_variable)\b|【[^】]{1,12}(?:状态|变量|时间|好感|记忆|摘要)[^】]{0,12}】|^\s*["']?(?:turn|round|step|hp|mp|mood|affection|好感度|回合|楼层)["']?\s*[:：=]/im;
            if (varBlockRe.test(changedBlock)) {
                causes.push({
                    kind: 'dynamic_state_block',
                    confidence: 'medium',
                    title: '前缀中嵌入了每轮更新的动态变量 / 状态栏 / 记忆块',
                    detail: `第 #${idx} 条差异行命中状态栏、变量或记忆注入特征。将每轮变动的注入块放在靠近对话末尾（较小深度）可避免每次连带冲掉整段历史缓存。`,
                });
            }

            const uuidOrRandRe = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\{\{\s*(?:random|roll|pick)\b/i;
            if (uuidOrRandRe.test(changedBlock)) {
                causes.push({
                    kind: 'random_macro',
                    confidence: 'medium',
                    title: '前缀包含随机宏或 UUID 标识',
                    detail: `第 #${idx} 条差异行检测到 UUID 或随机宏变化，导致每次发包前缀字节不一致。`,
                });
            }
        }
    }

    const rank = { high: 0, medium: 1, low: 2 };
    causes.sort((a, b) => (rank[a.confidence] ?? 9) - (rank[b.confidence] ?? 9));
    return {
        hasAttribution: causes.length > 0,
        primaryCause: causes[0] || null,
        causes: causes.slice(0, 4),
    };
}

/**
 * 纯本地静态规则自动体检：一眼标出空正文/截断/断流/安全拦截/高频偷跑/连续破缓存/假流式等疑难杂症。
 * @param {any} rec
 * @param {Array<any>} [allRecords]
 * @param {ReturnType<typeof compareRequestInputs> | null} [compareResult]
 * @param {ReturnType<typeof analyzeCacheBreakAttribution> | null} [attribution]
 * @returns {Array<{ id: string, level: 'danger' | 'warn' | 'info', title: string, detail: string }>}
 */
export function diagnoseRecord(rec, allRecords = [], compareResult = null, attribution = null) {
    if (!rec || typeof rec !== 'object') return [];
    const hints = [];

    if (rec.status === 'dry-run' || rec.dryRun) {
        hints.push({
            id: 'dry_run_preview',
            level: 'info',
            title: '网络层干跑预览（0 Token 消耗）',
            detail: '本请求已在发往上游前被请求透视镜拦截，展示的是经过预设、世界书与所有改写/防路由脚本处理后的最终完整报文。',
        });
    }

    const finish = String(rec.finishReason || '').trim();
    const rawReply = String(rec.rawReply || '').trim();
    const reasoning = String(rec.reasoning || '').trim();
    const hasToolCalls = Array.isArray(rec.toolCalls) && rec.toolCalls.length > 0;
    const isLengthStop = /^(length|max_tokens|max_output_tokens)$/i.test(finish);
    const isSafetyStop = /^(safety|recitation|prohibited_content|blocklist|spii|content_filter|refusal)$/i.test(finish) ||
        /(?:promptFeedback\.blockReason|PROHIBITED_CONTENT|SAFETY|内容拦截|安全拦截)/i.test(String(rec.errorMessage || ''));

    // 1. 思考吃满 max_tokens 导致空正文（高频真凶）
    if (isLengthStop && !rawReply && !hasToolCalls && (reasoning.length >= 60 || Number(rec.usage?.reasoningTokens) > 0)) {
        const rTok = Number(rec.usage?.reasoningTokens);
        const maxTok = rec.requestParams?.max_tokens ?? rec.requestParams?.max_completion_tokens ?? rec.requestParams?.maxOutputTokens;
        hints.push({
            id: 'thinking_exhausted_budget',
            level: 'danger',
            title: '思考过程耗尽输出配额，导致正文为空',
            detail: `finish_reason 为 ${finish}，但输出全部被思考内容占满（思考 ${formatCharsShort(reasoning.length)}${rTok > 0 ? ` / ${rTok} tok` : ''}${maxTok ? `，当前上限 ${maxTok}` : ''}）。建议调高最大回复长度（max_tokens）或降低思考预算等级。`,
        });
    } else if (isLengthStop) {
        hints.push({
            id: 'output_truncated_length',
            level: 'warn',
            title: `回复触及长度上限被截断 (${finish})`,
            detail: '模型尚未自然收尾即到达 max_tokens 上限，若结尾不完整可适当提高最大回复 Token 数。',
        });
    }

    // 2. 内容安全拦截
    if (isSafetyStop) {
        hints.push({
            id: 'safety_blocked',
            level: 'danger',
            title: '触发上游安全审查 / 内容拦截',
            detail: `结束标记或报错显示上游拒绝输出（${finish || 'BlockReason'}），并非酒馆前端故障。可尝试调整破甲/转义策略或检查上下文敏感段落。`,
        });
    }

    // 3. 报错与断流精准人话定性
    if (rec.status === 'error') {
        const errInfo = describeErrorStatus(rec);
        if (errInfo.isStreamBreak) {
            const longWaitHint = (rec.durationMs || 0) >= 30000
                ? `本次在开流后持续 ${formatDurationShort(rec.durationMs)} 中断，高度疑似中转站超时、梯子 NAT 空闲断链或长思考无心跳被掐断。`
                : '服务端返回 HTTP 200 开流后传输中途意外断开，建议检查上游节点稳定性或重试。';
            hints.push({
                id: 'stream_drop_after_open',
                level: 'danger',
                title: 'HTTP 200 开流后连接中断（上游提前断流）',
                detail: longWaitHint,
            });
        } else if (errInfo.upstreamCode === 429) {
            hints.push({
                id: 'rate_limit_429',
                level: 'danger',
                title: '触发上游限流 / 并发超限 (429)',
                detail: '上游渠道返回 429，建议稍后重试、检查后台是否有其他插件同时并发发包，或更换渠道线路。',
            });
        } else if (errInfo.upstreamCode && errInfo.upstreamCode >= 500) {
            hints.push({
                id: 'upstream_5xx',
                level: 'danger',
                title: `上游服务异常 (${errInfo.headerSuffix})`,
                detail: '错误来自上游模型网关或中转站过载/宕机，通常与本地预设配置无关。',
            });
        } else if (Number(rec.httpStatus) >= 200 && Number(rec.httpStatus) < 300) {
            hints.push({
                id: 'http200_in_body_error',
                level: 'danger',
                title: '外层 HTTP 200，但响应体/流内返回报错',
                detail: '渠道以 HTTP 200 建连后在正文或 SSE 事件里吐出了错误对象（常见于 Vertex / 聚合中转），请查看上方报错原文。',
            });
        }
    }

    // 4. 短时间高频连续发包 / 疑似插件偷跑或循环重试
    if (Array.isArray(allRecords) && allRecords.length >= 3 && Number.isFinite(rec.startedAt)) {
        const WINDOW_MS = 30_000;
        const sameSourceBurst = allRecords.filter(x =>
            x &&
            Number.isFinite(x.startedAt) &&
            Math.abs(x.startedAt - rec.startedAt) <= WINDOW_MS &&
            (x.sourceLabel || '') === (rec.sourceLabel || '') &&
            x.status !== 'dry-run',
        );
        if (sameSourceBurst.length >= 3) {
            hints.push({
                id: 'burst_requests',
                level: 'warn',
                title: `30 秒内「${rec.sourceLabel || '同来源'}」连续发包 ${sameSourceBurst.length} 次`,
                detail: '短时间出现多条同源请求，常见于脚本自动重试、探针轮询、或多插件联动触发，建议核查列表确认是否存在重复扣费。',
            });
        }
    }

    // 5. 缓存前缀大幅失效 / 连续失效提示
    if (compareResult && compareResult.verdict?.code !== 'model_changed' && compareResult.verdict?.code !== 'identical' && compareResult.verdict?.code !== 'cache_friendly') {
        if (compareResult.effectiveCacheRatio < 30) {
            const baseRec = Array.isArray(allRecords) ? allRecords.find(x => x && x.id === compareResult.baseId) : null;
            const prevBase = baseRec ? findDefaultCompareTarget(allRecords, baseRec) : null;
            const prevCmp = (baseRec && prevBase) ? compareRequestInputs(prevBase, baseRec) : null;
            const isRepeated = Boolean(prevCmp && prevCmp.verdict?.code !== 'model_changed' && prevCmp.effectiveCacheRatio < 30);
            const causeSuffix = attribution?.primaryCause ? ` 疑似元凶：${attribution.primaryCause.title}。` : ' 切到「缓存对比」标签可查看精确断点行。';
            hints.push({
                id: isRepeated ? 'repeated_cache_bust' : 'low_cache_prefix',
                level: 'warn',
                title: isRepeated
                    ? `连续多轮前缀缓存大面积失效（本次仅 ${compareResult.effectiveCacheRatio}% 一致）`
                    : `本次前缀缓存一致度偏低（${compareResult.effectiveCacheRatio}%）`,
                detail: `与 #${compareResult.baseId} 相比早期前缀已被改动，Prompt Cache 难以命中。${causeSuffix}`,
            });
        }
    }

    // 6. 疑似假流式 / 极长静默等待
    const tm = computeTimingMetrics(rec);
    if (rec.stream && rec.status === 'success' && tm.durationMs >= 20_000) {
        const waitRatio = tm.ttftMs !== null ? (tm.ttftMs / tm.durationMs) : 1;
        const looksFakeStream = (rec.sseChunkCount > 0 && rec.sseChunkCount <= 3 && tm.outChars >= 200) || waitRatio >= 0.88;
        if (looksFakeStream) {
            hints.push({
                id: 'slow_ttft_or_fake_stream',
                level: 'info',
                title: `疑似假流式或极长静默等待（首字 ${tm.ttftMs !== null ? formatDurationShort(tm.ttftMs) : formatDurationShort(tm.durationMs)} / 总 ${formatDurationShort(tm.durationMs)}）`,
                detail: `流式通道大部分时间处于静默等待${rec.sseChunkCount ? `（仅收到 ${rec.sseChunkCount} 个 SSE 事件）` : ''}，易受代理/中转空闲超时影响。`,
            });
        }
    }

    // 7. 单条消息体量占比极端提醒（仅超大上下文时提示）
    if (Array.isArray(rec.messages) && rec.messages.length >= 2 && (rec.totalInputChars || 0) >= 20_000) {
        const heaviest = rec.messages.reduce((best, m) => ((m?.chars || 0) > (best?.chars || 0) ? m : best), null);
        if (heaviest && heaviest.chars / rec.totalInputChars >= 0.88) {
            const pct = Math.round((heaviest.chars / rec.totalInputChars) * 100);
            hints.push({
                id: 'heavy_single_message',
                level: 'info',
                title: `单条消息 #${heaviest.index} [${heaviest.role}] 占全部输入的 ${pct}%`,
                detail: `该条消息高达 ${formatCharsShort(heaviest.chars)}（常见于大世界书合并块、系统总提示或整包转义脚本），如触发缓存失效或超限可优先排查此条。`,
            });
        }
    }

    const levelRank = { danger: 0, warn: 1, info: 2 };
    hints.sort((a, b) => (levelRank[a.level] ?? 9) - (levelRank[b.level] ?? 9));
    return hints.slice(0, 4);
}

/**
 * 生成可安全贴进 Discord 论坛求助的「防剧透精简诊断卡」（零聊天正文、零密钥）。
 * @param {any} rec
 * @param {ReturnType<typeof compareRequestInputs> | null} [compareResult]
 * @param {ReturnType<typeof analyzeCacheBreakAttribution> | null} [attribution]
 * @param {Array<{ level: string, title: string }> | null} [diagHints]
 * @returns {string}
 */
export function buildDiagnosticCardMarkdown(rec, compareResult = null, attribution = null, diagHints = null) {
    if (!rec) return '';
    const m = computeTimingMetrics(rec);
    const statusDetail = rec.status === 'dry-run'
        ? '干跑预览 (未发往上游)'
        : rec.status === 'error'
            ? describeErrorStatus(rec).headerSuffix
            : `HTTP ${rec.httpStatus ?? '-'}`;
    const lines = [
        `### 🩺 请求透视镜诊断卡片 (#${rec.id} · 已脱敏无正文)`,
        `- **来源归类**：${rec.categoryLabel || '探针/其他'} / ${rec.sourceLabel || '未知'} / ${rec.taskLabel || '请求'}`,
        `- **模型与通道**：\`${rec.model || '(未指定)'}\` · ${rec.stream ? '流式 SSE' : '非流式'} · ${rec.transport === 'local-reverse-proxy' ? '本地反代最终报文' : (rec.transport === 'direct-external' ? '浏览器直连' : '酒馆后端转发')}`,
        `- **状态与结束**：${rec.status} (${statusDetail})${rec.finishReason ? ` · finish_reason: \`${rec.finishReason}\`` : ''}`,
    ];

    const timingParts = [`总耗时 ${formatDurationShort(m.durationMs)}`];
    if (m.ttftMs !== null) timingParts.push(`首字 TTFT ${formatDurationShort(m.ttftMs)}`);
    if (m.firstContentMs !== null && m.thinkingMs !== null) timingParts.push(`思考耗时 ${formatDurationShort(m.thinkingMs)} / 首正文 ${formatDurationShort(m.firstContentMs)}`);
    if (m.tokensPerSec !== null) timingParts.push(`速度 ${m.tokensPerSec} tok/s`);
    else if (m.charsPerSec !== null) timingParts.push(`速度 ~${m.charsPerSec} 字/s`);
    if (rec.sseChunkCount) timingParts.push(`SSE 事件 ${rec.sseChunkCount} 个`);
    lines.push(`- **耗时与流式**：${timingParts.join(' | ')}`);

    const scaleParts = [
        `输入 ${(rec.messages || []).length} 条 / ${formatCharsShort(rec.totalInputChars || 0)}`,
        `输出正文 ${formatCharsShort((rec.rawReply || '').length)}${rec.reasoning ? ` + 思考 ${formatCharsShort(rec.reasoning.length)}` : ''}`,
    ];
    if (rec.tools?.length) scaleParts.push(`附带 tools ${rec.tools.length} 个`);
    if (rec.toolCalls?.length) scaleParts.push(`返回 tool_calls ${rec.toolCalls.length} 个`);
    lines.push(`- **上下文规模**：${scaleParts.join(' | ')}`);

    if (rec.usage) {
        const uParts = [];
        if (rec.usage.promptTokens !== undefined) uParts.push(`Prompt ${rec.usage.promptTokens.toLocaleString()}`);
        if (rec.usage.completionTokens !== undefined) uParts.push(`Completion ${rec.usage.completionTokens.toLocaleString()}`);
        if (rec.usage.reasoningTokens !== undefined) uParts.push(`Reasoning ${rec.usage.reasoningTokens.toLocaleString()}`);
        if (m.cachedTokens !== null) uParts.push(`Cache Hit ${m.cachedTokens.toLocaleString()}${m.cacheHitPct !== null ? ` (${m.cacheHitPct}%)` : ''}`);
        if (m.cacheCreationTokens !== null) uParts.push(`Cache Write ${m.cacheCreationTokens.toLocaleString()}`);
        if (uParts.length) lines.push(`- **Token 统计**：${uParts.join(' · ')}`);
    }

    if (compareResult) {
        const causeNote = attribution?.primaryCause ? ` · 疑似元凶：${attribution.primaryCause.title}` : '';
        lines.push(`- **缓存前缀对比（vs #${compareResult.baseId}）**：${compareResult.verdict.title}（有效前缀一致度 ${compareResult.effectiveCacheRatio}%${causeNote}）`);
    }

    const alerts = (Array.isArray(diagHints) ? diagHints : []).filter(h => h && (h.level === 'danger' || h.level === 'warn')).slice(0, 2);
    if (alerts.length > 0) {
        lines.push(`- **自动体检提示**：${alerts.map(a => a.title).join('；')}`);
    }

    if (rec.serverTransformHints?.length) {
        lines.push(`- **后端转换提示**：${rec.serverTransformHints.join('；')}`);
    }

    if (rec.errorMessage) {
        const cleanErr = String(rec.errorMessage).replace(/\r?\n/g, ' ').slice(0, 320);
        lines.push(`- **报错原文**：\`${cleanErr}\``);
    }

    return lines.join('\n');
}
