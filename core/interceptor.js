/**
 * 零冲突旁路 fetch 拦截与内存环形记录器。
 *
 * 兼容性设计要点：
 * 1. manifest.json 中 loading_order = 1，安装在 window.fetch 链最底层（紧贴原生 fetch），
 *    位于 shujuku (loading_order=200) 和酒馆助手等脚本之下：
 *    - shujuku 零层接管取消的宿主原请求不会误进入记录；
 *    - shujuku 的 pristineFetch_ACU 只剥离自身标记，会完整经过本拦截器；
 *    - 酒馆助手/预设脚本改写后的最终请求体会被 100% 真实记录。
 * 2. 透传 (input, init) 原对象，不改写 headers/body，不剥离 Symbol 标记（完整保留
 *    Symbol.for('acu.internal-generation-fetch') 等），不吞掉 AbortError。
 * 3. 对 Response 仅使用 response.clone() 异步旁路读取，绝不阻塞或消耗调用方的响应流。
 */

import { classifyRequest, matchAiEndpoint } from './classify.js';
import { describeErrorStatus, formatTimingBadge, hasVisibleMainOutput } from './analytics.js';
import { createSseAccumulator, detectServerTransformHints, extractRequestInput, parseJsonResponse, splitInlineThinkBlocks } from './parser.js';
import { extractRequestSecrets, redactText, redactUrl, sanitizeHeaders, sanitizePayload } from './redact.js';
import { applyCustomRulesToRecord, normalizeCustomRules } from './rules.js';

export const INSPECTOR_MARKER = Symbol.for('norocos.st-traffic-inspector.fetch-wrapper');
export const DRY_RUN_ABORT_MARKER = Symbol.for('norocos.st-traffic-inspector.dry-run-abort');

/**
 * 捕获更完整的 JS 调用栈（临时放宽 V8 默认 10 帧限制，避免多层插件包装 fetch 时把 openai.js / script.js 截断）。
 * @param {number} [maxFrames]
 * @returns {string[]}
 */
function captureCallerStack(maxFrames = 24) {
    const prevLimit = Error.stackTraceLimit;
    try {
        if (typeof prevLimit === 'number' && prevLimit < maxFrames + 6) {
            Error.stackTraceLimit = maxFrames + 6;
        }
        return (new Error().stack || '')
            .split('\n')
            .slice(2, maxFrames + 2)
            .map(s => s.trim())
            .filter(Boolean);
    } finally {
        if (Error.stackTraceLimit !== prevLimit) {
            Error.stackTraceLimit = prevLimit;
        }
    }
}

/**
 * 读取 fetch 参数中的请求体字符串（尽量同步读取，不破坏原 Request）。
 * @param {RequestInfo | URL} input
 * @param {RequestInit | undefined} init
 * @returns {Promise<string>}
 */
async function readRequestBodyText(input, init) {
    try {
        if (init && init.body !== undefined && init.body !== null) {
            if (typeof init.body === 'string') return init.body;
            if (init.body instanceof URLSearchParams) return init.body.toString();
            if (typeof Response !== 'undefined') {
                return await new Response(init.body).text();
            }
            return '';
        }
        if (input && typeof input === 'object' && typeof input.clone === 'function') {
            return await input.clone().text();
        }
    } catch {
        // 忽略不可读的特殊 body
    }
    return '';
}

/**
 * 创建请求记录仓库与旁路拦截控制器。
 * @param {{
 *   maxRecords?: number,
 *   enabled?: boolean,
 *   customRules?: Array<any>,
 *   getContextSnapshot?: () => ({ worldInfoEntries?: Array<any>, promptReadyDigests?: Array<any> } | null),
 *   onDryRunCaptured?: (rec: any) => void,
 * }} [initialOptions]
 */
