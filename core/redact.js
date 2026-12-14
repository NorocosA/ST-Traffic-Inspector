/**
 * 隐私脱敏模块：按凭证语义类型（Header / Query / JSON 字段 / 鉴权语法 / 文本上下文 / 请求级动态凭证）
 * 自动抹除任意前缀或无前缀的 API Key、Token、密码、私钥与代理账密，绝不依赖穷举 Key 前缀。
 */

const NON_SECRET_KEY_NAMES = new Set([
    'idempotency-key',
    'idempotency_key',
    'idempotencykey',
    'sec-websocket-key',
    'cache-key',
    'cache_key',
    'cachekey',
    'partition-key',
    'partition_key',
    'sort-key',
    'sort_key',
    'primary-key',
    'primary_key',
    'foreign-key',
    'foreign_key',
]);

const SENSITIVE_HEADER_KEYS = new Set([
    'authorization',
    'proxy-authorization',
    'x-api-key',
    'x-goog-api-key',
    'api-key',
    'apikey',
    'cookie',
    'set-cookie',
    'x-csrf-token',
    'x-xsrf-token',
    'x-auth-token',
    'x-access-token',
    'x-secret-key',
    'x-private-key',
    'x-client-secret',
    'x-key',
]);

const SENSITIVE_BODY_EXACT = new Set([
    'proxy_password',
    'api_key',
    'apikey',
    'api_keys',
    'apikeys',
    'secret',
    'secrets',
    'password',
    'passwd',
    'pwd',
    'token',
    'access_token',
    'refresh_token',
    'auth_token',
    'bearer_token',
    'id_token',
    'session_token',
    'csrf_token',
    'xsrf_token',
    'authorization',
    'proxy_authorization',
    'x-api-key',
    'x-goog-api-key',
    'private_key',
    'privatekey',
    'client_secret',
    'clientsecret',
    'api_secret',
    'apisecret',
    'secret_key',
    'secretkey',
    'access_key',
    'accesskey',
    'auth_key',
    'authkey',
    'master_key',
    'masterkey',
    'signing_key',
    'signingkey',
    'credential',
    'credentials',
]);

const SENSITIVE_BODY_PATTERN = /(?:api[_-]?keys?|secret(?:[_-]?keys?)?|pass(?:word|wd)|(?:access|refresh|auth|bearer|session|csrf|xsrf|id)[_-]?tokens?|(?:access|secret|private|auth|master|client|signing|proxy|provider|vendor|embedding|rerank|vector|openai|gemini|claude|anthropic|google|azure|siliconflow|custom)[_-]?keys?|(?:proxy[_-]?)?authorization)$/i;

const API_CONFIG_SIBLING_KEYS = new Set([
    'url',
    'baseurl',
    'base_url',
    'apiurl',
    'api_url',
    'endpoint',
    'provider',
    'reverse_proxy',
    'custom_url',
    'model',
]);

const SENSITIVE_QUERY_KEYS = new Set([
    'key',
    'api_key',
    'apikey',
    'token',
    'access_token',
    'refresh_token',
    'secret',
    'password',
    'passwd',
    'pwd',
    'auth',
    'authorization',
    'credential',
    'sig',
    'signature',
]);

const URL_BODY_KEYS = new Set([
    'reverse_proxy',
    'custom_url',
    'azure_base_url',
    'api_url',
    'endpoint',
]);

const PLACEHOLDER_SECRET_VALUES = new Set([
    '[redacted]',
    '[redacted_key]',
    '[redacted_secret]',
    'redacted',
    'null',
    'undefined',
    'none',
    'false',
    'true',
]);

/**
 * 按语义类型判断 HTTP 请求/响应头是否承载鉴权或密钥凭证。
 * @param {string} name
 * @returns {boolean}
 */
export function isSensitiveHeaderName(name) {
    const lower = String(name || '').trim().toLowerCase();
    if (!lower || NON_SECRET_KEY_NAMES.has(lower)) return false;
    return (
        SENSITIVE_HEADER_KEYS.has(lower) ||
        /(?:api[_-]?key|[_-]key$|^key$|token|secret|password|passwd|pwd|auth|credential|cookie)/i.test(lower)
    );
}

/**
 * 按语义类型判断 URL 查询参数是否承载密钥/令牌/签名。
 * @param {string} name
 * @returns {boolean}
 */
