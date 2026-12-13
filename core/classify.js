/**
 * 请求过滤与来源分类模块：
 * 识别酒馆主对话、柏宝书 (ST-BaiBai-Book)、龙血玄黄·数据库 (AlbusKen/shujuku)、
 * 小白X (LittleWhiteBox)、酒馆助手 (JS-Slash-Runner)、SPreset 及各类直连/向量/重排请求。
 */

export const ACU_INTERNAL_FETCH_SYMBOL = Symbol.for('acu.internal-generation-fetch');

/**
 * 判断该请求是否属于 AI / LLM / 向量 / 重排流量。
 * @param {string} rawUrl
 * @param {string} method
 * @returns {{ capture: boolean, transport: 'tavern-backend' | 'direct-external', kind: 'chat' | 'text' | 'embedding' | 'rerank' | 'other' }}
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

    // 1. 酒馆后端生成与向量端点
    if (isSameOrigin) {
        if (pathname === '/api/backends/chat-completions/generate') {
            return { capture: true, transport, kind: 'chat' };
        }
        if (
            pathname === '/api/backends/text-completions/generate' ||
            pathname === '/api/backends/kobold/generate' ||
            pathname === '/api/backends/koboldhorde/generate' ||
            pathname === '/api/backends/novelai/generate' ||
            pathname === '/api/backends/horde/generate'
        ) {
            return { capture: true, transport, kind: 'text' };
        }
        if (/^\/api\/vectors\/(query|insert|list|retrieve)/i.test(pathname)) {
            return { capture: true, transport, kind: 'embedding' };
        }
        if (/^\/api\/(openai|google|openrouter|deepseek|volcengine|minimax)\/.*generate/i.test(pathname)) {
            return { capture: true, transport, kind: 'chat' };
        }
        return { capture: false, transport, kind: 'other' };
    }

    // 2. 外部直连端点（兼容 shujuku 直连模式、自定义向量/重排网关等）
    if (/\/chat\/completions\/?$/i.test(pathname) || /\/responses\/?$/i.test(pathname) || /\/messages\/?$/i.test(pathname) || /\/interactions\/?$/i.test(pathname)) {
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
 * 原理：在调用栈中，透明 fetch 包装层位于顶部（靠近 wrappedFetch，位于酒馆宿主发送器之上）；
 * 真正发起请求的扩展位于栈底（若经由 openai.js / custom-request.js 等宿主发送器，则位于其之下）。
 * 如果调用链经过酒馆主对话生成帧（sendStreamingRequest，或不含 generateQuietPrompt 的 finishGenerating/sendTextareaMessage），
 * 则即便最底层由预设/快捷发送扩展（如 wkwk-yushe、快捷回复等）触发，本质仍是主对话正文请求。
 * @param {string[]} stack
 * @returns {{
 *   thirdPartyExt: string,
 *   isBaiBaiOrigin: boolean,
 *   isAcuOrigin: boolean,
 *   isLwbOrigin: boolean,
 *   lwbStackHint: string,
 *   isBuiltInSummary: boolean,
 *   isMainChatHostFlow: boolean,
 *   isQuietHostFlow: boolean,
 *   isCustomRequest: boolean,
 * }}
 */