export function createTrafficStore(initialOptions = {}) {
    let enabled = initialOptions.enabled ?? true;
    let maxRecords = initialOptions.maxRecords ?? 50;
    let dryRunArmed = false;
    let customRules = normalizeCustomRules(initialOptions.customRules || []);
    const getContextSnapshot = typeof initialOptions.getContextSnapshot === 'function'
        ? initialOptions.getContextSnapshot
        : null;
    const onDryRunCaptured = typeof initialOptions.onDryRunCaptured === 'function'
        ? initialOptions.onDryRunCaptured
        : null;
    let seq = 0;
    let activeCaptureDepth = 0;

    /** @type {Array<any>} */
    const records = [];
    /** @type {Set<() => void>} */
    const listeners = new Set();

    const notify = () => {
        for (const fn of listeners) {
            try { fn(); } catch (err) { console.error('[ST-Traffic-Inspector] listener error:', err); }
        }
    };

    const addRecord = (rec) => {
        records.unshift(rec);
        while (records.length > maxRecords) {
            records.pop();
        }
        notify();
    };

    const updateRecord = (rec, patch) => {
        Object.assign(rec, patch);
        notify();
    };

    /**
     * 旁路消费克隆响应，绝不抛出未捕获异常。
     * @param {any} rec
     * @param {Response} clonedResp
     * @param {AbortSignal | null} [requestSignal]
     * @param {Iterable<string> | null} [requestSecrets]
     */
    async function consumeClonedResponse(rec, clonedResp, requestSignal = null, requestSecrets = null) {
        const contentType = String(clonedResp.headers?.get?.('content-type') || '');
        const hasSseType = /text\/event-stream/i.test(contentType);
        const hasJsonType = /application\/json/i.test(contentType);
        // 兼容 Luker ws-delivery 合并大小写 Content-Type（如 "application/json; charset=utf-8, image/png" 或 "text/event-stream; charset=utf-8, application/json"）
        const isBinaryType = /(?:^|,\s*)(?:(?:image|audio|video|binary)\/|application\/(?:octet-stream|zip|x-zip-compressed|pdf))/i.test(contentType);
        const isSse = !isBinaryType && (
            (hasSseType && !(hasJsonType && !clonedResp.ok)) ||
            (rec.stream && clonedResp.ok && !hasJsonType)
        );
        const isHttpAborted = clonedResp.status === 499;
        let sseAcc = null;
        let sseRawSample = '';
        let firstByteMs = null;
        let ttftMs = null;
        let firstContentMs = null;

        try {
            if (isSse && clonedResp.body && typeof clonedResp.body.getReader === 'function') {
                const reader = clonedResp.body.getReader();
                const decoder = new TextDecoder();
                sseAcc = createSseAccumulator();
                const MAX_RAW_SSE_CHARS = 120000;
                let lastNotify = 0;

                for (; ;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    const chunkAt = Date.now();
                    if (firstByteMs === null && value && value.byteLength > 0) {
                        firstByteMs = Math.max(0, chunkAt - rec.startedAt);
                    }
                    const textChunk = decoder.decode(value, { stream: true });
                    sseAcc.pushText(textChunk);
                    if (sseRawSample.length < MAX_RAW_SSE_CHARS) {
                        sseRawSample += textChunk.slice(0, MAX_RAW_SSE_CHARS - sseRawSample.length);
                    }
                    const snapNow = sseAcc.peek();
                    if (ttftMs === null && (snapNow.rawText.length > 0 || snapNow.reasoning.length > 0 || snapNow.toolCalls.length > 0)) {
                        ttftMs = Math.max(0, chunkAt - rec.startedAt);
                    }
                    if (firstContentMs === null && hasVisibleMainOutput(snapNow)) {
                        firstContentMs = Math.max(0, chunkAt - rec.startedAt);
                    }
                    if (snapNow.sawDone) {
                        reader.cancel().catch(() => {});
                        break;
                    }
                    const now = Date.now();
                    if (now - lastNotify > 250) {
                        lastNotify = now;
                        updateRecord(rec, {
                            durationMs: now - rec.startedAt,
                            firstByteMs,
                            ttftMs,
                            firstContentMs,
                            rawReply: redactText(snapNow.rawText, requestSecrets),
                            reasoning: redactText(snapNow.reasoning, requestSecrets),
                            toolCalls: sanitizePayload(snapNow.toolCalls, { secrets: requestSecrets }),
                            sseChunkCount: snapNow.chunkCount,
                        });
                    }
                }
                const tail = decoder.decode();
                if (tail) sseAcc.pushText(tail);

                const final = sseAcc.finish();
                const split = splitInlineThinkBlocks(final.rawText, final.reasoning);
                const finishedAt = Date.now();
                if (ttftMs === null && (final.rawText.length > 0 || final.reasoning.length > 0 || final.toolCalls.length > 0)) {
                    ttftMs = Math.max(0, finishedAt - rec.startedAt);
                }
                if (firstContentMs === null && hasVisibleMainOutput(final)) {
                    firstContentMs = Math.max(0, finishedAt - rec.startedAt);
                }

                updateRecord(rec, {
                    status: clonedResp.ok && !final.errorMessage ? 'success' : (isHttpAborted ? 'aborted' : 'error'),
                    httpStatus: clonedResp.status,
                    httpStatusText: clonedResp.statusText || '',
                    finishedAt,
                    durationMs: finishedAt - rec.startedAt,
                    firstByteMs,
                    ttftMs,
                    firstContentMs,
                    responseContentType: contentType,
                    rawReply: redactText(final.rawText, requestSecrets),
                    cleanReply: redactText(split.contentWithoutThink, requestSecrets),
                    reasoning: redactText(split.reasoning, requestSecrets),
                    toolCalls: sanitizePayload(final.toolCalls, { secrets: requestSecrets }),
                    usage: final.usage,
                    finishReason: final.finishReason,
                    errorMessage: redactText(final.errorMessage || (!clonedResp.ok ? `HTTP ${clonedResp.status} ${clonedResp.statusText}` : ''), requestSecrets),
                    rawResponsePreview: redactText(sseRawSample, requestSecrets),
                    sseChunkCount: final.chunkCount,
                });
                return;
            }

            // 非文本二进制响应保护（如图片/音频/压缩包，含 NovelAI x-zip-compressed 与 Luker 合并头），跳过 UTF-8 文本解码避免内存膨胀与乱码
            // 注意：clonedResp.body 是 resp.clone() 产生的 tee 分支，严禁 await cancel()（WHATWG Streams 规范下会等待主分支也结束而导致记录卡在 pending）
            if (isBinaryType) {
                try { clonedResp.body?.cancel?.().catch?.(() => {}); } catch { /* ignore */ }
                const finishedAt = Date.now();
                const summary = `[二进制响应已跳过：${contentType}]`;
                updateRecord(rec, {
                    status: clonedResp.ok ? 'success' : (isHttpAborted ? 'aborted' : 'error'),
                    httpStatus: clonedResp.status,
                    httpStatusText: clonedResp.statusText || '',
                    finishedAt,
                    durationMs: finishedAt - rec.startedAt,
                    responseContentType: contentType,
                    rawReply: clonedResp.ok ? summary : '',
                    cleanReply: clonedResp.ok ? summary : '',
                    reasoning: '',
                    toolCalls: [],
                    usage: null,
                    finishReason: '',
                    errorMessage: clonedResp.ok ? '' : `HTTP ${clonedResp.status} ${clonedResp.statusText}`,
                    rawResponsePreview: summary,
                });
                return;
            }

            // 非流式响应（或错误响应）
            const text = await clonedResp.text();
            const finishedAt = Date.now();
            let parsedJson = null;
            try {
                parsedJson = text ? JSON.parse(text) : null;
            } catch {
                parsedJson = null;
            }

            if (parsedJson && typeof parsedJson === 'object') {
                const parsed = parseJsonResponse(parsedJson, { ok: clonedResp.ok });
                const split = splitInlineThinkBlocks(parsed.rawText, parsed.reasoning);
                updateRecord(rec, {
                    status: clonedResp.ok && !parsed.errorMessage ? 'success' : (isHttpAborted ? 'aborted' : 'error'),
                    httpStatus: clonedResp.status,
                    httpStatusText: clonedResp.statusText || '',
                    finishedAt,
                    durationMs: finishedAt - rec.startedAt,
                    responseContentType: contentType,
                    rawReply: redactText(parsed.rawText, requestSecrets),
                    cleanReply: redactText(split.contentWithoutThink, requestSecrets),
                    reasoning: redactText(split.reasoning, requestSecrets),
                    toolCalls: sanitizePayload(parsed.toolCalls, { secrets: requestSecrets }),
                    usage: parsed.usage,
                    finishReason: parsed.finishReason,
                    errorMessage: redactText(parsed.errorMessage || (!clonedResp.ok ? `HTTP ${clonedResp.status} ${clonedResp.statusText}` : ''), requestSecrets),
                    rawResponsePreview: JSON.stringify(sanitizePayload(parsedJson, { secrets: requestSecrets }), null, 2),
                });
            } else {
                const safeText = redactText(text, requestSecrets);
                updateRecord(rec, {
                    status: clonedResp.ok ? 'success' : (isHttpAborted ? 'aborted' : 'error'),
                    httpStatus: clonedResp.status,
                    httpStatusText: clonedResp.statusText || '',
                    finishedAt,
                    durationMs: finishedAt - rec.startedAt,
                    responseContentType: contentType,
                    rawReply: clonedResp.ok ? safeText : '',
                    cleanReply: clonedResp.ok ? safeText : '',
                    reasoning: '',
                    toolCalls: [],
                    usage: null,
                    finishReason: '',
                    errorMessage: clonedResp.ok ? '' : (safeText || `HTTP ${clonedResp.status} ${clonedResp.statusText}`),
                    rawResponsePreview: safeText,
                });
            }
        } catch (err) {
            const finishedAt = Date.now();
            const errMsg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
            const isAbort = Boolean(
                err?.name === 'AbortError' ||
                requestSignal?.aborted ||
                /\babort(ed)?\b/i.test(errMsg),
            );
            const partialPatch = {};
            let completedBeforeAbort = false;
            if (sseAcc) {
                const partial = sseAcc.finish();
                const split = splitInlineThinkBlocks(partial.rawText, partial.reasoning);
                const hasOutput = Boolean(partial.rawText || partial.reasoning || partial.toolCalls.length > 0);
                // 兼容酒馆/双马尾/TRANS-AM 等在收完 [DONE] 或 finish_reason 后主动中止底层流释放连接
                if (isAbort && clonedResp.ok && !partial.errorMessage && (partial.sawDone || (partial.finishReason && hasOutput))) {
                    completedBeforeAbort = true;
                }
                Object.assign(partialPatch, {
                    firstByteMs,
                    ttftMs,
                    firstContentMs,
                    rawReply: redactText(partial.rawText, requestSecrets),
                    cleanReply: redactText(split.contentWithoutThink, requestSecrets),
                    reasoning: redactText(split.reasoning, requestSecrets),
                    toolCalls: sanitizePayload(partial.toolCalls, { secrets: requestSecrets }),
                    usage: partial.usage,
                    finishReason: partial.finishReason,
                    rawResponsePreview: redactText(sseRawSample, requestSecrets),
                    sseChunkCount: partial.chunkCount,
                });
            }
            const readErrPrefix = (sseAcc || rec.stream)
                ? (/premature close/i.test(errMsg) ? '流式连接中断 (上游提前断流)' : '流式连接中断')
                : '响应读取中断';
            updateRecord(rec, {
                ...partialPatch,
                status: completedBeforeAbort ? 'success' : (isAbort ? 'aborted' : 'error'),
                httpStatus: clonedResp.status,
                httpStatusText: clonedResp.statusText || '',
                responseContentType: contentType,
                finishedAt,
                durationMs: finishedAt - rec.startedAt,
                errorMessage: completedBeforeAbort ? '' : redactText(isAbort ? errMsg : `${readErrPrefix}: ${errMsg}`, requestSecrets),
            });
        }
    }

    /**
     * 在目标 window / globalThis（或同源酒馆助手脚本 iframe）上安装旁路 fetch 拦截器（幂等）。
     * @param {typeof globalThis} [targetHost]
     * @param {{ sourceHint?: string }} [installOpts]
     * @returns {() => void}
     */
    function install(targetHost = globalThis, installOpts = {}) {
        const currentFetch = targetHost.fetch;
        if (typeof currentFetch !== 'function') {
            throw new Error('fetch 不可用，无法安装请求透视镜');
        }
        if (currentFetch[INSPECTOR_MARKER]) {
            return () => {};
        }

        const originalFetch = currentFetch;
        const sourceHint = typeof installOpts?.sourceHint === 'string' ? installOpts.sourceHint : '';
        let disposed = false;

        // SillyTavern 的 Generate().onError 释放发送锁后会 rethrow AbortError；
        // 定向拦截仅带本插件私有 Symbol 的干跑中止错误，避免 DevTools 控制台留下多余未捕获红字。
        const onDryRunUnhandledRejection = (ev) => {
            if (ev?.reason && ev.reason[DRY_RUN_ABORT_MARKER]) {
                ev.preventDefault?.();
            }
        };
        if (typeof targetHost.addEventListener === 'function') {
            targetHost.addEventListener('unhandledrejection', onDryRunUnhandledRejection);
        }

        const wrappedFetch = function (input, init) {
            const receiver = this || targetHost;
            if (disposed || !enabled || activeCaptureDepth > 0) {
                return originalFetch.call(receiver, input, init);
            }

            let rawUrl = '';
            let method = 'GET';
            try {
                if (typeof input === 'string') rawUrl = input;
                else if (input instanceof URL) rawUrl = input.href;
                else if (input && typeof input === 'object' && 'url' in input) rawUrl = String(input.url);
                method = String(init?.method ?? (input && typeof input === 'object' ? input.method : undefined) ?? 'GET').toUpperCase();
            } catch {
                return originalFetch.call(receiver, input, init);
            }

            const matched = matchAiEndpoint(rawUrl, method);
            if (!matched.capture) {
                return originalFetch.call(receiver, input, init);
            }

            const startedAt = Date.now();
            const stack = captureCallerStack(24);

            const rawHeaders = init?.headers !== undefined
                ? init.headers
                : (input && typeof input === 'object' ? input.headers : undefined);
            const requestSecretSet = new Set(extractRequestSecrets({ url: rawUrl, headers: rawHeaders }));
            const reqHeaders = sanitizeHeaders(rawHeaders, requestSecretSet);

            // 在透传前克隆 body 读取任务（绝不修改原 input/init）
            const bodyReadPromise = readRequestBodyText(input, init);
            const shouldDryRun = dryRunArmed && (matched.kind === 'chat' || matched.kind === 'text');
            if (shouldDryRun) {
                dryRunArmed = false;
            }

            let contextSnapshot = null;
            if (getContextSnapshot && matched.transport === 'tavern-backend' && (matched.kind === 'chat' || matched.kind === 'text')) {
                try {
                    contextSnapshot = getContextSnapshot() || null;
                } catch {
                    contextSnapshot = null;
                }
            }

            const rec = {
                id: ++seq,
                startedAt,
                finishedAt: null,
                durationMs: 0,
                status: shouldDryRun ? 'dry-run' : 'pending',
                dryRun: shouldDryRun,
                httpStatus: null,
                httpStatusText: shouldDryRun ? 'Dry-Run Blocked (0 Token)' : '',
                method,
                url: redactUrl(rawUrl, requestSecretSet),
                transport: matched.transport,
                kind: matched.kind,
                sourceId: 'main',
                sourceLabel: '识别中',
                taskLabel: shouldDryRun ? '干跑预览中' : '请求中',
                categoryId: 'probe',
                categoryLabel: '探针/其他',
                badgeClass: 'stti-badge-main',
                model: '',
                stream: false,
                requestHeaders: reqHeaders,
                requestParams: {},
                messages: [],
                tools: [],
                totalInputChars: 0,
                customIncludeBody: '',
                customExcludeBody: '',
                serverTransformHints: [],
                rawRequestBody: null,
                rawReply: '',
                cleanReply: '',
                reasoning: '',
                toolCalls: [],
                usage: null,
                finishReason: '',
                errorMessage: '',
                rawResponsePreview: '',
                responseContentType: '',
                sseChunkCount: 0,
                firstByteMs: null,
                ttftMs: null,
                firstContentMs: null,
                callerStack: stack,
                contextSnapshot,
            };

            addRecord(rec);

            const finalizeRequestBody = bodyReadPromise.then((bodyText) => {
                if (!bodyText) return;
                let parsed = null;
                try {
                    parsed = JSON.parse(bodyText);
                } catch {
                    parsed = null;
                }
                if (parsed) {
                    for (const s of extractRequestSecrets({ parsedBody: parsed })) {
                        requestSecretSet.add(s);
                    }
                }
                const sanitized = parsed ? sanitizePayload(parsed, { secrets: requestSecretSet }) : null;
                const info = extractRequestInput(sanitized);
                const serverTransformHints = detectServerTransformHints(sanitized, matched.transport);
                const baseCls = classifyRequest({
                    url: rawUrl,
                    kind: matched.kind,
                    transport: matched.transport,
                    payload: sanitized,
                    init,
                    stack,
                    sourceHint,
                });
                const cls = customRules.length > 0
                    ? classifyRequest({
                        url: rawUrl,
                        kind: matched.kind,
                        transport: matched.transport,
                        payload: sanitized,
                        init,
                        stack,
                        sourceHint,
                        customRules,
                    })
                    : baseCls;
                const baseClassification = {
                    sourceId: baseCls.sourceId,
                    sourceLabel: baseCls.sourceLabel,
                    taskLabel: baseCls.taskLabel,
                    categoryId: baseCls.categoryId,
                    categoryLabel: baseCls.categoryLabel,
                    badgeClass: baseCls.badgeClass,
                };
                // 仅为主对话保留世界书/拼装快照，避免误挂到同期触发的后台记忆/静默插件请求上
                const keepSnapshot = baseCls.sourceId === 'main' && baseCls.categoryId === 'chat' ? rec.contextSnapshot : null;
                updateRecord(rec, {
                    ...cls,
                    _baseClassification: baseClassification,
                    contextSnapshot: keepSnapshot,
                    model: info.model,
                    stream: info.stream,
                    messages: info.messages,
                    tools: info.tools,
                    requestParams: info.params,
                    totalInputChars: info.totalInputChars,
                    customIncludeBody: info.customIncludeBody,
                    customExcludeBody: info.customExcludeBody,
                    serverTransformHints,
                    rawRequestBody: sanitized ?? redactText(bodyText, requestSecretSet),
                });
            }).catch(() => {});

            if (shouldDryRun) {
                return finalizeRequestBody.then(() => {
                    const finishedAt = Date.now();
                    updateRecord(rec, {
                        status: 'dry-run',
                        dryRun: true,
                        finishedAt,
                        durationMs: Math.max(0, finishedAt - startedAt),
                        rawResponsePreview: '[网络层干跑预览：已在发出上游请求前拦截中止，未产生任何网络发包与 Token 消耗]',
                    });
                    try { onDryRunCaptured?.(rec); } catch { /* ignore */ }
                    const msg = 'ST-Traffic-Inspector 干跑预览已拦截（未发往上游，0 Token 消耗）';
                    const abortErr = typeof DOMException !== 'undefined'
                        ? new DOMException(msg, 'AbortError')
                        : Object.assign(new Error(msg), { name: 'AbortError' });
                    try {
                        Object.defineProperty(abortErr, DRY_RUN_ABORT_MARKER, { value: true, enumerable: false });
                    } catch {
                        // 忽略不可扩展对象
                    }
                    throw abortErr;
                });
            }

            let fetchPromise;
            try {
                activeCaptureDepth += 1;
                fetchPromise = originalFetch.call(receiver, input, init);
            } catch (syncErr) {
                const finishedAt = Date.now();
                updateRecord(rec, {
                    status: 'error',
                    finishedAt,
                    durationMs: finishedAt - startedAt,
                    errorMessage: redactText(syncErr instanceof Error ? syncErr.message : String(syncErr), requestSecretSet),
                });
                throw syncErr;
            } finally {
                activeCaptureDepth = Math.max(0, activeCaptureDepth - 1);
            }

            const requestSignal = init?.signal ?? (input && typeof input === 'object' ? input.signal : null);

            return fetchPromise.then(
                (response) => {
                    try {
                        if (response && typeof response.clone === 'function') {
                            const cloned = response.clone();
                            void consumeClonedResponse(rec, cloned, requestSignal, requestSecretSet);
                        }
                    } catch (cloneErr) {
                        console.warn('[ST-Traffic-Inspector] clone response failed:', cloneErr);
                    }
                    return response;
                },
                (err) => {
                    const finishedAt = Date.now();
                    const isAbort = err?.name === 'AbortError' || err?.code === 'ACU_HOST_GENERATION_INTERCEPTED';
                    updateRecord(rec, {
                        status: isAbort ? 'aborted' : 'error',
                        finishedAt,
                        durationMs: finishedAt - startedAt,
                        errorMessage: redactText(err instanceof Error ? `${err.name}: ${err.message}` : String(err), requestSecretSet),
                    });
                    throw err;
                },
            );
        };

        Object.defineProperty(wrappedFetch, INSPECTOR_MARKER, {
            value: { original: originalFetch },
            enumerable: false,
        });

        targetHost.fetch = wrappedFetch;

        return () => {
            disposed = true;
            if (typeof targetHost.removeEventListener === 'function') {
                targetHost.removeEventListener('unhandledrejection', onDryRunUnhandledRejection);
            }
            if (targetHost.fetch === wrappedFetch) {
                targetHost.fetch = originalFetch;
            }
        };
    }

    /**
     * 导出脱敏后的完整 JSON 数据（抹除密钥与账密，保留目标域名以便透明核查第三方请求）。
     * @param {Array<any>} [subset]
     */
    function buildSafeExportJson(subset = records) {
        const safeItems = subset.map(r => ({
            id: r.id,
            time: new Date(r.startedAt).toISOString(),
            durationMs: r.durationMs,
            firstByteMs: r.firstByteMs ?? undefined,
            ttftMs: r.ttftMs ?? undefined,
            firstContentMs: r.firstContentMs ?? undefined,
            status: r.status,
            dryRun: r.dryRun || undefined,
            httpStatus: r.httpStatus,
            transport: r.transport,
            categoryId: r.categoryId,
            category: r.categoryLabel,
            source: r.sourceLabel,
            task: r.taskLabel,
            model: r.model,
            stream: r.stream,
            url: r.url,
            usage: r.usage,
            finishReason: r.finishReason,
            totalInputChars: r.totalInputChars,
            requestParams: sanitizePayload(r.requestParams),
            customIncludeBody: r.customIncludeBody || undefined,
            customExcludeBody: r.customExcludeBody || undefined,
            serverTransformHints: r.serverTransformHints?.length ? r.serverTransformHints : undefined,
            contextSnapshot: r.contextSnapshot || undefined,
            requestHeaders: r.requestHeaders,
            messages: r.messages,
            tools: r.tools,
            reasoning: r.reasoning,
            rawReply: r.rawReply,
            toolCalls: r.toolCalls,
            errorMessage: r.errorMessage,
            callerStack: r.callerStack,
        }));
        return JSON.stringify({
            exportedAt: new Date().toISOString(),
            exporter: 'ST-Traffic-Inspector (NorocosA)',
            redacted: true,
            count: safeItems.length,
            records: safeItems,
        }, null, 2);
    }

    /**
     * 导出人类可读的脱敏 Markdown 排查报告。
     * @param {Array<any>} [subset]
     */
    function buildSafeExportMarkdown(subset = records) {
        const lines = [
            `# SillyTavern 请求透视镜脱敏报告`,
            `- 导出时间：${new Date().toLocaleString()}`,
            `- 记录总数：${subset.length} 条（已自动脱敏 API Key / Token / 密码，目标域名保持透明可见）`,
            '',
        ];

        for (const r of subset) {
            const u = r.usage
                ? (r.usage.completionTokens !== undefined
                    ? `输入 ${r.usage.promptTokens ?? '?'} / 输出 ${r.usage.completionTokens}`
                    : `输入 ${r.usage.promptTokens ?? r.usage.totalTokens ?? '?'} Token`)
                : `输入约 ${r.totalInputChars} 字符 / 输出 ${r.rawReply.length} 字符`;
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
            if (r.serverTransformHints?.length) {
                lines.push(`- 后端二次转换提示：${r.serverTransformHints.join('；')}`);
            }
            if (r.errorMessage) {
                lines.push('', '### 报错信息', '```text', r.errorMessage, '```');
            }
            if (r.reasoning) {
                lines.push('', '### 思考过程 (Reasoning / Think)', '```text', r.reasoning, '```');
            }
            if (r.rawReply) {
                lines.push('', '### 原始未美化回复', '```text', r.rawReply, '```');
            }
            if (r.toolCalls?.length) {
                lines.push('', '### 工具调用 (Tool Calls)', '```json', JSON.stringify(r.toolCalls, null, 2), '```');
            }
            lines.push('', `### 完整输入消息 (${r.messages.length} 条)`);
            for (const m of r.messages) {
                lines.push(`#### [${m.index}] ${m.role}${m.name ? ` (${m.name})` : ''} — ${m.chars} 字符`);
                lines.push('```text', m.content, '```');
                if (m.toolCalls?.length) {
                    lines.push('```json', JSON.stringify(m.toolCalls, null, 2), '```');
                }
            }
            lines.push('', '---', '');
        }
        return lines.join('\n');
    }

    return {
        install,
        getRecords: () => records,
        clear: () => { records.length = 0; notify(); },
        subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
        isEnabled: () => enabled,
        setEnabled: (v) => { enabled = Boolean(v); notify(); },
        isDryRunArmed: () => dryRunArmed,
        setDryRunArmed: (v) => { dryRunArmed = Boolean(v); notify(); },
        getCustomRules: () => customRules.map(r => ({ ...r })),
        setCustomRules: (nextRules) => {
            customRules = normalizeCustomRules(nextRules);
            for (const rec of records) {
                applyCustomRulesToRecord(rec, customRules);
            }
            notify();
        },
        getMaxRecords: () => maxRecords,
        setMaxRecords: (n) => {
            const parsed = Number(n);
            if (Number.isFinite(parsed) && parsed >= 5 && parsed <= 500) {
                maxRecords = Math.floor(parsed);
                while (records.length > maxRecords) records.pop();
                notify();
            }
        },
        buildSafeExportJson,
        buildSafeExportMarkdown,
    };
}
