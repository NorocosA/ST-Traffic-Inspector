/**
 * 本地 HTTP 观测反代网关路由解析器（纯函数，零外部依赖）。
 *
 * 支持两种零证书转发写法：
 * 1. 动态前缀模式：/proxy/https://api.example.com/v1/chat/completions
 *    - 自动兼容某些客户端把 `https://` 折叠成 `https:/` 的路径归一问题；
 *    - 同一套本地端口可同时代理主对话、柏宝书、龙血数据库、Luker、TauriTavern 各自不同的中转站。
 * 2. 默认上游模式：直接访问 /v1/chat/completions、/v1beta/models/... 等，自动拼接到 defaultUpstream，
 *    并自动去重末尾重复的 /v1 段（例如 upstream=https://host/v1 + req=/v1/models -> https://host/v1/models）。
 */

const DYNAMIC_PREFIX = '/proxy/';

/**
 * 解析进入反代的请求路径，得出最终要转发的真实上游 URL。
 * @param {string} rawReqUrl 原始 req.url（含 pathname 和 query）
 * @param {string} defaultUpstream 默认上游基地址（可为空）
 * @returns {{ ok: true, mode: 'dynamic' | 'default', targetUrl: string } | { ok: false, status: number, error: string }}
 */
export function resolveUpstreamUrl(rawReqUrl, defaultUpstream = '') {
    const reqUrl = String(rawReqUrl || '/');

    // 1. 动态前缀路由：/proxy/<target>
    if (reqUrl.startsWith(DYNAMIC_PREFIX)) {
        let rest = reqUrl.slice(DYNAMIC_PREFIX.length);
        // 兼容被 URL 编码的协议前缀（如 https%3A%2F%2F）
        if (/^https?%3A/i.test(rest)) {
            try {
                rest = decodeURIComponent(rest);
            } catch {
                // 保持原值继续校验
            }
        }
        // 兼容客户端路径归一导致的单斜杠（https:/example.com -> https://example.com）
        rest = rest.replace(/^(https?):\/(?!\/)/i, '$1://');

        let parsed;
        try {
            parsed = new URL(rest);
        } catch {
            return {
                ok: false,
                status: 400,
                error: '动态代理目标地址无效。正确格式：http://127.0.0.1:18090/proxy/https://你的上游地址/v1',
            };
        }

        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return {
                ok: false,
                status: 400,
                error: `不支持的上游协议：${parsed.protocol}（仅允许 http / https）`,
            };
        }

        return { ok: true, mode: 'dynamic', targetUrl: parsed.href };
    }

    // 2. 默认上游模式
    const base = String(defaultUpstream || '').trim();
    if (!base) {
        return {
            ok: false,
            status: 400,
            error: '尚未配置默认上游地址。请打开 Web 审查面板配置默认上游，或使用动态前缀格式 /proxy/https://你的上游地址/v1',
        };
    }

    let baseParsed;
    try {
        baseParsed = new URL(base);
    } catch {
        return {
            ok: false,
            status: 400,
            error: `默认上游地址格式无效：${base}`,
        };
    }
    if (baseParsed.protocol !== 'http:' && baseParsed.protocol !== 'https:') {
        return {
            ok: false,
            status: 400,
            error: `默认上游协议不受支持：${baseParsed.protocol}`,
        };
    }

    const qIdx = reqUrl.indexOf('?');
    const reqPath = qIdx >= 0 ? reqUrl.slice(0, qIdx) : reqUrl;
    const reqSearch = qIdx >= 0 ? reqUrl.slice(qIdx) : '';

    const cleanBasePath = baseParsed.pathname.replace(/\/+$/, '');
    let joinedPath = reqPath.startsWith('/') ? reqPath : `/${reqPath}`;

    // 避免 upstream 带 /v1 且客户端又发 /v1/... 拼成 /v1/v1/...
    if (cleanBasePath && joinedPath.toLowerCase().startsWith(`${cleanBasePath.toLowerCase()}/`)) {
        joinedPath = joinedPath;
    } else if (cleanBasePath && joinedPath.toLowerCase() === cleanBasePath.toLowerCase()) {
        joinedPath = cleanBasePath;
    } else {
        joinedPath = `${cleanBasePath}${joinedPath}`;
    }

    const finalUrl = `${baseParsed.origin}${joinedPath}${reqSearch}`;
    return { ok: true, mode: 'default', targetUrl: finalUrl };
}

/**
 * 判断某个上游目标 URL + HTTP 方法是否值得进入 AI 流量记录列表。
 * （如 GET /v1/models 照常透传，不刷屏污染对话审查列表；POST 生成/向量/重排全部记录）
 * @param {string} targetUrl
 * @param {string} method
 * @returns {{ record: boolean, kind: 'chat' | 'text' | 'embedding' | 'rerank' | 'other' }}
 */
export function classifyProxyTarget(targetUrl, method = 'GET') {
    const upper = String(method || 'GET').toUpperCase();
    if (upper !== 'POST') {
        return { record: false, kind: 'other' };
    }
    let pathname = '';
    try {
        pathname = new URL(targetUrl).pathname;
    } catch {
        pathname = String(targetUrl || '');
    }

    if (
        /\/chat\/completions\/?$/i.test(pathname) ||
        /\/responses\/?$/i.test(pathname) ||
        /\/messages\/?$/i.test(pathname) ||
        /\/interactions\/?$/i.test(pathname) ||
        /\/decisions\/?$/i.test(pathname) ||
        /\/systemone\/?$/i.test(pathname) ||
        /:(stream)?generateContent$/i.test(pathname)
    ) {
        return { record: true, kind: 'chat' };
    }
    if (/\/completions\/?$/i.test(pathname)) {
        return { record: true, kind: 'text' };
    }
    if (/\/embeddings\/?$/i.test(pathname) || /:embedContent$/i.test(pathname) || /:batchEmbedContents$/i.test(pathname)) {
        return { record: true, kind: 'embedding' };
    }
    if (/\/rerank\/?$/i.test(pathname)) {
        return { record: true, kind: 'rerank' };
    }
    if (
        /\/ai\/generate-image\/?$/i.test(pathname) ||
        /\/ai\/encode-vibe\/?$/i.test(pathname) ||
        /\/images\/(generations|edits)\/?$/i.test(pathname) ||
        /\/sdapi\/v1\/(txt2img|img2img)\/?$/i.test(pathname)
    ) {
        return { record: true, kind: 'image' };
    }
    if (
        /\/audio\/speech\/?$/i.test(pathname) ||
        /\/v1\/tts\/?$/i.test(pathname) ||
        /\/tts\/?$/i.test(pathname) ||
        /\/tts\/(generate|synthesize|speak)\/?$/i.test(pathname) ||
        /\/api\/v1\/breezetts2_cloning\/?$/i.test(pathname) ||
        /\/v1\/t2a_v2\/?$/i.test(pathname) ||
        /\/v1\/text-to-speech\/[^/]+\/?$/i.test(pathname) ||
        /\/api\/v3\/tts\/unidirectional\/?$/i.test(pathname)
    ) {
        return { record: true, kind: 'audio' };
    }
    // 其余 POST JSON 端点也默认记录，方便排查自定义网关
    return { record: true, kind: 'other' };
}