function resolveOriginatorFromStack(stack) {
    if (!Array.isArray(stack) || stack.length === 0) {
        return {
            thirdPartyExt: '',
            isBaiBaiOrigin: false,
            isAcuOrigin: false,
            isLwbOrigin: false,
            lwbStackHint: '',
            isBuiltInSummary: false,
            isMainChatHostFlow: false,
            isQuietHostFlow: false,
            isCustomRequest: false,
        };
    }

    const lines = stack.map(s => String(s));
    const hostSenderIdx = lines.findIndex(l =>
        /\/scripts\/(openai|custom-request|textgen-settings|kai-settings|nai-settings|horde)\.js|\/scripts\/extensions\/(?!third-party\/)|sendOpenAIRequest|sendGenerationRequest/i.test(l),
    );
    // 如果经由酒馆宿主发送器发送，只检查其之下的真正调用方；
    // 若未经过宿主发送器（例如 about:srcdoc 或第三方直连），但经过了 JS-Slash-Runner 的 window.fetch，
    // 则所有位于 JS-Slash-Runner 之上的帧（如压缩后的 LittleWhiteBox observer）必然只是更底层的 fetch 观察层，同样跳过。
    const jsrFetchIdx = lines.findIndex(l => /\/scripts\/extensions\/third-party\/js-slash-runner\//i.test(l));
    const cutoffIdx = hostSenderIdx >= 0 ? hostSenderIdx : jsrFetchIdx;
    const hostAndBelow = hostSenderIdx >= 0 ? lines.slice(hostSenderIdx) : lines;
    const candidateLines = cutoffIdx >= 0 ? lines.slice(cutoffIdx + 1) : lines;

    const isCustomRequest = hostAndBelow.some(l => /\/scripts\/custom-request\.js/i.test(l));
    const isQuietHostFlow = hostAndBelow.some(l => /\b(generateRaw|generateRawData|generateQuietPrompt)\b/i.test(l));
    const hasMainStreamingFrame = hostAndBelow.some(l =>
        /\b(sendStreamingRequest|generateTextGenWithStreaming|generateNovelWithStreaming|generateKoboldWithStreaming)\b/i.test(l),
    );
    const hasMainFinishFrame = hostAndBelow.some(l =>
        /\b(finishGenerating|sendTextareaMessage|generateGroupWrapper)\b/i.test(l),
    );
    const isMainChatHostFlow = hasMainStreamingFrame || (hasMainFinishFrame && !isQuietHostFlow);

    const WRAPPER_ONLY = new Set(['st-traffic-inspector', 'js-slash-runner']);
    const isTransparentWrapperExt = (lowerName) =>
        WRAPPER_ONLY.has(lowerName) || /^(?:st-|sillytavern-)?spreset(?:[-_].*)?$/i.test(lowerName);
    let deepestThirdParty = '';
    let isBaiBaiOrigin = false;
    let isAcuOrigin = false;
    let isLwbOrigin = false;
    let lwbStackHint = '';
    const isBuiltInSummary = hostAndBelow.some(l => /\/extensions\/(memory|summarize)\//i.test(l));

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
            // 若在宿主发送器之下直接命中，或处于非 hostSender 栈底且不是单层 wrapper 透传，则确认是 shujuku 发起
            if (hostSenderIdx >= 0 || !/\b(wrapper|forward)\b/i.test(line)) {
                isAcuOrigin = true;
                break;
            }
            continue;
        }
        if (/littlewhitebox|xiaobaix/i.test(lower)) {
            // 排除 message-preview / debug-panel / save-receipt 等透明 fetch 观察包装帧，避免误抢其他脚本/插件的直连请求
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
        deepestThirdParty = name;
        break;
    }

    return {
        thirdPartyExt: deepestThirdParty,
        isBaiBaiOrigin,
        isAcuOrigin,
        isLwbOrigin,
        lwbStackHint,
        isBuiltInSummary,
        isMainChatHostFlow,
        isQuietHostFlow,
        isCustomRequest,
    };
}

/**
 * 综合 init Symbol、调用栈、端点与提示词特征，自动识别请求来源与子任务类别。
 * @param {{
 *   url: string,
 *   kind: string,
 *   transport: string,
 *   payload: any,
 *   init: any,
 *   stack: string[],
 * }} ctx
 * @returns {{ sourceId: string, sourceLabel: string, taskLabel: string, badgeClass: string }}
 */
export function classifyRequest(ctx) {
    const { kind, transport, payload, init, stack } = ctx;
    const { sample, firstSystem, lastSystem, hasBaiBaiMainInjection } = samplePayloadText(payload);
    const toolNames = Array.isArray(payload?.tools)
        ? payload.tools.map(t => t?.function?.name || t?.name || '').filter(Boolean)
        : [];

    const origin = resolveOriginatorFromStack(stack);
    const isAcuSymbol = Boolean(init && typeof init === 'object' && init[ACU_INTERNAL_FETCH_SYMBOL]);
    const hasTurnTools = toolNames.some(name => /^turn_\d+/i.test(name));

    // 1. 龙血玄黄·数据库 (AlbusKen/shujuku)
    const isAcuCrossfireProxy =
        (kind === 'rerank' && typeof payload?.instruction === 'string' && /纪要条目|交火/.test(payload.instruction)) ||
        /交火模式纪要索引召回/.test(sample);
    if (isAcuSymbol || hasTurnTools || origin.isAcuOrigin || isAcuCrossfireProxy) {
        let taskLabel = '数据库请求';
        if (kind === 'embedding') taskLabel = '数据库-向量嵌入';
        else if (kind === 'rerank') taskLabel = '数据库-重排';
        else if (/交火模式纪要索引召回|交火关键词/.test(sample)) taskLabel = '数据库-交火关键词';
        else if (hasTurnTools) taskLabel = '数据库-上下文工具传输';
        else if (/填表|tableEdit|insertRow|updateRow|deleteRow|数据库/i.test(sample) || toolNames.some(n => /table|row|sql|db|update/i.test(n))) {
            taskLabel = '数据库-填表/更新';
        } else if (/剧情推进|plot|大纲|推演/i.test(sample)) {
            taskLabel = '数据库-剧情推进';
        } else if (/总结|摘要|summary|合并/i.test(sample)) {
            taskLabel = '数据库-总结/合并';
        } else if (payload?.stream === true) {
            taskLabel = '数据库-零层接管/正文';
        }
        return {
            sourceId: 'shujuku',
            sourceLabel: '龙血数据库',
            taskLabel,
            badgeClass: 'stti-badge-acu',
        };
    }

    // 2. 柏宝书 (ST-BaiBai-Book)
    // 严格区分“柏宝书后台任务”与“柏宝书注入到主对话中的私密简报/旁注说明”，禁止用宽泛关键词 '柏宝书' 匹配。
    const isBaiBaiTaskPrompt =
        firstSystem.includes('<nvwa_standalone_core>') ||
        (!hasBaiBaiMainInjection && (
            sample.includes('你是严谨的剧情记忆整理员') ||
            (lastSystem.includes('【输出前核查】') && lastSystem.includes('【检查记录与最终结果输出协议】')) ||
            (sample.includes('INTENT:') && sample.includes('Q1:') && /检索|query|重写/i.test(sample))
        ));

    if (origin.isBaiBaiOrigin || isBaiBaiTaskPrompt) {
        let taskLabel = '柏宝书-记忆任务';
        if (kind === 'embedding') {
            taskLabel = '柏宝书-向量嵌入';
        } else if (sample.includes('INTENT') && /检索|query|重写/i.test(sample)) {
            taskLabel = '柏宝书-Query重写';
        } else if (/重摘要|高层总结|合并以下.*摘要|resummary/i.test(sample)) {
            taskLabel = '柏宝书-重摘要压缩';
        } else if (sample.includes('你是严谨的剧情记忆整理员') || firstSystem.includes('<nvwa_standalone_core>')) {
            taskLabel = '柏宝书-单楼摘要';
        }
        return {
            sourceId: 'baibai',
            sourceLabel: '柏宝书',
            taskLabel,
            badgeClass: 'stti-badge-baibai',
        };
    }

    // 3. 小白X (LittleWhiteBox)
    // 排除通过小白X 前端渲染的互动选项按钮触发的主对话（isMainChatHostFlow === true）；
    // 同时支持本地反代模式（无 JS 栈）识别小白X L0 场景锚点提取任务。
    const isLwbAnchorPrompt =
        firstSystem.includes('你为一段角色扮演对话逐轮写场景卡片') ||
        (firstSystem.includes('{"anchors":[') && firstSystem.includes('<round>'));

    if ((origin.isLwbOrigin && !origin.isMainChatHostFlow) || isLwbAnchorPrompt) {
        const hint = origin.lwbStackHint || '';
        let taskLabel = '小白X-后台任务';
        if (kind === 'embedding') {
            taskLabel = '小白X-向量嵌入';
        } else if (kind === 'rerank') {
            taskLabel = '小白X-记忆重排';
        } else if (firstSystem.includes('你是一个测试助手。请只输出 OK')) {
            taskLabel = '小白X-锚点连通测试';
        } else if (isLwbAnchorPrompt || /atom-extraction|anchor/i.test(hint)) {
            taskLabel = '小白X-锚点提取';
        } else if (/novel-draw|\/draw\//i.test(hint)) {
            taskLabel = '小白X-生图/多模态';
        } else if (/tts-|\/tts\//i.test(hint)) {
            taskLabel = '小白X-语音合成';
        } else if (/story-outline|ena-planner/i.test(hint)) {
            taskLabel = '小白X-剧情大纲/规划';
        } else if (/story-summary/i.test(hint) || /剧情总结|记忆总结|事件总结|Story Analyst|Summary Specialist|arcUpdates|factUpdates|mindful_prelude/i.test(sample)) {
            taskLabel = '小白X-剧情总结';
        } else if (/assistant-|agent-core|xiaobai-os/i.test(hint)) {
            taskLabel = '小白X-助手/Agent';
        } else if (/scheduled-tasks/i.test(hint)) {
            taskLabel = '小白X-循环任务';
        }
        return {
            sourceId: 'xiaobaix',
            sourceLabel: '小白X',
            taskLabel,
            badgeClass: 'stti-badge-lwb',
        };
    }

    // 4. 向量 / 重排（其他插件或酒馆原生）
    if (kind === 'embedding') {
        return {
            sourceId: 'vector',
            sourceLabel: '向量检索',
            taskLabel: '向量嵌入/查询',
            badgeClass: 'stti-badge-aux',
        };
    }
    if (kind === 'rerank') {
        return {
            sourceId: 'vector',
            sourceLabel: '记忆召回',
            taskLabel: '结果重排 (Rerank)',
            badgeClass: 'stti-badge-aux',
        };
    }

    // 4. 其他第三方扩展自动识别
    // - 排除酒馆主对话宿主流程（如预设/快捷按钮扩展触发 Generate / sendStreamingRequest / finishGenerating）
    // - 排除经酒馆后端发送且开启 stream: true 的正文请求（酒馆 openai.js 对 quiet 后台任务恒设 stream: false，
    //   避免预设扩展异步包装 window.fetch 断栈后把主对话正文误归进「向量/其他」）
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
    if (origin.isBuiltInSummary && !origin.isMainChatHostFlow) {
        return {
            sourceId: 'other-ext',
            sourceLabel: '记忆/总结',
            taskLabel: '后台摘要',
            badgeClass: 'stti-badge-aux',
        };
    }

    // 5. 酒馆原生主对话 / 文本补全 / 静默生成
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
