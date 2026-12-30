/**
 * 请求过滤与来源分类调度模块：
 * - 端点匹配 (matchAiEndpoint)
 * - JS 调用栈自底向上发起者溯源 (resolveOriginatorFromStack)
 * - 可插拔 L1 插件识别器调度 (./recognizers/index.js，现有已适配插件恒为最高优先)
 * - 任务级 + L2 通用启发式 7 大业务大类归类 (resolveCategory)
 */

import {
    ACU_INTERNAL_FETCH_SYMBOL,
    buildCrossPluginSignals,
    identifyRegisteredExtDir,
    runRecognizers,
} from './recognizers/index.js';
import { matchCustomRule } from './rules.js';

export { ACU_INTERNAL_FETCH_SYMBOL };

/**
 * 标准业务大类定义（按任务级判定，允许全能插件不同请求落入不同大类）。
 */
export const TRAFFIC_CATEGORIES = Object.freeze([
    { id: 'chat', label: '主对话' },
    { id: 'memory', label: '记忆/数据库' },
    { id: 'plot', label: '剧情/变量' },
    { id: 'rewrite', label: '改写/润色' },
    { id: 'media', label: '生图/语音' },
    { id: 'vector', label: '向量/重排' },
    { id: 'probe', label: '探针/其他' },
]);

const CATEGORY_LABEL_MAP = Object.freeze(
    Object.fromEntries(TRAFFIC_CATEGORIES.map(c => [c.id, c.label])),
);

/**
 * 判断该请求是否属于 AI / LLM / 向量 / 重排 / 生图 / 语音流量。
 * @param {string} rawUrl
 * @param {string} method
 * @returns {{ capture: boolean, transport: 'tavern-backend' | 'direct-external', kind: 'chat' | 'text' | 'embedding' | 'rerank' | 'image' | 'audio' | 'other' }}
 */