export function isSensitiveQueryKey(name) {
    const lower = String(name || '').trim().toLowerCase();
    if (!lower || NON_SECRET_KEY_NAMES.has(lower)) return false;
    return (
        SENSITIVE_QUERY_KEYS.has(lower) ||
        /(?:api[_-]?key|[_-]key$|token|secret|password|passwd|pwd|auth|credential|signature)$/i.test(lower)
    );
}

/**
 * 按语义类型（以及父对象上下文）判断 JSON 字段是否为凭证字段，同时避免误伤 max_tokens / prompt_tokens 等计数字段。
 * @param {string} key
 * @param {Record<string, unknown> | null} [parentObj]
 * @returns {boolean}
 */
export function isSensitiveBodyKey(key, parentObj = null) {
    const lower = String(key || '').trim().toLowerCase();
    if (!lower || NON_SECRET_KEY_NAMES.has(lower)) return false;
    if (SENSITIVE_BODY_EXACT.has(lower) || SENSITIVE_BODY_PATTERN.test(lower)) {
        return true;
    }
    if ((lower === 'key' || lower === 'keys') && parentObj && typeof parentObj === 'object') {
        for (const sibling of Object.keys(parentObj)) {
            if (API_CONFIG_SIBLING_KEYS.has(sibling.toLowerCase())) {
                return true;
            }
        }
    }
    return false;
}

function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectSecretCandidate(set, raw, minLen = 6) {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (trimmed.length < minLen) return;
    if (PLACEHOLDER_SECRET_VALUES.has(trimmed.toLowerCase())) return;
    set.add(trimmed);
}

function collectHeaderSecrets(set, headers) {
    if (!headers) return;
    const inspect = (key, value) => {
        if (!isSensitiveHeaderName(key)) return;
        const lower = String(key).trim().toLowerCase();
        const str = String(value ?? '').trim();
        if (!str) return;
        if (lower === 'cookie' || lower === 'set-cookie') {
            for (const part of str.split(';')) {
                const eq = part.indexOf('=');
                if (eq > 0) {
                    collectSecretCandidate(set, part.slice(eq + 1), 8);
                }
            }
            return;
        }
        const stripped = str.replace(/^(?:Bearer|Basic|Token|ApiKey|Api-Key)\s+/i, '');
        collectSecretCandidate(set, stripped, 6);
    };

    if (Array.isArray(headers)) {
        for (const entry of headers) {
            if (Array.isArray(entry) && entry.length >= 2) inspect(entry[0], entry[1]);
        }
    } else if (typeof headers.forEach === 'function') {
        headers.forEach((value, key) => inspect(key, value));
    } else if (typeof headers === 'object') {
        for (const [key, value] of Object.entries(headers)) {
            if (value !== undefined) inspect(key, value);
        }
    }
}

