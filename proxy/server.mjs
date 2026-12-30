/**
 * ST-Traffic-Inspector 方案 B：零依赖独立本地 HTTP 观测反代网关
 * 适用客户端：SillyTavern、Luker、TauriTavern、RisuAI、手机局域网客户端及任意 OpenAI / Gemini / Messages 客户端。
 *
 * 启动方式：
 *   node proxy/server.mjs
 *   node proxy/server.mjs --port 18090 --host 0.0.0.0 --upstream https://your-api.example/v1
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { classifyRequest } from '../core/classify.js';
import { describeErrorStatus, formatTimingBadge, hasVisibleMainOutput } from '../core/analytics.js';
import { createSseAccumulator, extractRequestInput, parseJsonResponse, splitInlineThinkBlocks } from '../core/parser.js';
import { extractRequestSecrets, redactText, redactUrl, sanitizeHeaders, sanitizePayload } from '../core/redact.js';
import { applyCustomRulesToRecord, normalizeCustomRules } from '../core/rules.js';
import { classifyProxyTarget, resolveUpstreamUrl } from './router.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_DIR = path.join(__dirname, 'web');
const CORE_DIR = path.join(__dirname, '..', 'core');
const VIEWER_DIR = path.join(__dirname, '..', 'viewer');
const SHARED_CORE_WHITELIST = new Set(['analytics.js', 'render-shared.js', 'rules.js']);

const HOP_BY_HOP_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'host',
    'content-length',
    'accept-encoding',
    'x-stti-token',
]);

function setCorsHeaders(req, res) {
    const reqOrigin = req.headers.origin || '*';
    const reqHeaders = req.headers['access-control-request-headers'] || 'Content-Type, Authorization, x-api-key, x-goog-api-key, anthropic-version, x-stti-token';
    res.setHeader('Access-Control-Allow-Origin', reqOrigin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', reqHeaders);
    res.setHeader('Access-Control-Max-Age', '86400');
}

function readBodyBuffer(req, maxBytes = 64 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
                reject(new Error(`请求体超过上限 (${Math.round(maxBytes / 1024 / 1024)} MB)`));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

function getLanIpv4Addresses() {
    const list = [];
    const ifaces = os.networkInterfaces();
    for (const entries of Object.values(ifaces)) {
        for (const info of entries || []) {
            if (info && info.family === 'IPv4' && !info.internal) {
                list.push(info.address);
            }
        }
    }
    return list;
}

function formatIsoDateLocal(ts = Date.now()) {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function buildExportJson(records) {
    return JSON.stringify({
        exportedAt: new Date().toISOString(),
        exporter: 'ST-Traffic-Inspector Local Reverse Proxy (NorocosA)',
        wireLevel: 'final-upstream-wire',
        redacted: true,
        count: records.length,
        records,
    }, null, 2);
}

function buildExportMarkdown(records) {
    const lines = [
        '# 请求透视镜 · 本地反代最终上游报文脱敏报告',
        `- 导出时间：${new Date().toLocaleString()}`,
        `- 捕获层级：本地 HTTP 反代（100% 最终发往上游的真实报文，已自动脱敏密钥，目标域名保持透明可见）`,
        `- 记录总数：${records.length} 条`,
        '',
    ];
    for (const r of records) {
        const u = r.usage
            ? (r.usage.completionTokens !== undefined
                ? `输入 ${r.usage.promptTokens ?? '?'} / 输出 ${r.usage.completionTokens}`
                : `输入 ${r.usage.promptTokens ?? r.usage.totalTokens ?? '?'} Token`)
            : `输入约 ${r.totalInputChars} 字符 / 输出 ${(r.rawReply || '').length} 字符`;
        const timingExtra = formatTimingBadge(r);
        const statusText = r.status === 'error' ? describeErrorStatus(r).headerSuffix : (r.httpStatus ?? '-');
        lines.push(`## #${r.id} [${r.categoryLabel || '其他'} · ${r.sourceLabel} · ${r.taskLabel}] ${r.model || '(未指定模型)'}`);
        lines.push(`- 时间：${new Date(r.startedAt).toLocaleTimeString()} | 耗时：${(r.durationMs / 1000).toFixed(2)}s${timingExtra ? ` (${timingExtra})` : ''} | 状态：${r.status} (${statusText})`);
        lines.push(`- 真实上游：\`${r.url}\` | 流式：${r.stream ? '是' : '否'} | 路由模式：${r.routeMode}`);
        lines.push(`- 规模：${u}`);
        if (r.errorMessage) lines.push('', '### 上游报错原文', '```text', r.errorMessage, '```');
        if (r.reasoning) lines.push('', '### 思考过程 (Reasoning / Think)', '```text', r.reasoning, '```');
        if (r.rawReply) lines.push('', '### 原始未美化回复', '```text', r.rawReply, '```');
        if (r.toolCalls?.length) lines.push('', '### 工具调用 (Tool Calls)', '```json', JSON.stringify(r.toolCalls, null, 2), '```');
        lines.push('', `### 完整最终输入消息 (${(r.messages || []).length} 条)`);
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
 * 创建本地 HTTP 观测反代网关实例（可单独在自动化测试或 CLI 中启动）。
 * @param {{
 *   host?: string,
 *   port?: number,
 *   defaultUpstream?: string,
 *   maxRecords?: number,
 *   persist?: boolean,
 *   logsDir?: string,
 *   token?: string,
 *   upstreamFetch?: typeof fetch,
 * }} [options]
 */