export function matchAiEndpoint(rawUrl, method = 'GET') {
    const upperMethod = String(method || 'GET').toUpperCase();
    if (upperMethod !== 'POST') {
        return { capture: false, transport: 'tavern-backend', kind: 'other' };
    }

    let pathname = '';
    let isSameOrigin = false;
    try {
        const base = typeof location !== 'undefined' && location?.origin ? location.origin : 'http://localhost';
        const parsed = new URL(rawUrl, base);
        pathname = parsed.pathname;
        isSameOrigin = parsed.origin === base;
    } catch {
        pathname = String(rawUrl || '');
        isSameOrigin = pathname.startsWith('/');
    }

    const transport = isSameOrigin ? 'tavern-backend' : 'direct-external';

    // 1. 酒馆后端生成、向量、生图、语音与 CORS 代理端点 (/proxy/https://...)
    if (isSameOrigin) {
        if (pathname === '/api/backends/chat-completions/generate') {
            return { capture: true, transport, kind: 'chat' };
        }
        if (
            pathname === '/api/backends/text-completions/generate' ||
            pathname === '/api/backends/kobold/generate' ||
            pathname === '/api/backends/koboldhorde/generate' ||
            pathname === '/api/backends/novelai/generate' ||
            pathname === '/api/novelai/generate' ||
            pathname === '/api/backends/horde/generate' ||
            pathname === '/api/horde/generate-text'
        ) {
            return { capture: true, transport, kind: 'text' };
        }
        if (/^\/api\/vectors?\/rerank\/?$/i.test(pathname)) {
            return { capture: true, transport, kind: 'rerank' };
        }
        if (
            /^\/api\/vectors?\/(query|query-multi|query-by-vector|insert|list|retrieve|test)\/?$/i.test(pathname) ||
            pathname === '/api/backends/kobold/embed'
        ) {
            return { capture: true, transport, kind: 'embedding' };
        }
        if (
            /^\/api\/sd\/.*generate/i.test(pathname) ||
            /^\/api\/(google|openai|novelai|horde)\/generate-(image|video)\/?$/i.test(pathname) ||
            pathname === '/api/openrouter/image/generate'
        ) {
            return { capture: true, transport, kind: 'image' };
        }
        if (
            /^\/api\/tts\/.*(generate|speak|synthesize|openai)/i.test(pathname) ||
            /^\/api\/(openai|google|novelai|volcengine|minimax)\/.*(generate-voice|generate-native-tts|transcribe-audio)\/?$/i.test(pathname) ||
            /^\/api\/speech\/.*(generate|synthesize)\/?$/i.test(pathname) ||
            pathname === '/api/azure/generate'
        ) {
            return { capture: true, transport, kind: 'audio' };
        }
        if (
            /^\/api\/(openai|google|anthropic|horde)\/caption-image\/?$/i.test(pathname) ||
            pathname === '/api/extra/caption'
        ) {
            return { capture: true, transport, kind: 'chat' };
        }
        if (/^\/api\/(openai|google|openrouter|deepseek|volcengine|minimax)\/.*generate/i.test(pathname)) {
            return { capture: true, transport, kind: 'chat' };
        }
        if (/^\/proxy\//i.test(pathname)) {
            let innerUrl = pathname.slice('/proxy/'.length);
            if (!/^https?:\/\//i.test(innerUrl)) {
                try {
                    innerUrl = decodeURIComponent(innerUrl);
                } catch {
                    // ignore malformed percent encoding
                }
            }
            innerUrl = innerUrl.replace(/^(https?):\/(?!\/)/i, '$1://');
            if (/^https?:\/\//i.test(innerUrl)) {
                const innerMatched = matchAiEndpoint(innerUrl, upperMethod);
                if (innerMatched.capture) {
                    return { capture: true, transport: 'tavern-backend', kind: innerMatched.kind };
                }
            }
        }
        return { capture: false, transport, kind: 'other' };
    }

    // 2. 外部直连端点（兼容 shujuku 直连模式、Decisions/SystemOne 路由、自定义向量/重排/生图/TTS 网关等）
    if (
        /\/chat\/completions\/?$/i.test(pathname) ||
        /\/responses\/?$/i.test(pathname) ||
        /\/messages\/?$/i.test(pathname) ||
        /\/interactions\/?$/i.test(pathname) ||
        /\/decisions\/?$/i.test(pathname) ||
        /\/systemone\/?$/i.test(pathname)
    ) {
        return { capture: true, transport, kind: 'chat' };
    }
    if (/:(stream)?generateContent$/i.test(pathname)) {
        return { capture: true, transport, kind: 'chat' };
    }
    if (/\/completions\/?$/i.test(pathname)) {
        return { capture: true, transport, kind: 'text' };
    }
    if (/\/embeddings\/?$/i.test(pathname) || /:embedContent$/i.test(pathname) || /:batchEmbedContents$/i.test(pathname)) {
        return { capture: true, transport, kind: 'embedding' };
    }
    if (/\/rerank\/?$/i.test(pathname)) {
        return { capture: true, transport, kind: 'rerank' };
    }
    if (
        /\/ai\/generate-image\/?$/i.test(pathname) ||
        /\/ai\/encode-vibe\/?$/i.test(pathname) ||
        /\/images\/(generations|edits)\/?$/i.test(pathname) ||
        /\/sdapi\/v1\/(txt2img|img2img)\/?$/i.test(pathname)
    ) {
        return { capture: true, transport, kind: 'image' };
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
        return { capture: true, transport, kind: 'audio' };
    }

    return { capture: false, transport, kind: 'other' };
}

/**
 * 提取请求体中的文本样本、首尾 system 文本以及主对话注入标记，用于准确判断来源任务类型。
 * @param {any} payload
 * @returns {{ sample: string, firstSystem: string, lastSystem: string, hasBaiBaiMainInjection: boolean }}
 */