function collectCustomIncludeHeaderSecrets(set, raw) {
    if (!raw) return;
    if (typeof raw === 'object') {
        collectHeaderSecrets(set, raw);
        return;
    }
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            collectHeaderSecrets(set, parsed);
            return;
        }
    } catch {
        // YAML 键值行
    }
    for (const line of trimmed.split('\n')) {
        const idx = line.indexOf(':');
        if (idx <= 0) continue;
        const k = line.slice(0, idx).trim().replace(/^["']|["']$/g, '');
        const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
        if (isSensitiveHeaderName(k)) {
            const stripped = v.replace(/^(?:Bearer|Basic|Token|ApiKey|Api-Key)\s+/i, '');
            collectSecretCandidate(set, stripped, 6);
        }
    }
}

function collectPayloadSecrets(set, value, depth = 0) {
    if (!value || typeof value !== 'object' || depth >= 12) return;
    if (Array.isArray(value)) {
        for (const item of value) collectPayloadSecrets(set, item, depth + 1);
        return;
    }
    for (const [key, val] of Object.entries(value)) {
        const lower = key.toLowerCase();
        if (lower === 'custom_include_headers') {
            collectCustomIncludeHeaderSecrets(set, val);
        } else if (isSensitiveBodyKey(key, value)) {
            if (typeof val === 'string') {
                collectSecretCandidate(set, val, 6);
                // 兼容多 Key 轮询配置（逗号/分号/竖线/换行分隔）
                if (/[,;|\n]/.test(val)) {
                    for (const piece of val.split(/[,;|\n]+/)) {
                        collectSecretCandidate(set, piece, 6);
                    }
                }
            } else if (Array.isArray(val)) {
                for (const item of val) {
                    if (typeof item === 'string') collectSecretCandidate(set, item, 6);
                }
            } else if (val && typeof val === 'object') {
                collectPayloadSecrets(set, val, depth + 1);
            }
        } else if (val && typeof val === 'object') {
            collectPayloadSecrets(set, val, depth + 1);
        }
    }
}

/**
 * 从单次请求的“类型化凭证槽位”（鉴权头、URL Query/账密、Body 凭证字段）提取临时凭证列表，
 * 仅用于当前请求及其响应/报错的即时脱敏（绝不持久化或导出）。
 * 这样即便上游在报错文本中裸回显无标准前缀或任意自定义前缀的 Key，也能 100% 按类型清除。
 * @param {{ url?: string, headers?: HeadersInit | Record<string, unknown> | null, parsedBody?: unknown }} ctx
 * @returns {string[]}
 */
export function extractRequestSecrets(ctx = {}) {
    const secrets = new Set();
    if (ctx.headers) {
        collectHeaderSecrets(secrets, ctx.headers);
    }
    if (typeof ctx.url === 'string' && ctx.url) {
        try {
            const base = typeof location !== 'undefined' && location?.origin ? location.origin : 'http://localhost';
            const parsed = new URL(ctx.url, base);
            if (parsed.password) {
                collectSecretCandidate(secrets, decodeURIComponent(parsed.password), 4);
            }
            for (const [k, v] of parsed.searchParams.entries()) {
                if (isSensitiveQueryKey(k)) {
                    collectSecretCandidate(secrets, v, 6);
                }
            }
        } catch {
            // 忽略非标准 URL
        }
    }
    if (ctx.parsedBody && typeof ctx.parsedBody === 'object') {
        collectPayloadSecrets(secrets, ctx.parsedBody, 0);
    }
    return Array.from(secrets).sort((a, b) => b.length - a.length);
}

/**
 * 脱敏自由文本中的鉴权语法、键值/报错上下文凭证、结构化凭证（JWT/PEM私钥/URL账密）及请求级已知凭证。
 * 不依赖穷举厂商 Key 前缀。
 * @param {string} text
 * @param {Iterable<string> | null} [secrets]
 * @returns {string}
 */
export function redactText(text, secrets = null) {
    if (typeof text !== 'string' || !text) return text;
    let out = text;

    // 1. 优先按请求级已知凭证精确清除（涵盖任意前缀或无前缀的 API Key / 密码）
    if (secrets) {
        const list = Array.isArray(secrets) ? secrets : Array.from(secrets);
        for (const secret of list) {
            if (typeof secret !== 'string' || secret.length < 4) continue;
            if (out.includes(secret)) {
                out = out.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED_SECRET]');
            }
            try {
                const encoded = encodeURIComponent(secret);
                if (encoded !== secret && out.includes(encoded)) {
                    out = out.replace(new RegExp(escapeRegExp(encoded), 'g'), '[REDACTED_SECRET]');
                }
            } catch {
                // 忽略异常编码
            }
        }
    }

    // 2. PEM 私钥块（如 Vertex / Service Account 私钥）
    out = out.replace(
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
        '[REDACTED_PRIVATE_KEY]',
    );

    // 3. 标准 HTTP 鉴权方案（Bearer / Basic / ApiKey / Api-Key）
    out = out.replace(
        /\b((?:Bearer|Basic|ApiKey|Api-Key)\s+)[A-Za-z0-9_\-+/=](?:[A-Za-z0-9._\-+/=]{4,}[A-Za-z0-9_\-+/=])?/gi,
        '$1[REDACTED]',
    );

    // 4. URL 内嵌账密（https://user:pass@host）
    out = out.replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@');

    // 5. 文本中内嵌的 URL 敏感查询参数（?key=... / &api_key=... / &token=...）
    out = out.replace(
        /([?&](?:api[_-]?key|apikey|key|token|access_token|refresh_token|secret|password|auth)=)[^&#\s"'<>]+/gi,
        '$1[REDACTED]',
    );

    // 6. 文本中的 Header / JSON / KV 凭证赋值（不限值的前缀）
    out = out.replace(
        /(["']?(?:authorization|proxy-authorization|x-api-key|x-goog-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|client[_-]?secret|api[_-]?secret|secret[_-]?key|private[_-]?key|proxy[_-]?password|password)["']?\s*[:=]\s*["']?)(?:Bearer\s+|Basic\s+)?([A-Za-z0-9_\-+/=](?:[A-Za-z0-9._\-+/=]{6,}[A-Za-z0-9_\-+/=])?)(["']?)/gi,
        '$1[REDACTED]$3',
    );

    // 7. 上游自然语言报错回显（如 "Incorrect API key provided: <任意前缀key>" / "Invalid api key: <key>"）
    out = out.replace(
        /(\b(?:api[\s_-]?key|access[\s_-]?token|auth[\s_-]?token|secret[\s_-]?key)(?:\s+(?:provided|given|used|value))?\s*[:：]\s*["'`]?)(?:Bearer\s+)?([A-Za-z0-9_\-+/=](?:[A-Za-z0-9._\-+/=]{6,}[A-Za-z0-9_\-+/=])?)(["'`]?)/gi,
        '$1[REDACTED]$3',
    );

    // 8. 结构化 JWT 令牌（三段 Base64URL）
    out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');

    return out;
}

/**
 * 脱敏 URL（抹除 query 中的敏感凭证参数以及 URL 内嵌账密，保留目标域名以便透明核查第三方请求）。
 * @param {string} rawUrl
 * @param {Iterable<string> | null} [secrets]
 * @returns {string}
 */
export function redactUrl(rawUrl, secrets = null) {
    if (typeof rawUrl !== 'string' || !rawUrl) return '';
    try {
        const isRelative = rawUrl.startsWith('/');
        const base = typeof location !== 'undefined' && location?.origin ? location.origin : 'http://localhost';
        const parsed = new URL(rawUrl, base);

        if (parsed.username || parsed.password) {
            parsed.username = 'REDACTED';
            parsed.password = '';
        }

        for (const k of [...parsed.searchParams.keys()]) {
            if (isSensitiveQueryKey(k)) {
                parsed.searchParams.set(k, '[REDACTED]');
            }
        }

        if (isRelative) {
            return `${parsed.pathname}${parsed.search}`;
        }
        return parsed.href;
    } catch {
        return redactText(rawUrl, secrets);
    }
}

/**
 * 读取并脱敏 Headers / 数组 / 普通对象形式的请求头。
 * @param {HeadersInit | undefined | null} headers
 * @param {Iterable<string> | null} [secrets]
 * @returns {Record<string, string>}
 */
export function sanitizeHeaders(headers, secrets = null) {
    const out = {};
    if (!headers) return out;

    const put = (key, value) => {
        const k = String(key);
        if (isSensitiveHeaderName(k)) {
            out[k] = '[REDACTED]';
        } else {
            out[k] = redactText(String(value), secrets);
        }
    };

    if (Array.isArray(headers)) {
        for (const entry of headers) {
            if (Array.isArray(entry) && entry.length >= 2) {
                put(entry[0], entry[1]);
            }
        }
    } else if (typeof headers.forEach === 'function') {
        headers.forEach((value, key) => put(key, value));
    } else if (typeof headers === 'object') {
        for (const [key, value] of Object.entries(headers)) {
            if (value !== undefined) put(key, value);
        }
    }
    return out;
}

/**
 * 脱敏 SillyTavern 的 custom_include_headers（可能是 JSON 字符串或 YAML 键值行）。
 * @param {unknown} raw
 * @param {Iterable<string> | null} [secrets]
 * @returns {unknown}
 */
function sanitizeCustomIncludeHeaders(raw, secrets = null) {
    if (typeof raw !== 'string') {
        if (raw && typeof raw === 'object') return sanitizeHeaders(raw, secrets);
        return raw;
    }
    const trimmed = raw.trim();
    if (!trimmed) return '';
    try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return JSON.stringify(sanitizeHeaders(parsed, secrets));
        }
    } catch {
        // 非 JSON，按 YAML 行逐行脱敏
    }
    return trimmed
        .split('\n')
        .map(line => {
            const idx = line.indexOf(':');
            if (idx <= 0) return redactText(line, secrets);
            const k = line.slice(0, idx).trim().replace(/^["']|["']$/g, '');
            if (isSensitiveHeaderName(k)) {
                return `${line.slice(0, idx + 1)} [REDACTED]`;
            }
            return `${line.slice(0, idx + 1)}${redactText(line.slice(idx + 1), secrets)}`;
        })
        .join('\n');
}

/**
 * 折叠超长内联 base64 Data URI（如转图片破限生成的多页 PNG/JPEG），避免在请求体快照、导出与面板渲染中膨胀数 MB。
 * @param {string} value
 * @returns {string}
 */
function foldLargeDataUri(value) {
    if (typeof value !== 'string' || value.length <= 512) return value;
    if (/^data:[^;,\s]+;base64,/i.test(value)) {
        const commaIdx = value.indexOf(',');
        const prefix = commaIdx > 0 && commaIdx < 80 ? value.slice(0, commaIdx + 1) : 'data:;base64,';
        return `${prefix}... [已折叠 ${value.length} 字符]`;
    }
    return value;
}

/**
 * 判断数组是否为高维浮点向量数组（如 Embedding 返回的 1024 / 1536 / 4096 维数组）。
 * @param {unknown} val
 * @returns {boolean}
 */
function isNumericVector(val) {
    if (!Array.isArray(val) || val.length <= 16) return false;
    if (typeof val[0] !== 'number' || typeof val[val.length - 1] !== 'number') return false;
    return val.every(item => typeof item === 'number' && Number.isFinite(item));
}

function formatFoldedVector(vec) {
    const sample = vec.slice(0, 4).map(n => Number(n.toFixed(6))).join(', ');
    return `[向量数组已折叠：${vec.length} 维，前 4 维: ${sample}, ...]`;
}

/**
 * 深度克隆并脱敏请求体 / 响应对象（不会修改原对象）。
 * @param {unknown} value
 * @param {{ maxDepth?: number, secrets?: Iterable<string> | null }} [options]
 * @param {number} [depth]
 * @returns {unknown}
 */
export function sanitizePayload(value, options = {}, depth = 0) {
    const maxDepth = options.maxDepth ?? 16;
    const secrets = options.secrets ?? null;
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
        const folded = foldLargeDataUri(value);
        return folded !== value ? folded : redactText(value, secrets);
    }
    if (typeof value !== 'object') return value;
    if (depth >= maxDepth) return '[MaxDepth]';

    if (Array.isArray(value)) {
        if (isNumericVector(value)) {
            return formatFoldedVector(value);
        }
        return value.map(item => sanitizePayload(item, options, depth + 1));
    }

    const out = {};
    for (const [key, val] of Object.entries(value)) {
        const lower = key.toLowerCase();
        if (lower === 'custom_include_headers') {
            out[key] = sanitizeCustomIncludeHeaders(val, secrets);
        } else if (isSensitiveBodyKey(key, value)) {
            if (typeof val === 'string') {
                out[key] = val ? '[REDACTED]' : '';
            } else if (Array.isArray(val) && val.every(item => typeof item === 'string')) {
                out[key] = val.map(item => (item ? '[REDACTED]' : ''));
            } else if (val && typeof val === 'object') {
                out[key] = sanitizePayload(val, options, depth + 1);
            } else {
                out[key] = val;
            }
        } else if (URL_BODY_KEYS.has(lower) && typeof val === 'string') {
            out[key] = redactUrl(val, secrets);
        } else if ((lower === 'embedding' || lower === 'vector' || lower === 'values') && isNumericVector(val)) {
            out[key] = formatFoldedVector(val);
        } else if (lower === 'embeddings' && Array.isArray(val) && val.length > 0 && isNumericVector(val[0])) {
            out[key] = val.map(v => (isNumericVector(v) ? formatFoldedVector(v) : sanitizePayload(v, options, depth + 1)));
        } else if ((lower === 'inline_data' || lower === 'inlinedata') && val && typeof val === 'object' && typeof val.data === 'string' && val.data.length > 512) {
            out[key] = {
                ...sanitizePayload(val, options, depth + 1),
                data: `[已折叠 ${val.data.length} 字符 base64]`,
            };
        } else if ((lower === 'b64_json' || lower === 'image_base64' || lower === 'audio_base64') && typeof val === 'string' && val.length > 512) {
            out[key] = `[已折叠 ${val.length} 字符 base64]`;
        } else if (lower === 'data' && typeof val === 'string' && val.length > 512 && typeof value.format === 'string') {
            out[key] = `[已折叠 ${val.length} 字符 ${value.format} base64]`;
        } else if (
            (lower === 'image' || lower === 'mask' || lower === 'reference_image') &&
            typeof val === 'string' &&
            val.length > 512 &&
            /^[A-Za-z0-9+/=\r\n_-]+$/.test(val.slice(0, 128))
        ) {
            out[key] = `[已折叠 ${val.length} 字符 base64]`;
        } else if (
            (lower === 'reference_image_multiple' || lower === 'director_reference_images' || lower === 'reference_images' || lower === 'images') &&
            Array.isArray(val)
        ) {
            out[key] = val.map(item =>
                typeof item === 'string' && item.length > 512 && /^[A-Za-z0-9+/=\r\n_-]+$/.test(item.slice(0, 128))
                    ? `[已折叠 ${item.length} 字符 base64]`
                    : sanitizePayload(item, options, depth + 1),
            );
        } else {
            out[key] = sanitizePayload(val, options, depth + 1);
        }
    }
    return out;
}