export function createProxyServer(options = {}) {
    const config = {
        host: options.host ?? '127.0.0.1',
        port: options.port ?? 18090,
        defaultUpstream: options.defaultUpstream ?? '',
        maxRecords: options.maxRecords ?? 100,
        enabled: true,
        persist: options.persist ?? true,
        logsDir: options.logsDir ?? path.join(__dirname, 'logs'),
        token: options.token ?? '',
        customRules: normalizeCustomRules(options.customRules || []),
    };

    const doFetch = options.upstreamFetch ?? globalThis.fetch;
    let seq = 0;
    /** @type {Array<any>} */
    const records = [];
    /** @type {Set<http.ServerResponse>} */
    const sseClients = new Set();

    // 启动时从当日脱敏日志恢复历史记录（如启用了落盘）
    function loadPersistedRecords() {
        if (!config.persist) return;
        try {
            const file = path.join(config.logsDir, `traffic_${formatIsoDateLocal()}.jsonl`);
            if (!fs.existsSync(file)) return;
            const raw = fs.readFileSync(file, 'utf8').trim();
            if (!raw) return;
            const lines = raw.split(/\r?\n/).slice(-config.maxRecords);
            for (const line of lines) {
                if (!line.trim()) continue;
                try {
                    const rec = JSON.parse(line);
                    if (rec && typeof rec === 'object') {
                        seq = Math.max(seq, Number(rec.id) || 0);
                        records.unshift(rec);
                    }
                } catch {
                    // 忽略损坏单行
                }
            }
            while (records.length > config.maxRecords) records.pop();
        } catch (err) {
            console.warn('[STTI-Proxy] 读取历史日志失败:', err.message);
        }
    }

    function appendPersistedRecord(rec) {
        if (!config.persist) return;
        try {
            fs.mkdirSync(config.logsDir, { recursive: true });
            const file = path.join(config.logsDir, `traffic_${formatIsoDateLocal(rec.startedAt)}.jsonl`);
            fs.appendFile(file, `${JSON.stringify(rec)}\n`, 'utf8', (err) => {
                if (err) console.warn('[STTI-Proxy] 写入脱敏日志失败:', err.message);
            });
        } catch (err) {
            console.warn('[STTI-Proxy] 创建日志目录失败:', err.message);
        }
    }

    loadPersistedRecords();

    function broadcast(event, data) {
        if (sseClients.size === 0) return;
        const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const client of [...sseClients]) {
            try {
                client.write(chunk);
            } catch {
                sseClients.delete(client);
            }
        }
    }

    function checkInspectorAuth(req, urlObj) {
        if (!config.token) return true;
        const headerToken = req.headers['x-stti-token'];
        const queryToken = urlObj.searchParams.get('token');
        return headerToken === config.token || queryToken === config.token;
    }

    function sendJson(res, status, obj) {
        const body = JSON.stringify(obj);
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(body);
    }

    function serveStaticFile(res, filename, contentType) {
        const filePath = path.join(WEB_DIR, filename);
        if (!fs.existsSync(filePath)) {
            res.statusCode = 404;
            res.end('Not Found');
            return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'no-cache');
        fs.createReadStream(filePath).pipe(res);
    }

    function getDisplayAddresses(boundPort) {
        const lanIps = config.host === '0.0.0.0' || config.host === '::' ? getLanIpv4Addresses() : [];
        return {
            local: `http://127.0.0.1:${boundPort}`,
            lan: lanIps.map(ip => `http://${ip}:${boundPort}`),
        };
    }

    /**
     * 处理审查面板页面与管理 API（/、/inspector/*）
     */
    async function handleInspectorRoute(req, res, urlObj) {
        const p = urlObj.pathname;
        if (p === '/' || p === '/inspector' || p === '/inspector/') {
            serveStaticFile(res, 'index.html', 'text/html; charset=utf-8');
            return;
        }
        if (p === '/inspector/app.js') {
            serveStaticFile(res, 'app.js', 'application/javascript; charset=utf-8');
            return;
        }
        if (p === '/inspector/style.css') {
            serveStaticFile(res, 'style.css', 'text/css; charset=utf-8');
            return;
        }
        if (p.startsWith('/inspector/core/')) {
            const filename = p.slice('/inspector/core/'.length);
            if (!SHARED_CORE_WHITELIST.has(filename)) {
                res.statusCode = 404;
                res.end('Not Found');
                return;
            }
            const coreFile = path.join(CORE_DIR, filename);
            if (!fs.existsSync(coreFile)) {
                res.statusCode = 404;
                res.end('Not Found');
                return;
            }
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache');
            fs.createReadStream(coreFile).pipe(res);
            return;
        }
        if (p === '/viewer' || p === '/viewer/' || p.startsWith('/viewer/')) {
            const rel = p === '/viewer' || p === '/viewer/' ? 'index.html' : p.slice('/viewer/'.length);
            const viewerMap = {
                'index.html': 'text/html; charset=utf-8',
                'app.js': 'application/javascript; charset=utf-8',
                'style.css': 'text/css; charset=utf-8',
            };
            if (!(rel in viewerMap)) {
                res.statusCode = 404;
                res.end('Not Found');
                return;
            }
            const viewerFile = path.join(VIEWER_DIR, rel);
            if (!fs.existsSync(viewerFile)) {
                res.statusCode = 404;
                res.end('Not Found');
                return;
            }
            res.statusCode = 200;
            res.setHeader('Content-Type', viewerMap[rel]);
            res.setHeader('Cache-Control', 'no-cache');
            fs.createReadStream(viewerFile).pipe(res);
            return;
        }
        if (p.startsWith('/core/')) {
            const filename = p.slice('/core/'.length);
            if (!SHARED_CORE_WHITELIST.has(filename)) {
                res.statusCode = 404;
                res.end('Not Found');
                return;
            }
            const coreFile = path.join(CORE_DIR, filename);
            if (!fs.existsSync(coreFile)) {
                res.statusCode = 404;
                res.end('Not Found');
                return;
            }
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache');
            fs.createReadStream(coreFile).pipe(res);
            return;
        }
        if (p === '/favicon.ico' || p === '/inspector/favicon.ico') {
            res.statusCode = 204;
            res.end();
            return;
        }

        if (!checkInspectorAuth(req, urlObj)) {
            sendJson(res, 401, { error: 'Unauthorized: invalid token' });
            return;
        }

        const boundPort = server.address()?.port ?? config.port;

        if (p === '/inspector/api/state' && req.method === 'GET') {
            sendJson(res, 200, {
                config: {
                    host: config.host,
                    port: boundPort,
                    defaultUpstream: config.defaultUpstream,
                    maxRecords: config.maxRecords,
                    enabled: config.enabled,
                    persist: config.persist,
                    tokenProtected: Boolean(config.token),
                    customRules: config.customRules,
                },
                addresses: getDisplayAddresses(boundPort),
                records,
            });
            return;
        }

        if (p === '/inspector/api/config' && req.method === 'POST') {
            try {
                const buf = await readBodyBuffer(req, 1024 * 1024);
                const body = JSON.parse(buf.toString('utf8') || '{}');
                if (typeof body.defaultUpstream === 'string') {
                    config.defaultUpstream = body.defaultUpstream.trim();
                }
                if (typeof body.enabled === 'boolean') {
                    config.enabled = body.enabled;
                }
                if (typeof body.persist === 'boolean') {
                    config.persist = body.persist;
                }
                if (Number.isFinite(Number(body.maxRecords))) {
                    config.maxRecords = Math.max(10, Math.min(500, Math.floor(Number(body.maxRecords))));
                    while (records.length > config.maxRecords) records.pop();
                }
                if (Array.isArray(body.customRules)) {
                    config.customRules = normalizeCustomRules(body.customRules);
                    for (const r of records) {
                        applyCustomRulesToRecord(r, config.customRules);
                    }
                }
                broadcast('config', {
                    defaultUpstream: config.defaultUpstream,
                    enabled: config.enabled,
                    persist: config.persist,
                    maxRecords: config.maxRecords,
                    customRules: config.customRules,
                });
                sendJson(res, 200, { ok: true, config });
            } catch (err) {
                sendJson(res, 400, { error: err.message });
            }
            return;
        }

        if (p === '/inspector/api/clear' && req.method === 'POST') {
            records.length = 0;
            broadcast('clear', {});
            sendJson(res, 200, { ok: true });
            return;
        }

        if (p === '/inspector/api/export' && req.method === 'GET') {
            const format = urlObj.searchParams.get('format') || 'json';
            const idParam = urlObj.searchParams.get('id');
            const subset = idParam ? records.filter(r => String(r.id) === idParam) : records;
            const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            if (format === 'md' || format === 'markdown') {
                res.statusCode = 200;
                res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
                res.setHeader('Content-Disposition', `attachment; filename="stti-proxy-safe-${ts}.md"`);
                res.end(buildExportMarkdown(subset));
            } else {
                res.statusCode = 200;
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.setHeader('Content-Disposition', `attachment; filename="stti-proxy-safe-${ts}.json"`);
                res.end(buildExportJson(subset));
            }
            return;
        }

        if (p === '/inspector/events' && req.method === 'GET') {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                Connection: 'keep-alive',
            });
            res.write(': connected\n\n');
            sseClients.add(res);
            req.on('close', () => sseClients.delete(res));
            return;
        }

        sendJson(res, 404, { error: 'Inspector endpoint not found' });
    }

    /**
     * 核心反向代理透传 + 实时旁路解析记录
     */
    async function handleProxyForward(req, res) {
        const resolved = resolveUpstreamUrl(req.url || '/', config.defaultUpstream);
        if (!resolved.ok) {
            sendJson(res, resolved.status, { error: { message: resolved.error } });
            return;
        }

        const method = String(req.method || 'GET').toUpperCase();
        const hasBody = !['GET', 'HEAD'].includes(method);
        let rawBodyBuf = null;
        if (hasBody) {
            try {
                rawBodyBuf = await readBodyBuffer(req);
            } catch (err) {
                sendJson(res, 413, { error: { message: err.message } });
                return;
            }
        }

        // 构造转发请求头（剥离 hop-by-hop 头，让上游完整收到鉴权与业务头）
        const forwardHeaders = {};
        for (const [k, v] of Object.entries(req.headers)) {
            if (v === undefined) continue;
            if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
            forwardHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
        }

        const targetCheck = classifyProxyTarget(resolved.targetUrl, method);
        const shouldCapture = config.enabled && targetCheck.record;

        let rec = null;
        let requestSecrets = [];
        if (shouldCapture) {
            const startedAt = Date.now();
            const bodyText = rawBodyBuf ? rawBodyBuf.toString('utf8') : '';
            let parsedBody = null;
            try {
                parsedBody = bodyText ? JSON.parse(bodyText) : null;
            } catch {
                parsedBody = null;
            }
            requestSecrets = extractRequestSecrets({
                url: resolved.targetUrl,
                headers: forwardHeaders,
                parsedBody,
            });
            const sanitizedBody = parsedBody ? sanitizePayload(parsedBody, { secrets: requestSecrets }) : null;
            const info = extractRequestInput(sanitizedBody);
            const cls = classifyRequest({
                url: resolved.targetUrl,
                kind: targetCheck.kind,
                transport: 'direct-external',
                payload: sanitizedBody,
                init: {},
                stack: [],
                customRules: config.customRules,
            });

            // 反代视角下，补充客户端标识（User-Agent）便于区分 SillyTavern / Luker / TauriTavern / 手机端
            const ua = String(req.headers['user-agent'] || '');
            let clientHint = '未知客户端';
            if (/Tauri/i.test(ua)) clientHint = 'TauriTavern';
            else if (/Luker/i.test(ua)) clientHint = 'Luker';
            else if (/node|undici|SillyTavern/i.test(ua)) clientHint = 'SillyTavern 后端';
            else if (/Mozilla|Chrome|Safari|AppleWebKit/i.test(ua)) clientHint = '浏览器 / WebView';

            // 对于 Gemini 原生 URL（/models/{model}:streamGenerateContent），若 body 无 model 字段则从路径补全
            let modelName = info.model;
            if (!modelName) {
                const mMatch = resolved.targetUrl.match(/\/models\/([^/:?]+)/i);
                if (mMatch) modelName = decodeURIComponent(mMatch[1]);
            }
            const isStreamReq = info.stream || /:streamGenerateContent/i.test(resolved.targetUrl);

            rec = {
                id: ++seq,
                startedAt,
                finishedAt: null,
                durationMs: 0,
                status: 'pending',
                httpStatus: null,
                httpStatusText: '',
                method,
                url: redactUrl(resolved.targetUrl, requestSecrets),
                routeMode: resolved.mode,
                transport: 'local-reverse-proxy',
                clientHint,
                kind: targetCheck.kind,
                ...cls,
                model: modelName,
                stream: isStreamReq,
                requestHeaders: sanitizeHeaders(forwardHeaders, requestSecrets),
                requestParams: info.params,
                messages: info.messages,
                tools: info.tools,
                totalInputChars: info.totalInputChars,
                rawRequestBody: sanitizedBody ?? redactText(bodyText, requestSecrets),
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
                responseHeaders: {},
            };

            records.unshift(rec);
            while (records.length > config.maxRecords) records.pop();
            broadcast('record', rec);
        }

        const abortController = new AbortController();
        req.on('aborted', () => abortController.abort());

        let upstreamRes;
        try {
            upstreamRes = await doFetch(resolved.targetUrl, {
                method,
                headers: forwardHeaders,
                body: hasBody && rawBodyBuf ? rawBodyBuf : undefined,
                signal: abortController.signal,
            });
        } catch (err) {
            const finishedAt = Date.now();
            const isAbort = err?.name === 'AbortError';
            if (rec) {
                rec.status = isAbort ? 'aborted' : 'error';
                rec.finishedAt = finishedAt;
                rec.durationMs = finishedAt - rec.startedAt;
                rec.errorMessage = redactText(`上游连接失败: ${err instanceof Error ? err.message : String(err)}`, requestSecrets);
                broadcast('record', rec);
                appendPersistedRecord(rec);
            }
            if (!res.headersSent) {
                sendJson(res, 502, { error: { message: `本地反代连接上游失败: ${err instanceof Error ? err.message : String(err)}` } });
            } else {
                res.end();
            }
            return;
        }

        // 回写状态码与安全的响应头（保留 content-type，移除 hop-by-hop 与压缩编码头）
        res.statusCode = upstreamRes.status;
        const respHeadersSanitized = {};
        upstreamRes.headers.forEach((value, key) => {
            const lower = key.toLowerCase();
            respHeadersSanitized[key] = value;
            if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'content-encoding' || lower.startsWith('access-control-')) {
                return;
            }
            try {
                res.setHeader(key, value);
            } catch {
                // 忽略非法响应头
            }
        });

        const contentType = String(upstreamRes.headers.get('content-type') || '');
        const hasSseType = /text\/event-stream/i.test(contentType);
        const hasJsonType = /application\/json/i.test(contentType);
        const isBinaryType = /(?:^|,\s*)(?:(?:image|audio|video|binary)\/|application\/(?:octet-stream|zip|x-zip-compressed|pdf))/i.test(contentType);
        const isSse = !isBinaryType && (
            (hasSseType && !(hasJsonType && !upstreamRes.ok)) ||
            Boolean(rec?.stream && upstreamRes.ok && !hasJsonType)
        );
        const isHttpAborted = upstreamRes.status === 499;

        // 无 body 响应
        if (!upstreamRes.body) {
            res.end();
            if (rec) {
                rec.status = upstreamRes.ok ? 'success' : (isHttpAborted ? 'aborted' : 'error');
                rec.httpStatus = upstreamRes.status;
                rec.httpStatusText = upstreamRes.statusText || '';
                rec.finishedAt = Date.now();
                rec.durationMs = rec.finishedAt - rec.startedAt;
                rec.responseContentType = contentType;
                rec.responseHeaders = sanitizeHeaders(respHeadersSanitized, requestSecrets);
                broadcast('record', rec);
                appendPersistedRecord(rec);
            }
            return;
        }

        // 零延迟流式逐块转发 + 同步旁路解析（对图片/音频/压缩包等二进制响应仅原样透传字节，不解码为 UTF-8 防内存膨胀）
        const reader = upstreamRes.body.getReader();
        const decoder = isBinaryType ? null : new TextDecoder();
        const sseAcc = isSse && rec ? createSseAccumulator() : null;
        let rawTextBuf = '';
        let binaryByteCount = 0;
        const MAX_RAW_CHARS = isSse ? 250000 : 4 * 1024 * 1024;
        let lastBroadcast = 0;

        try {
            for (; ;) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunkAt = Date.now();
                const chunkBuf = Buffer.from(value);
                if (!res.writableEnded) {
                    res.write(chunkBuf);
                }

                if (rec) {
                    if (rec.firstByteMs === null && chunkBuf.length > 0) {
                        rec.firstByteMs = Math.max(0, chunkAt - rec.startedAt);
                    }
                    if (isBinaryType) {
                        binaryByteCount += chunkBuf.length;
                        continue;
                    }
                    const textChunk = decoder.decode(value, { stream: true });
                    if (sseAcc) {
                        sseAcc.pushText(textChunk);
                        const snap = sseAcc.peek();
                        if (rec.ttftMs === null && (snap.rawText.length > 0 || snap.reasoning.length > 0 || snap.toolCalls.length > 0)) {
                            rec.ttftMs = Math.max(0, chunkAt - rec.startedAt);
                        }
                        if (rec.firstContentMs === null && hasVisibleMainOutput(snap)) {
                            rec.firstContentMs = Math.max(0, chunkAt - rec.startedAt);
                        }
                        if (chunkAt - lastBroadcast > 280) {
                            lastBroadcast = chunkAt;
                            rec.durationMs = chunkAt - rec.startedAt;
                            rec.rawReply = redactText(snap.rawText, requestSecrets);
                            rec.reasoning = redactText(snap.reasoning, requestSecrets);
                            rec.toolCalls = sanitizePayload(snap.toolCalls, { secrets: requestSecrets });
                            rec.sseChunkCount = snap.chunkCount;
                            broadcast('record', rec);
                        }
                    }
                    if (rawTextBuf.length < MAX_RAW_CHARS) {
                        rawTextBuf += textChunk.slice(0, MAX_RAW_CHARS - rawTextBuf.length);
                    }
                }
            }
            if (!res.writableEnded) res.end();
        } catch (streamErr) {
            if (!res.writableEnded) res.end();
            if (rec) {
                const finishedAt = Date.now();
                const isAbort = streamErr?.name === 'AbortError' || abortController.signal.aborted;
                let completedBeforeAbort = false;
                if (sseAcc) {
                    const partial = sseAcc.finish();
                    const split = splitInlineThinkBlocks(partial.rawText, partial.reasoning);
                    const hasOutput = Boolean(partial.rawText || partial.reasoning || partial.toolCalls.length > 0);
                    if (isAbort && upstreamRes.ok && !partial.errorMessage && (partial.sawDone || (partial.finishReason && hasOutput))) {
                        completedBeforeAbort = true;
                    }
                    rec.rawReply = redactText(partial.rawText, requestSecrets);
                    rec.cleanReply = redactText(split.contentWithoutThink, requestSecrets);
                    rec.reasoning = redactText(split.reasoning, requestSecrets);
                    rec.toolCalls = sanitizePayload(partial.toolCalls, { secrets: requestSecrets });
                    rec.usage = partial.usage;
                    rec.finishReason = partial.finishReason;
                    rec.rawResponsePreview = redactText(rawTextBuf, requestSecrets);
                    rec.sseChunkCount = partial.chunkCount;
                }
                rec.status = completedBeforeAbort ? 'success' : (isAbort ? 'aborted' : 'error');
                rec.httpStatus = upstreamRes.status;
                rec.httpStatusText = upstreamRes.statusText || '';
                rec.finishedAt = finishedAt;
                rec.durationMs = finishedAt - rec.startedAt;
                rec.responseContentType = contentType;
                rec.responseHeaders = sanitizeHeaders(respHeadersSanitized, requestSecrets);
                rec.errorMessage = completedBeforeAbort ? '' : redactText(`流式传输中断: ${streamErr instanceof Error ? streamErr.message : String(streamErr)}`, requestSecrets);
                broadcast('record', rec);
                appendPersistedRecord(rec);
            }
            return;
        }

        if (!rec) return;

        const tail = decoder ? decoder.decode() : '';
        if (tail) {
            if (sseAcc) sseAcc.pushText(tail);
            if (rawTextBuf.length < MAX_RAW_CHARS) rawTextBuf += tail;
        }

        const finishedAt = Date.now();
        rec.httpStatus = upstreamRes.status;
        rec.httpStatusText = upstreamRes.statusText || '';
        rec.finishedAt = finishedAt;
        rec.durationMs = finishedAt - rec.startedAt;
        rec.responseContentType = contentType;
        rec.responseHeaders = sanitizeHeaders(respHeadersSanitized, requestSecrets);

        if (isBinaryType) {
            const kb = (binaryByteCount / 1024).toFixed(1);
            const summary = `[二进制响应已原样透传：${contentType}，共 ${kb} KB]`;
            rec.status = upstreamRes.ok ? 'success' : (isHttpAborted ? 'aborted' : 'error');
            rec.rawReply = upstreamRes.ok ? summary : '';
            rec.cleanReply = upstreamRes.ok ? summary : '';
            rec.errorMessage = upstreamRes.ok ? '' : `HTTP ${upstreamRes.status} ${upstreamRes.statusText}`;
            rec.rawResponsePreview = summary;
        } else if (sseAcc) {
            const final = sseAcc.finish();
            const split = splitInlineThinkBlocks(final.rawText, final.reasoning);
            if (rec.ttftMs === null && (final.rawText.length > 0 || final.reasoning.length > 0 || final.toolCalls.length > 0)) {
                rec.ttftMs = Math.max(0, finishedAt - rec.startedAt);
            }
            if (rec.firstContentMs === null && hasVisibleMainOutput(final)) {
                rec.firstContentMs = Math.max(0, finishedAt - rec.startedAt);
            }
            rec.status = upstreamRes.ok && !final.errorMessage ? 'success' : (isHttpAborted ? 'aborted' : 'error');
            rec.rawReply = redactText(final.rawText, requestSecrets);
            rec.cleanReply = redactText(split.contentWithoutThink, requestSecrets);
            rec.reasoning = redactText(split.reasoning, requestSecrets);
            rec.toolCalls = sanitizePayload(final.toolCalls, { secrets: requestSecrets });
            rec.usage = final.usage;
            rec.finishReason = final.finishReason;
            rec.errorMessage = redactText(final.errorMessage || (!upstreamRes.ok ? `HTTP ${upstreamRes.status} ${upstreamRes.statusText}` : ''), requestSecrets);
            rec.rawResponsePreview = redactText(rawTextBuf, requestSecrets);
            rec.sseChunkCount = final.chunkCount;
        } else {
            let parsedJson = null;
            try {
                parsedJson = rawTextBuf ? JSON.parse(rawTextBuf) : null;
            } catch {
                parsedJson = null;
            }
            if (parsedJson && typeof parsedJson === 'object') {
                const parsed = parseJsonResponse(parsedJson, { ok: upstreamRes.ok });
                const split = splitInlineThinkBlocks(parsed.rawText, parsed.reasoning);
                rec.status = upstreamRes.ok && !parsed.errorMessage ? 'success' : (isHttpAborted ? 'aborted' : 'error');
                rec.rawReply = redactText(parsed.rawText, requestSecrets);
                rec.cleanReply = redactText(split.contentWithoutThink, requestSecrets);
                rec.reasoning = redactText(split.reasoning, requestSecrets);
                rec.toolCalls = sanitizePayload(parsed.toolCalls, { secrets: requestSecrets });
                rec.usage = parsed.usage;
                rec.finishReason = parsed.finishReason;
                rec.errorMessage = redactText(parsed.errorMessage || (!upstreamRes.ok ? `HTTP ${upstreamRes.status} ${upstreamRes.statusText}` : ''), requestSecrets);
                rec.rawResponsePreview = JSON.stringify(sanitizePayload(parsedJson, { secrets: requestSecrets }), null, 2);
            } else {
                const safeText = redactText(rawTextBuf, requestSecrets);
                rec.status = upstreamRes.ok ? 'success' : (isHttpAborted ? 'aborted' : 'error');
                rec.rawReply = upstreamRes.ok ? safeText : '';
                rec.cleanReply = upstreamRes.ok ? safeText : '';
                rec.errorMessage = upstreamRes.ok ? '' : (safeText || `HTTP ${upstreamRes.status} ${upstreamRes.statusText}`);
                rec.rawResponsePreview = safeText;
            }
        }

        broadcast('record', rec);
        appendPersistedRecord(rec);
    }

    const server = http.createServer(async (req, res) => {
        setCorsHeaders(req, res);
        if (req.method === 'OPTIONS') {
            res.statusCode = 204;
            res.end();
            return;
        }

        const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
        const p = urlObj.pathname;
        if (p === '/' || p === '/favicon.ico' || p === '/inspector' || p.startsWith('/inspector/') || p === '/viewer' || p.startsWith('/viewer/') || p.startsWith('/core/')) {
            await handleInspectorRoute(req, res, urlObj);
            return;
        }

        await handleProxyForward(req, res);
    });

    return {
        server,
        config,
        getRecords: () => records,
        start: () => new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(config.port, config.host, () => {
                const boundPort = server.address()?.port ?? config.port;
                resolve({ port: boundPort, host: config.host, addresses: getDisplayAddresses(boundPort) });
            });
        }),
        stop: () => new Promise((resolve) => {
            for (const c of sseClients) {
                try { c.end(); } catch {}
            }
            sseClients.clear();
            server.close(() => resolve());
        }),
    };
}

function parseCliArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
        else if (a === '--host' && argv[i + 1]) out.host = argv[++i];
        else if (a === '--upstream' && argv[i + 1]) out.defaultUpstream = argv[++i];
        else if (a === '--token' && argv[i + 1]) out.token = argv[++i];
        else if (a === '--max-records' && argv[i + 1]) out.maxRecords = Number(argv[++i]);
        else if (a === '--no-persist') out.persist = false;
        else if (a === '--persist') out.persist = true;
        else if (a === '--lan') out.host = '0.0.0.0';
    }
    return out;
}

// 仅作为主模块直接运行时启动 CLI 服务
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
    const cli = parseCliArgs(process.argv.slice(2));
    const port = cli.port ?? (Number(process.env.STTI_PORT) || 18090);
    const host = cli.host ?? process.env.STTI_HOST ?? '127.0.0.1';
    const defaultUpstream = cli.defaultUpstream ?? process.env.STTI_UPSTREAM ?? '';
    const token = cli.token ?? process.env.STTI_TOKEN ?? '';
    const persist = cli.persist ?? (process.env.STTI_PERSIST !== 'false');

    const instance = createProxyServer({ host, port, defaultUpstream, token, persist });
    instance.start().then(({ port: boundPort, addresses }) => {
        console.log('============================================================');
        console.log('  ST-Traffic-Inspector 本地 HTTP 观测反代网关（方案 B）');
        console.log('============================================================');
        console.log(`  Web 审查面板（本机） : ${addresses.local}/`);
        for (const lanUrl of addresses.lan) {
            console.log(`  Web 审查面板（局域网）: ${lanUrl}/`);
        }
        console.log(`  动态多上游接入写法    : ${addresses.local}/proxy/https://你的上游地址/v1`);
        if (defaultUpstream) {
            console.log(`  默认上游转发地址      : ${defaultUpstream}`);
        }
        console.log(`  脱敏日志落盘          : ${persist ? path.join(__dirname, 'logs') : '已关闭'}`);
        console.log('  提示：如需手机端 Luker / TauriTavern / 手机酒馆连接，请加 --lan 启动');
        console.log('============================================================');
    }).catch((err) => {
        console.error('[STTI-Proxy] 启动失败:', err.message);
        process.exit(1);
    });
}
