/**
 * 隐私脱敏模块：确保任何 API Key、Token、密码、代理账密都不会进入展示或导出数据。
 */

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
    'x-auth-token',
    'x-access-token',
]);

const SENSITIVE_BODY_KEYS = new Set([
    'proxy_password',
    'api_key',
    'apikey',
    'secret',
    'password',
    'token',
    'access_token',
    'refresh_token',
    'authorization',
    'x-api-key',
    'x-goog-api-key',
]);

const SENSITIVE_QUERY_KEYS = new Set([
    'key',
    'api_key',
    'apikey',
    'token',
    'access_token',
    'secret',
    'password',
    'auth',
]);

const URL_BODY_KEYS = new Set([
    'reverse_proxy',
    'custom_url',
    'azure_base_url',
    'api_url',
    'endpoint',
]);

/**
 * 脱敏自由文本中的常见 Key / Token / 代理账密。
 * @param {string} text
 * @returns {string}
 */
export function redactText(text) {
    if (typeof text !== 'string' || !text) return text;
    return text
        .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{6,}/gi, '$1[REDACTED]')
        .replace(/\b(sk-[A-Za-z0-9\-_]{10,}|AIza[0-9A-Za-z\-_]{20,}|gsk_[A-Za-z0-9\-_]{10,}|xai-[A-Za-z0-9\-_]{10,}|ant-[A-Za-z0-9\-_]{10,}|ghp_[A-Za-z0-9]{20,})\b/g, '[REDACTED_KEY]')
        .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@');
}

/**
 * 脱敏 URL（抹除 query 中的 key/token 以及 URL 内嵌账密，保留目标域名以便透明核查第三方请求）。
 * @param {string} rawUrl
 * @returns {string}
 */
export function redactUrl(rawUrl) {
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
            if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) {
                parsed.searchParams.set(k, '[REDACTED]');
            }
        }

        if (isRelative) {
            return `${parsed.pathname}${parsed.search}`;
        }
        return parsed.href;
    } catch {
        return redactText(rawUrl);
    }
}

/**
 * 读取并脱敏 Headers / 数组 / 普通对象形式的请求头。
 * @param {HeadersInit | undefined | null} headers
 * @returns {Record<string, string>}
 */
export function sanitizeHeaders(headers) {
    const out = {};
    if (!headers) return out;

    const put = (key, value) => {
        const k = String(key);
        const lower = k.toLowerCase();
        if (SENSITIVE_HEADER_KEYS.has(lower) || /(?:api[_-]?key|token|secret|password|auth)/i.test(lower)) {
            out[k] = '[REDACTED]';
        } else {
            out[k] = redactText(String(value));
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
 * @returns {unknown}
 */
function sanitizeCustomIncludeHeaders(raw) {
    if (typeof raw !== 'string') {
        if (raw && typeof raw === 'object') return sanitizeHeaders(raw);
        return raw;
    }
    const trimmed = raw.trim();
    if (!trimmed) return '';
    try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return JSON.stringify(sanitizeHeaders(parsed));
        }
    } catch {
        // 非 JSON，按 YAML 行逐行脱敏
    }
    return trimmed
        .split('\n')
        .map(line => {
            const idx = line.indexOf(':');
            if (idx <= 0) return redactText(line);
            const k = line.slice(0, idx).trim().replace(/^["']|["']$/g, '');
            const lower = k.toLowerCase();
            if (SENSITIVE_HEADER_KEYS.has(lower) || /(?:api[_-]?key|token|secret|password|auth)/i.test(lower)) {
                return `${line.slice(0, idx + 1)} [REDACTED]`;
            }
            return `${line.slice(0, idx + 1)}${redactText(line.slice(idx + 1))}`;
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
 * 深度克隆并脱敏请求体 / 响应对象（不会修改原对象）。
 * @param {unknown} value
 * @param {{ maxDepth?: number }} [options]
 * @param {number} [depth]
 * @returns {unknown}
 */
export function sanitizePayload(value, options = {}, depth = 0) {
    const maxDepth = options.maxDepth ?? 16;
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
        const folded = foldLargeDataUri(value);
        return folded !== value ? folded : redactText(value);
    }
    if (typeof value !== 'object') return value;
    if (depth >= maxDepth) return '[MaxDepth]';

    if (Array.isArray(value)) {
        return value.map(item => sanitizePayload(item, options, depth + 1));
    }

    const out = {};
    for (const [key, val] of Object.entries(value)) {
        const lower = key.toLowerCase();
        if (lower === 'custom_include_headers') {
            out[key] = sanitizeCustomIncludeHeaders(val);
        } else if (SENSITIVE_BODY_KEYS.has(lower)) {
            out[key] = val ? '[REDACTED]' : '';
        } else if (URL_BODY_KEYS.has(lower) && typeof val === 'string') {
            out[key] = redactUrl(val);
        } else if ((lower === 'inline_data' || lower === 'inlinedata') && val && typeof val === 'object' && typeof val.data === 'string' && val.data.length > 512) {
            out[key] = {
                ...sanitizePayload(val, options, depth + 1),
                data: `[已折叠 ${val.data.length} 字符 base64]`,
            };
        } else {
            out[key] = sanitizePayload(val, options, depth + 1);
        }
    }
    return out;
}