function samplePayloadText(payload) {
    if (!payload || typeof payload !== 'object') {
        return { sample: '', firstSystem: '', lastSystem: '', hasBaiBaiMainInjection: false };
    }
    const chunks = [];
    let firstSystem = '';
    let lastSystem = '';
    let hasBaiBaiMainInjection = false;

    const toText = (v, limit = 3500) => {
        if (typeof v === 'string') return v.slice(0, limit);
        if (Array.isArray(v)) {
            return v.slice(0, 4).map(part => {
                if (typeof part === 'string') return part.slice(0, 900);
                if (part && typeof part.text === 'string') return part.text.slice(0, 900);
                if (part && typeof part.content === 'string') return part.content.slice(0, 900);
                return '';
            }).filter(Boolean).join('\n');
        }
        return '';
    };

    const checkInjection = (text) => {
        if (!text) return;
        if (text.includes('【柏宝书旁注读取与正文分工】') || text.includes('〔记忆系统私密简报｜仅你可见〕')) {
            hasBaiBaiMainInjection = true;
        }
    };

    const recordSystem = (v) => {
        const t = toText(v);
        if (t) {
            if (!firstSystem) firstSystem = t;
            lastSystem = t;
            checkInjection(t);
            chunks.push(t);
        }
    };

    const pushText = (v) => {
        const t = toText(v);
        if (t) {
            checkInjection(t);
            chunks.push(t);
        }
    };

    if (typeof payload.system === 'string' || Array.isArray(payload.system)) {
        recordSystem(payload.system);
    }
    if (typeof payload.system_instruction === 'object' && payload.system_instruction !== null) {
        recordSystem(payload.system_instruction.parts);
    }
    if (typeof payload.instructions === 'string') {
        recordSystem(payload.instructions);
    }
    if (typeof payload.prompt === 'string') pushText(payload.prompt);

    if (Array.isArray(payload.messages) && payload.messages.length > 0) {
        for (const m of payload.messages) {
            if (m?.role === 'system') {
                const t = toText(m.content);
                if (t) {
                    if (!firstSystem) firstSystem = t;
                    lastSystem = t;
                    checkInjection(t);
                }
            }
        }
        for (const m of payload.messages.slice(0, 4)) pushText(m?.content);
        if (payload.messages.length > 4) {
            pushText(payload.messages[payload.messages.length - 1]?.content);
        }
    }
    if (Array.isArray(payload.contents) && payload.contents.length > 0) {
        for (const c of payload.contents.slice(0, 3)) pushText(c?.parts);
    }
    if (Array.isArray(payload.input) && payload.input.length > 0) {
        for (const item of payload.input.slice(0, 3)) pushText(item?.content);
    }

    return { sample: chunks.join('\n'), firstSystem, lastSystem, hasBaiBaiMainInjection };
}

/**
 * 从 JS 调用栈自底向上定位“真正发起请求”的扩展（排除顶部透明 fetch 包装帧，并识别酒馆主对话宿主流程）。
 * @param {string[]} stack
 */
function resolveOriginatorFromStack(stack) {
    if (!Array.isArray(stack) || stack.length === 0) {
        return {
            thirdPartyExt: '',
            knownTier2Key: '',
            thirdPartyStackHint: '',
            isBaiBaiOrigin: false,
            isAcuOrigin: false,
            isLwbOrigin: false,
            lwbStackHint: '',
            isBuiltInSummary: false,
            builtInExt: '',
            builtInExtStack: '',
            isMainChatHostFlow: false,
            isQuietHostFlow: false,
            isCustomRequest: false,
        };
    }

    const lines = stack.map(s => String(s));
    const hostSenderIdx = lines.findIndex(l =>
        /\/scripts\/(openai|custom-request(?:-core)?|generate-task|embedding-service|textgen-settings|kai-settings|nai-settings|horde)\.js|\/scripts\/extensions\/(?!third-party\/)|sendOpenAIRequest|sendGenerationRequest/i.test(l),
    );
    const jsrFetchIdx = lines.findIndex(l => /\/scripts\/extensions\/third-party\/js-slash-runner\//i.test(l));
    const cutoffIdx = hostSenderIdx >= 0 ? hostSenderIdx : jsrFetchIdx;
    const hostAndBelow = hostSenderIdx >= 0 ? lines.slice(hostSenderIdx) : lines;
    const candidateLines = cutoffIdx >= 0 ? lines.slice(cutoffIdx + 1) : lines;

    const isCustomRequest = hostAndBelow.some(l => /\/scripts\/(custom-request(?:-core)?|generate-task)\.js/i.test(l));
    const isQuietHostFlow = hostAndBelow.some(l => /\b(generateRaw|generateRawData|generateQuietPrompt|generateTask)\b/i.test(l));
    const hasMainStreamingFrame = hostAndBelow.some(l =>
        /\b(sendStreamingRequest|generateTextGenWithStreaming|generateNovelWithStreaming|generateKoboldWithStreaming)\b/i.test(l),
    );
    const hasMainFinishFrame = hostAndBelow.some(l =>
        /\b(finishGenerating|sendTextareaMessage|generateGroupWrapper)\b/i.test(l),
    );
    const isMainChatHostFlow = hasMainStreamingFrame || (hasMainFinishFrame && !isQuietHostFlow);

    const WRAPPER_ONLY = new Set(['st-traffic-inspector', 'js-slash-runner']);
    const isTransparentWrapperExt = (lowerName) =>
        WRAPPER_ONLY.has(lowerName) ||
        /^(?:st-|sillytavern-)?spreset(?:[-_].*)?$/i.test(lowerName) ||
        /^(?:st-|sillytavern-)?redbird(?:[-_].*)?$/i.test(lowerName);
    let deepestThirdParty = '';
    let knownTier2Key = '';
    let thirdPartyStackHint = '';
    let isBaiBaiOrigin = false;
    let isAcuOrigin = false;
    let isLwbOrigin = false;
    let lwbStackHint = '';
    const isBuiltInSummary = hostAndBelow.some(l => /\/extensions\/(memory|summarize)\//i.test(l));
    let builtInExt = '';
    let builtInExtStack = '';
    for (let i = hostAndBelow.length - 1; i >= 0; i--) {
        const bm = hostAndBelow[i].match(/\/scripts\/extensions\/(?!third-party\/)([^/?#]+)\//i);
        if (bm) {
            builtInExt = decodeURIComponent(bm[1]).toLowerCase();
            const esc = bm[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            builtInExtStack = hostAndBelow.filter(l => new RegExp(`/scripts/extensions/${esc}/`, 'i').test(l)).join('\n');
            break;
        }
    }

    // 自底向上（从最外层调用方往里找）锁定真正的请求发起者
    for (let i = candidateLines.length - 1; i >= 0; i--) {
        const line = candidateLines[i];
        const m = line.match(/\/scripts\/extensions\/third-party\/([^/?#]+)\//i);
        if (!m) continue;
        const name = decodeURIComponent(m[1]);
        const lower = name.toLowerCase();
        if (isTransparentWrapperExt(lower)) continue;

        if (/st-baibai-book/i.test(lower)) {
            isBaiBaiOrigin = true;
            break;
        }
        if (/shujuku/i.test(lower)) {
            if (hostSenderIdx >= 0 || !/\b(wrapper|forward)\b/i.test(line)) {
                isAcuOrigin = true;
                break;
            }
            continue;
        }
        if (/littlewhitebox|xiaobaix/i.test(lower)) {
            const isLwbObserverOnly = hostSenderIdx < 0 && (
                /\b(observer|observe)\b/i.test(line) ||
                /debug-panel|message-preview|save-receipt|save-proof|host-settings-save/i.test(line)
            );
            if (!isLwbObserverOnly) {
                isLwbOrigin = true;
                lwbStackHint = candidateLines.filter(l => /littlewhitebox|xiaobaix/i.test(l)).join('\n');
                break;
            }
            continue;
        }
        if (/story-oracle/i.test(lower)) {
            const isOracleObserverOnly = hostSenderIdx < 0 &&
                /\bwrapped\b/.test(line) &&
                !candidateLines.some(l => /story-oracle/i.test(l) && /\b(callDirect|streamDirect|callProfile|callProfileStream|soModeSend|soThrPreset|generateReply|runFix|diagnose|soScan)\b/i.test(l));
            if (isOracleObserverOnly) {
                continue;
            }
        }
        if (/yuzuki-phone/i.test(lower)) {
            // 柚月の手机在 index.js 挂载了全局 window.fetch 宏注入包装层；若仅有 index.js 顶层包装帧且不含 apps/config 子模块，跳过以免误抢其他插件请求
            const isPhoneWrapperOnly = hostSenderIdx < 0 &&
                /yuzuki-phone\/index\.js/i.test(line) &&
                !candidateLines.some(l => /yuzuki-phone\/(apps|config)\//i.test(l));
            if (isPhoneWrapperOnly) {
                continue;
            }
        }
        if (/random-event-director/i.test(lower)) {
            // 初月导演在 request-trace.js 挂载了透明 window.fetch 追踪包装层；仅出现该追踪帧且无其他模块帧时跳过，避免误抢其他直连插件
            const isDirectorTraceOnly = hostSenderIdx < 0 &&
                /random-event-director\/request-trace\.js/i.test(line) &&
                !candidateLines.some(l => /random-event-director\//i.test(l) && !/request-trace\.js/i.test(l));
            if (isDirectorTraceOnly) {
                continue;
            }
        }
        deepestThirdParty = name;
        knownTier2Key = identifyRegisteredExtDir(lower);
        const escapedFolder = m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const folderRe = new RegExp(`/scripts/extensions/third-party/${escapedFolder}/`, 'i');
        thirdPartyStackHint = candidateLines.filter(l => folderRe.test(l)).join('\n');
        break;
    }

    return {
        thirdPartyExt: deepestThirdParty,
        knownTier2Key,
        thirdPartyStackHint,
        isBaiBaiOrigin,
        isAcuOrigin,
        isLwbOrigin,
        lwbStackHint,
        isBuiltInSummary,
        builtInExt,
        builtInExtStack,
        isMainChatHostFlow,
        isQuietHostFlow,
        isCustomRequest,
    };
}

/**
 * 任务级 + L2 通用启发式业务大类解析器：
 * - 强协议（向量/重排、生图/语音）与探针测试优先；
 * - 若 L1 识别器已显式声明 categoryId（如新增社区插件），直接采信；
 * - 允许全能插件按单条任务落入不同大类；
 * - 对社区未专项适配的新插件自动归入对应大类。
 * @param {{ sourceId?: string, sourceLabel?: string, taskLabel?: string, categoryId?: string }} cls
 * @param {{ kind?: string, url?: string, thirdPartyExt?: string, sample?: string, firstSystem?: string }} [meta]
 * @returns {{ categoryId: 'chat' | 'memory' | 'plot' | 'rewrite' | 'media' | 'vector' | 'probe', categoryLabel: string }}
 */
export function resolveCategory(cls, meta = {}) {
    const sourceId = String(cls?.sourceId || '');
    const sourceLabel = String(cls?.sourceLabel || '');
    const taskLabel = String(cls?.taskLabel || '');
    const explicitCat = String(cls?.categoryId || '');
    const kind = String(meta?.kind || '');
    const thirdPartyExt = String(meta?.thirdPartyExt || '');
    const sample = String(meta?.sample || '');
    const firstSystem = String(meta?.firstSystem || '');
    const wrap = (id) => ({ categoryId: id, categoryLabel: CATEGORY_LABEL_MAP[id] || '探针/其他' });

    // 1. 强协议类型优先：向量/重排 与 生图/语音
    if (kind === 'embedding' || kind === 'rerank' || /向量|重排|rerank|embedding/i.test(taskLabel)) {
        return wrap('vector');
    }
    if (kind === 'image' || kind === 'audio') {
        return wrap('media');
    }

    // 2. 探针 / 连通测试（含 GG缓存探针、各插件连通测试）
    if (
        sourceLabel === 'GG缓存' ||
        /探针|连通测试|副API测试/i.test(taskLabel) ||
        /\[\[PG_CACHE_CTRL:[^\]]*\bprobe=1\b/i.test(sample)
    ) {
        return wrap('probe');
    }

    // 3. 若识别器已显式声明合法大类，直接采信（便于模块化新增插件无需改动主文件）
    if (explicitCat && explicitCat in CATEGORY_LABEL_MAP) {
        return wrap(explicitCat);
    }

    // 4. 纯净主对话（排除静默生成，让静默生成进入后续 L2 语义细分）
    if (sourceId === 'main' && taskLabel !== '对话 / 静默生成') {
        return wrap('chat');
    }

    // 5. 已适配主流插件（L1 任务级精准分流）
    if (sourceLabel === '柏宝绘' || /生图|多模态|语音|TTS|分镜|外观提取|工作流配置|Vibe/i.test(taskLabel)) {
        return wrap('media');
    }
    if (
        sourceLabel === '柏宝砚' ||
        sourceLabel === '墨韵校样' ||
        sourceLabel === '卢克之光' ||
        taskLabel === '故事神谕-校正' ||
        /改写|审校|盲审|审稿|正文重写|去清水|前置清洗|战术破甲|词表扫描/i.test(taskLabel)
    ) {
        return wrap('rewrite');
    }
    if (
        sourceLabel === '柏宝书' ||
        sourceLabel === '记忆表格' ||
        sourceLabel === 'Horae' ||
        sourceLabel === '记忆/总结' ||
        (sourceLabel === '龙血数据库' && taskLabel !== '数据库-剧情推进') ||
        (sourceLabel === '狐神抚' && /狐忆|全文大总结/.test(taskLabel)) ||
        (sourceLabel === 'Amily2' && /表格|记忆|超级记忆|角色世界书/.test(taskLabel)) ||
        (sourceLabel === '构画' && taskLabel === '构画-记忆摘要') ||
        (sourceLabel === '小白X' && taskLabel === '小白X-剧情总结')
    ) {
        return wrap('memory');
    }
    if (
        sourceLabel === '故事神谕' ||
        sourceLabel === '构画' ||
        sourceLabel === '小白X' ||
        sourceLabel === 'MVU 变量更新' ||
        sourceLabel === '狐神抚' ||
        sourceLabel === 'Amily2' ||
        (sourceLabel === '龙血数据库' && taskLabel === '数据库-剧情推进')
    ) {
        return wrap('plot');
    }

    // 6. L2 通用启发式自动归类（面向社区海量未专项适配插件与静默生成脚本）
    // 仅检测扩展名与任务标签，不把通用端点路径（如 /generate）混入，避免短词误触；短英文词统一加词边界。
    const extTokens = `${thirdPartyExt}\n${sourceLabel}\n${taskLabel}`;
    const promptHead = `${firstSystem.slice(0, 800)}\n${sample.slice(0, 1200)}`;
    if (/\b(image|draw|paint|comfy|novelai|nai|sdapi|tts|voice|speech|audio|moonvoice|zhihuiji|starlight)\b|生图|画图|插画|分镜|配音|语音|画匣|镜影|智绘/i.test(extTokens) ||
        /生图提示词|danbooru|novelai|comfyui|\btts\b|语音合成|画面分镜/i.test(promptHead)) {
        return wrap('media');
    }
    if (/\b(rewrite|polish|critic|proofread|inkwell|cliche)\b|改写|润色|审校|校对|去AI味|杀八股|重写|精修/i.test(extTokens) ||
        /去\s*AI\s*味|段落替换|审稿修改单|重写本轮正文|润色改写|去除八股/i.test(promptHead)) {
        return wrap('rewrite');
    }
    if (/\b(memory|memo|anima|yuyi|lore|lorecodex|wiki|wikicore|chronoweave|graphrag|epistemic|table|summary|summarize|compress|digest)\b|记忆|摘要|总结|压缩|表格|数据库|百科|档案|知情边界|千千结|哈罗|鱼忆|镜忆/i.test(extTokens) ||
        /长期记忆|记忆库|记忆摘要|剧情摘要|总结对话|填表|表格整理|状态表|百科条目|防全知/i.test(promptHead)) {
        return wrap('memory');
    }
    if (/\b(director|plot|outline|story|storygrid|theater|phone|mobile|mvu|var|variable|era|rpg|dice|event|iphonie|uniphone|nde)\b|导演|剧情|大纲|推进|小剧场|小手机|变量|随机事件|玉子|狸猫机|柚月手机|初月/i.test(extTokens) ||
        /剧情导演|剧情大纲|剧情推进|<UpdateVariable>|<JSONPatch>|随机事件|小剧场|手机消息/i.test(promptHead)) {
        return wrap('plot');
    }
    if (sample.length > 0 && sample.length < 160 && /回复[“"]?ok[”"]?|\b(ping|pong|healthcheck)\b|连通测试/i.test(sample)) {
        return wrap('probe');
    }
    if (taskLabel === '对话 / 静默生成') {
        return wrap('chat');
    }

    return wrap('probe');
}

/**
 * 综合 init Symbol、调用栈、端点、提示词特征与用户自定义规则，自动识别请求来源、子任务与业务大类。
 * @param {{
 *   url: string,
 *   kind: string,
 *   transport: string,
 *   payload: any,
 *   init: any,
 *   stack: string[],
 *   sourceHint?: string,
 *   customRules?: Array<any>,
 * }} ctx
 * @returns {{ sourceId: string, sourceLabel: string, taskLabel: string, badgeClass: string, categoryId: string, categoryLabel: string, customRuleId?: string }}
 */
export function classifyRequest(ctx) {
    const { sample, firstSystem, lastSystem, hasBaiBaiMainInjection } = samplePayloadText(ctx?.payload);
    const origin = resolveOriginatorFromStack(ctx?.stack);
    const base = classifyRequestInner(ctx, { sample, firstSystem, lastSystem, hasBaiBaiMainInjection, origin });
    const cat = resolveCategory(base, {
        kind: ctx?.kind,
        url: ctx?.url,
        thirdPartyExt: origin.thirdPartyExt,
        sample,
        firstSystem,
    });
    const resolved = { ...base, ...cat };
    if (Array.isArray(ctx?.customRules) && ctx.customRules.length > 0) {
        const hit = matchCustomRule(ctx.customRules, {
            url: ctx?.url,
            thirdPartyExt: origin.thirdPartyExt,
            stack: ctx?.stack,
            sourceHint: ctx?.sourceHint,
            sourceLabel: resolved.sourceLabel,
            taskLabel: resolved.taskLabel,
            model: ctx?.payload?.model || '',
            sample,
        });
        if (hit) {
            return {
                ...resolved,
                sourceId: hit.sourceId,
                sourceLabel: hit.sourceLabel,
                taskLabel: hit.taskLabel,
                categoryId: hit.categoryId,
                categoryLabel: hit.categoryLabel,
                badgeClass: hit.badgeClass,
                customRuleId: hit.ruleId,
            };
        }
    }
    return resolved;
}

function classifyRequestInner(ctx, precomputed) {
    const { kind, transport, payload, init, stack, sourceHint = '' } = ctx;
    const { sample, firstSystem, lastSystem, hasBaiBaiMainInjection, origin } = precomputed;
    const toolNames = Array.isArray(payload?.tools)
        ? payload.tools.map(t => t?.function?.name || t?.name || '').filter(Boolean)
        : [];

    const env = {
        ctx,
        url: String(ctx?.url || ''),
        kind,
        transport,
        payload,
        init,
        stack,
        sourceHint: String(sourceHint || ''),
        sample,
        firstSystem,
        lastSystem,
        hasBaiBaiMainInjection,
        origin,
        extHint: origin.thirdPartyStackHint || '',
        toolNames,
        signals: buildCrossPluginSignals(sample, firstSystem),
    };

    // 1. 运行模块化 L1 插件识别器（按 priority 升序，Tier 1 现有 15 插件恒高于后续新增插件）
    const matched = runRecognizers(env);
    if (matched) return matched;

    // 2. 通用协议类型兜底（向量 / 重排 / 生图 / 语音 / 图生文）
    if (/\/api\/(?:(?:openai|google|anthropic|horde)\/caption-image|extra\/caption)\b/i.test(env.url)) {
        return {
            sourceId: 'other-ext',
            sourceLabel: '图像识别',
            taskLabel: '图像描述 (Caption)',
            categoryId: 'media',
            badgeClass: 'stti-badge-aux',
        };
    }
    if (kind === 'embedding') {
        const isMemoryGraph = origin.builtInExt === 'memory-graph';
        return {
            sourceId: 'vector',
            sourceLabel: isMemoryGraph ? 'Luker 记忆图谱' : '向量检索',
            taskLabel: isMemoryGraph ? '记忆图谱-向量嵌入/查询' : '向量嵌入/查询',
            badgeClass: 'stti-badge-aux',
        };
    }
    if (kind === 'rerank') {
        const isMemoryGraph = origin.builtInExt === 'memory-graph';
        return {
            sourceId: 'vector',
            sourceLabel: isMemoryGraph ? 'Luker 记忆图谱' : '记忆召回',
            taskLabel: isMemoryGraph ? '记忆图谱-结果重排' : '结果重排 (Rerank)',
            badgeClass: 'stti-badge-aux',
        };
    }
    if (kind === 'image') {
        return {
            sourceId: 'other-ext',
            sourceLabel: '图像生成',
            taskLabel: '生图请求',
            badgeClass: 'stti-badge-aux',
        };
    }
    if (kind === 'audio') {
        return {
            sourceId: 'other-ext',
            sourceLabel: '语音合成',
            taskLabel: 'TTS 语音生成',
            badgeClass: 'stti-badge-aux',
        };
    }

    // 3. 其他第三方扩展与 Luker/酒馆内置 AI 扩展识别（排除酒馆主对话宿主流程及流式正文）
    const isTavernStreamingMainChat =
        transport === 'tavern-backend' &&
        kind === 'chat' &&
        payload?.stream === true &&
        !origin.isCustomRequest &&
        !origin.isQuietHostFlow;

    if (origin.thirdPartyExt && !origin.isMainChatHostFlow && !isTavernStreamingMainChat) {
        return {
            sourceId: 'other-ext',
            sourceLabel: origin.thirdPartyExt,
            taskLabel: origin.thirdPartyExt,
            badgeClass: 'stti-badge-aux',
        };
    }
    if (origin.builtInExt && !origin.isMainChatHostFlow) {
        if (origin.builtInExt === 'memory-graph') {
            return {
                sourceId: 'other-ext',
                sourceLabel: 'Luker 记忆图谱',
                taskLabel: '记忆图谱-抽取/归纳',
                categoryId: 'memory',
                badgeClass: 'stti-badge-baibai',
            };
        }
        if (origin.builtInExt === 'orchestrator') {
            const isMainAgent = /generateTaskStreamForMainAgent/i.test(origin.builtInExtStack);
            return {
                sourceId: isMainAgent ? 'main' : 'other-ext',
                sourceLabel: isMainAgent ? '主对话' : 'Luker 编排器',
                taskLabel: isMainAgent ? 'Luker 编排器-主代理' : 'Luker 编排器-节点任务',
                categoryId: isMainAgent ? 'chat' : 'plot',
                badgeClass: isMainAgent ? 'stti-badge-main' : 'stti-badge-aux',
            };
        }
        if (origin.builtInExt === 'character-editor-assistant') {
            return {
                sourceId: 'other-ext',
                sourceLabel: 'Luker 角色助手',
                taskLabel: '角色卡编辑助手',
                categoryId: 'rewrite',
                badgeClass: 'stti-badge-aux',
            };
        }
        if (origin.builtInExt === 'completion-preset-assistant') {
            return {
                sourceId: 'other-ext',
                sourceLabel: 'Luker 预设助手',
                taskLabel: '预设编辑助手',
                categoryId: 'rewrite',
                badgeClass: 'stti-badge-aux',
            };
        }
        if (origin.builtInExt === 'workbench') {
            return {
                sourceId: 'other-ext',
                sourceLabel: 'Luker 工作台',
                taskLabel: '工作台辅助生成',
                categoryId: 'probe',
                badgeClass: 'stti-badge-aux',
            };
        }
    }
    if (origin.isBuiltInSummary && !origin.isMainChatHostFlow) {
        return {
            sourceId: 'other-ext',
            sourceLabel: '记忆/总结',
            taskLabel: '后台摘要',
            badgeClass: 'stti-badge-aux',
        };
    }

    // 4. 酒馆原生主对话 / 文本补全 / 静默生成
    if (kind === 'text') {
        return {
            sourceId: 'main',
            sourceLabel: '主对话',
            taskLabel: '文本补全',
            badgeClass: 'stti-badge-main',
        };
    }

    const isQuietOrNonStream = payload?.stream === false && !origin.isMainChatHostFlow;
    const hasToolCallsPreset = toolNames.length > 0;
    const taskLabel = hasToolCallsPreset
        ? `主对话 (含 ${toolNames.length} 个工具)`
        : isQuietOrNonStream
            ? '对话 / 静默生成'
            : '主对话';

    return {
        sourceId: 'main',
        sourceLabel: '主对话',
        taskLabel,
        badgeClass: 'stti-badge-main',
    };
}
