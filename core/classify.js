/**
 * 请求过滤与来源分类模块：
 * 识别酒馆主对话、柏宝书 (ST-BaiBai-Book)、龙血玄黄·数据库 (AlbusKen/shujuku)、
 * 小白X (LittleWhiteBox)、柏宝绘 (ST-BaiBai-Image)、墨韵校样 (Auto-Rewrite-Studio)、
 * 记忆增强表格 (st-memory-enhancement)、Horae 时光记忆、构画 (ST-SevenDaysCal)、
 * Amily2号助手、酒馆助手 (JS-Slash-Runner)、SPreset 及各类直连/向量/重排请求。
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

    // 1. 酒馆后端生成、向量、生图与 CORS 代理端点 (/proxy/https://...)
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
        if (
            pathname === '/api/sd/comfy/generate' ||
            pathname === '/api/sd/generate' ||
            pathname === '/api/novelai/generate-image'
        ) {
            return { capture: true, transport, kind: 'image' };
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
            if (/^https?:\/\//i.test(innerUrl)) {
                const innerMatched = matchAiEndpoint(innerUrl, upperMethod);
                if (innerMatched.capture) {
                    return { capture: true, transport: 'tavern-backend', kind: innerMatched.kind };
                }
            }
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
    if (
        /\/ai\/generate-image\/?$/i.test(pathname) ||
        /\/ai\/encode-vibe\/?$/i.test(pathname) ||
        /\/images\/(generations|edits)\/?$/i.test(pathname) ||
        /\/sdapi\/v1\/(txt2img|img2img)\/?$/i.test(pathname)
    ) {
        return { capture: true, transport, kind: 'image' };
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
 * 将常见第二梯队第三方扩展目录名归一化为固定标识键。
 * @param {string} lowerName
 * @returns {'baibai-image' | 'auto-rewrite-studio' | 'memory-enhancement' | 'horae' | 'sevendayscal' | 'amily2' | 'story-oracle' | ''}
 */
function identifyKnownTier2Ext(lowerName) {
    if (!lowerName) return '';
    if (/st-baibai-image|baibai-image/i.test(lowerName)) return 'baibai-image';
    if (/st-baibai-inkwell|baibai-inkwell/i.test(lowerName)) return 'baibai-inkwell';
    if (/auto-rewrite-studio/i.test(lowerName)) return 'auto-rewrite-studio';
    if (/st-memory-enhancement|memory-enhancement/i.test(lowerName)) return 'memory-enhancement';
    if (/horae/i.test(lowerName)) return 'horae';
    if (/sevendayscal|gouhua/i.test(lowerName)) return 'sevendayscal';
    if (/amily2/i.test(lowerName)) return 'amily2';
    if (/story-oracle/i.test(lowerName)) return 'story-oracle';
    return '';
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
 *   knownTier2Key: string,
 *   thirdPartyStackHint: string,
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
            knownTier2Key: '',
            thirdPartyStackHint: '',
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
    let knownTier2Key = '';
    let thirdPartyStackHint = '';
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
        if (/story-oracle/i.test(lower)) {
            // 排除故事神谕小剧场常驻透明 fetch 旁观帧 (soThrFetchObserverInstall -> wrapped)，避免误抢其他脚本/插件的外部直连请求
            const isOracleObserverOnly = hostSenderIdx < 0 &&
                /\bwrapped\b/.test(line) &&
                !candidateLines.some(l => /story-oracle/i.test(l) && /\b(callDirect|streamDirect|callProfile|callProfileStream|soModeSend|soThrPreset|generateReply|runFix|diagnose|soScan)\b/i.test(l));
            if (isOracleObserverOnly) {
                continue;
            }
        }
        deepestThirdParty = name;
        knownTier2Key = identifyKnownTier2Ext(lower);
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
    const { kind, transport, payload, init, stack, sourceHint = '' } = ctx;
    const { sample, firstSystem, lastSystem, hasBaiBaiMainInjection } = samplePayloadText(payload);
    const toolNames = Array.isArray(payload?.tools)
        ? payload.tools.map(t => t?.function?.name || t?.name || '').filter(Boolean)
        : [];

    const origin = resolveOriginatorFromStack(stack);
    const isAcuSymbol = Boolean(init && typeof init === 'object' && init[ACU_INTERNAL_FETCH_SYMBOL]);
    const hasTurnTools = toolNames.some(name => /^turn_\d+/i.test(name));

    // 预先计算第二梯队代表性插件的提示词指纹（兼顾断栈场景与本地反代无栈模式）
    const isAutoRewritePrompt =
        firstSystem.includes('你是一位严苛但极具洞察力的小说主审编辑') ||
        firstSystem.includes('你是一位冷酷、毒舌、极度挑剔的资深文学盲审评委') ||
        firstSystem.includes('你是一位严苛的文字核查总编') ||
        sample.includes('[重写阶段最高优先级覆盖指令]') ||
        sample.includes('[双模型重写阶段指令]') ||
        sample.includes('对【待审初稿】逐项诊断并产出具体的审稿修改单') ||
        sample.includes('请担任毒舌去AI味审校编辑');

    const isBaiBaiImagePrompt =
        sample.includes('为上方已完结的「目标正文」提取插画分镜') ||
        sample.includes('输出配套的视觉分镜') ||
        sample.includes('【输出前思考清单】') ||
        sample.includes('【角色固定外貌库】') ||
        sample.includes('[NovelAI 4.5/V5 Prompt Specification]') ||
        sample.includes('[COMPANION ILLUSTRATION') ||
        sample.includes('你是外貌 tag 转换器') ||
        sample.includes('你是严谨的漫画分镜师与生图提示词编写员') ||
        /【本次只重写第\s*\d+\s*张的提示词】/.test(sample) ||
        firstSystem.includes('你是 ComfyUI API 格式工作流的动态参数定位器') ||
        sample.includes('角色参考：柏宝书本次未提供') ||
        (sample.includes('提取插画分镜') && sample.includes('<thinking>'));

    const isBaiBaiInkwellPrompt =
        sample.includes('<rewrite_reasoning_protocol>') ||
        sample.includes('你是小说与角色扮演文本改写助手。你必须按用户标注返回段落级替换补丁') ||
        sample.includes('请根据标注生成当前楼层的段落替换补丁。');

    const isMemoryTablePrompt =
        firstSystem.includes('现在你是一个专业的表格整理助手') ||
        (sample.includes('<整理规则>') && sample.includes('<当前表格>') && sample.includes('<新的表格>'));

    const isHoraePrompt =
        sample.includes('禁止输出 agenda/costume/location/atmosphere/characters') ||
        (sample.includes('<horaesummary>') && /总结|摘要|压缩|summary/i.test(sample));

    const isSevenDaysCalPrompt =
        firstSystem.includes('你是一个客观的第三方叙事记录员') && sample.includes('时间锚点:');

    const isStoryOraclePrompt =
        sample.includes('<FixedReply>') ||
        sample.includes('<fix_think>') ||
        sample.includes('<FixedSpan>') ||
        sample.includes('<StorySequence>') ||
        (sample.includes('<StoryPlan>') && /引导方案|当前故事|铺垫/.test(sample)) ||
        (sample.includes('<CharBrief>') && sample.includes('<CharDraft>'));

    // 1. 龙血玄黄·数据库 (AlbusKen/shujuku)
    // 注意：部分第三方插件（如 墨韵校样 Auto-Rewrite-Studio、故事神谕 Story Oracle）也会借用 Symbol.for('acu.internal-generation-fetch')
    // 以避免被 shujuku 的零层拦截器劫持，因此仅在调用栈未指向其他扩展且非其他插件专属提示词时，才将 isAcuSymbol 归为龙血数据库。
    const isTrustedAcuSymbol =
        isAcuSymbol &&
        !origin.knownTier2Key &&
        !origin.thirdPartyExt &&
        !origin.isBaiBaiOrigin &&
        !origin.isLwbOrigin &&
        !isAutoRewritePrompt &&
        !isBaiBaiImagePrompt &&
        !isBaiBaiInkwellPrompt &&
        !isStoryOraclePrompt;
    const isAcuCrossfireProxy =
        (kind === 'rerank' && typeof payload?.instruction === 'string' && /纪要条目|交火/.test(payload.instruction)) ||
        /交火模式纪要索引召回/.test(sample);
    if (isTrustedAcuSymbol || hasTurnTools || origin.isAcuOrigin || isAcuCrossfireProxy) {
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
    // 严格区分“柏宝书后台任务”、“同作者柏宝绘 (ST-BaiBai-Image，同样使用 <nvwa_standalone_core> 破限头)”
    // 以及“柏宝书注入到主对话中的私密简报/旁注说明”，禁止用宽泛关键词 '柏宝书' 匹配。
    const isBaiBaiSiblingCandidate =
        origin.knownTier2Key === 'baibai-image' ||
        isBaiBaiImagePrompt ||
        origin.knownTier2Key === 'baibai-inkwell' ||
        isBaiBaiInkwellPrompt;
    const isBaiBaiTaskPrompt =
        !isBaiBaiSiblingCandidate && (
            firstSystem.includes('<nvwa_standalone_core>') ||
            (!hasBaiBaiMainInjection && (
                sample.includes('你是严谨的剧情记忆整理员') ||
                (lastSystem.includes('【输出前核查】') && lastSystem.includes('【检查记录与最终结果输出协议】')) ||
                (sample.includes('INTENT:') && sample.includes('Q1:') && /检索|query|重写/i.test(sample))
            ))
        );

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

    // 4. 第二梯队社区主流插件精准识别（含流式直连 /api/backends/chat-completions/generate 放行，避免被主对话流式兜底误吞）
    const extHint = origin.thirdPartyStackHint || '';

    // 4.1 柏宝绘 (ST-BaiBai-Image) — 允许 currentPreset 模式经酒馆助手 generate 走主预设链路时仍准确归类，并支持 ComfyUI / NovelAI 生图端点
    if (origin.knownTier2Key === 'baibai-image' || isBaiBaiImagePrompt) {
        let taskLabel = '柏宝绘-分镜/提示词';
        const reqUrl = String(ctx.url || '');
        const isStoryboardAutoTag =
            sample.includes('视觉分镜') ||
            sample.includes('插画分镜') ||
            sample.includes('【输出前思考清单】');
        if (kind === 'image') {
            if (/encode-vibe/i.test(reqUrl)) {
                taskLabel = '柏宝绘-Vibe编码';
            } else if (/comfy/i.test(reqUrl)) {
                taskLabel = '柏宝绘-ComfyUI生图';
            } else if (/generate-image|novelai/i.test(reqUrl)) {
                taskLabel = '柏宝绘-NovelAI生图';
            } else {
                taskLabel = '柏宝绘-生图';
            }
        } else if (/回复[“"]ok[”"]两个字符即可/.test(sample)) {
            taskLabel = '柏宝绘-连通测试';
        } else if (firstSystem.includes('ComfyUI API 格式工作流的动态参数定位器') || /comfyWorkflowAssistant/i.test(extHint)) {
            taskLabel = '柏宝绘-工作流配置';
        } else if (/【本次只重写第\s*\d+\s*张的提示词】/.test(sample) || /requestSlotTag|slotPlan/i.test(extHint)) {
            taskLabel = '柏宝绘-提示词重写';
        } else if (!isStoryboardAutoTag && /charAnchors|外貌提取|外观提取|角色锚点|你是外貌\s*tag\s*转换器/i.test(`${extHint}\n${sample}`)) {
            taskLabel = '柏宝绘-角色外观提取';
        } else if (/漫画|MOSS\s*分镜|pages\[\]|你是严谨的漫画分镜师/i.test(sample)) {
            taskLabel = '柏宝绘-漫画分镜';
        }
        return {
            sourceId: 'other-ext',
            sourceLabel: '柏宝绘',
            taskLabel,
            badgeClass: 'stti-badge-aux',
        };
    }

    // 4.1b 柏宝砚 (ST-BaiBai-Inkwell) — 楼层段落级精修改写，避免与同作者柏宝书破限头碰撞
    if ((origin.knownTier2Key === 'baibai-inkwell' && !origin.isMainChatHostFlow) || (isBaiBaiInkwellPrompt && !origin.isMainChatHostFlow)) {
        const taskLabel = /回复[“"]ok[”"]两个字符即可/.test(sample)
            ? '柏宝砚-连通测试'
            : '柏宝砚-段落改写';
        return {
            sourceId: 'other-ext',
            sourceLabel: '柏宝砚',
            taskLabel,
            badgeClass: 'stti-badge-aux',
        };
    }

    // 4.2 墨韵校样 / 正文重写·审校工作台 (SillyTavern-Auto-Rewrite-Studio)
    if ((origin.knownTier2Key === 'auto-rewrite-studio' && !origin.isMainChatHostFlow) || (isAutoRewritePrompt && !origin.isMainChatHostFlow)) {
        let taskLabel = '墨韵校样-审校任务';
        if (/ai-analyzer/i.test(extHint) || firstSystem.includes('资深文学盲审评委') || firstSystem.includes('文字核查总编') || sample.includes('<verdict>')) {
            taskLabel = '墨韵校样-对比盲审';
        } else if (/critic-engine/i.test(extHint) || firstSystem.includes('小说主审编辑') || /审稿修改单|毒舌去AI味审校编辑|只审稿、不代写全文/.test(sample)) {
            taskLabel = '墨韵校样-审稿评析';
        } else if (/rewriter/i.test(extHint) || /重写阶段最高优先级覆盖指令|双模型重写阶段指令|彻底重写本轮正文|AI 味偏重/.test(sample)) {
            taskLabel = '墨韵校样-正文重写';
        }
        return {
            sourceId: 'other-ext',
            sourceLabel: '墨韵校样',
            taskLabel,
            badgeClass: 'stti-badge-aux',
        };
    }

    // 4.3 记忆增强表格 (st-memory-enhancement)
    if ((origin.knownTier2Key === 'memory-enhancement' && !origin.isMainChatHostFlow) || (isMemoryTablePrompt && !origin.isMainChatHostFlow)) {
        let taskLabel = '记忆表格-填表更新';
        if (isMemoryTablePrompt || /重整理|重新生成完整表格|rebuild/i.test(`${extHint}\n${sample}`)) {
            taskLabel = '记忆表格-重建/整理';
        } else if (/总结|摘要|summary/i.test(sample)) {
            taskLabel = '记忆表格-总结';
        }
        return {
            sourceId: 'other-ext',
            sourceLabel: '记忆表格',
            taskLabel,
            badgeClass: 'stti-badge-aux',
        };
    }

    // 4.4 Horae - 时光记忆 (SillyTavern-Horae)
    if ((origin.knownTier2Key === 'horae' && !origin.isMainChatHostFlow) || (isHoraePrompt && !origin.isMainChatHostFlow)) {
        let taskLabel = 'Horae-时光任务';
        if (kind === 'embedding') {
            taskLabel = 'Horae-向量嵌入';
        } else if (kind === 'rerank') {
            taskLabel = 'Horae-记忆重排';
        } else if (/queryRewrite|查询重写/i.test(`${extHint}\n${sample}`)) {
            taskLabel = 'Horae-Query重写';
        } else if (sample.includes('禁止输出 agenda/costume/location/atmosphere/characters') || /scanHistory/i.test(extHint)) {
            taskLabel = 'Horae-历史扫描';
        } else if (/compressSelectedTimelineEvents/i.test(extHint) || /事件压缩|时光压缩|合并以下事件/.test(sample)) {
            taskLabel = 'Horae-时光压缩';
        } else if (/analyzeMessageWithAI/i.test(extHint)) {
            taskLabel = 'Horae-消息分析';
        } else if (sample.includes('<horaesummary>') || /总结|摘要|summary/i.test(sample)) {
            taskLabel = 'Horae-记忆总结';
        }
        return {
            sourceId: 'other-ext',
            sourceLabel: 'Horae',
            taskLabel,
            badgeClass: 'stti-badge-aux',
        };
    }

    // 4.5 构画 (ST-SevenDaysCal)
    if ((origin.knownTier2Key === 'sevendayscal' && !origin.isMainChatHostFlow) || (isSevenDaysCalPrompt && !origin.isMainChatHostFlow)) {
        let taskLabel = '构画-剧情助手';
        if (isSevenDaysCalPrompt || /第三方叙事记录员|时间锚点:/.test(sample)) {
            taskLabel = '构画-记忆摘要';
        } else if (/大纲|outline/i.test(`${extHint}\n${sample}`)) {
            taskLabel = '构画-大纲推演';
        } else if (/小剧场|theater/i.test(`${extHint}\n${sample}`)) {
            taskLabel = '构画-小剧场';
        } else if (/日程|黄历|事件线|almanac|calendar|dashed/i.test(`${extHint}\n${sample}`)) {
            taskLabel = '构画-日程/事件线';
        } else if (/账本|ledger/i.test(`${extHint}\n${sample}`)) {
            taskLabel = '构画-状态记录';
        }
        return {
            sourceId: 'other-ext',
            sourceLabel: '构画',
            taskLabel,
            badgeClass: 'stti-badge-aux',
        };
    }

    // 4.6 Amily2号助手 (ST-Amily2-Chat-Optimisation)
    if (origin.knownTier2Key === 'amily2' && !origin.isMainChatHostFlow) {
        let taskLabel = 'Amily2-辅助任务';
        if (kind === 'embedding') {
            taskLabel = 'Amily2-向量嵌入';
        } else if (kind === 'rerank') {
            taskLabel = 'Amily2-记忆重排';
        } else if (/JqyhApi|PlotOpt/i.test(extHint)) {
            taskLabel = 'Amily2-剧情优化';
        } else if (/NccsApi|TableModule|table-/i.test(extHint)) {
            taskLabel = 'Amily2-表格管理';
        } else if (/Ngms_api|NeiGe|summarizer|progressive-memory|historiograph/i.test(extHint)) {
            taskLabel = 'Amily2-记忆总结';
        } else if (/SybdApi|SuperMemory|Hanlinyuan|rag-/i.test(extHint)) {
            taskLabel = 'Amily2-超级记忆/检索';
        } else if (/cwb_|CharacterWorldBook/i.test(extHint)) {
            taskLabel = 'Amily2-角色世界书';
        } else if (/auto-char-card/i.test(extHint)) {
            taskLabel = 'Amily2-角色卡生成';
        } else if (/ConcurrentApi/i.test(extHint)) {
            taskLabel = 'Amily2-并发任务';
        }
        return {
            sourceId: 'other-ext',
            sourceLabel: 'Amily2',
            taskLabel,
            badgeClass: 'stti-badge-aux',
        };
    }

    // 4.6b 故事神谕 (Story Oracle) — 放行小剧场/直连流式发包，避免被主对话流式兜底或 acu Symbol 误判
    if ((origin.knownTier2Key === 'story-oracle' && !origin.isMainChatHostFlow) || (isStoryOraclePrompt && !origin.isMainChatHostFlow)) {
        let taskLabel = '故事神谕-剧情问答';
        if (sample.includes('<FixedReply>') || sample.includes('<fix_think>') || sample.includes('<FixedSpan>') || /runFix|fixReply|applyFix|校正模式/i.test(`${extHint}\n${sample.slice(0, 600)}`)) {
            taskLabel = '故事神谕-校正';
        } else if (/soThr|theater|小剧场/i.test(`${extHint}\n${sample.slice(0, 600)}`)) {
            taskLabel = '故事神谕-小剧场';
        } else if (sample.includes('<StoryPlan>') || sample.includes('<StorySequence>')) {
            taskLabel = '故事神谕-剧情参谋';
        } else if (sample.includes('<CharBrief>') || sample.includes('<CharDraft>') || /锻造工序|角色工坊/i.test(sample)) {
            taskLabel = '故事神谕-角色工坊';
        } else if (/diagnose|诊断模式|MVU 变量修复助手|【自动诊断】/i.test(`${extHint}\n${sample}`)) {
            taskLabel = '故事神谕-状态诊断';
        } else if (/soScan|scanLore|世界书模式|世界书扫描/i.test(`${extHint}\n${sample.slice(0, 600)}`)) {
            taskLabel = '故事神谕-世界书';
        }
        return {
            sourceId: 'other-ext',
            sourceLabel: '故事神谕',
            taskLabel,
            badgeClass: 'stti-badge-aux',
        };
    }

    // 4.7 狐神抚预设内置脚本副任务（🦊玄狐・狐神撫，支持 generation_id、iframe 来源提示与真实提示词签名三重识别；排除主对话注入块）
    const genId = typeof payload?.generation_id === 'string' ? payload.generation_id : '';
    const isFoxIframeHint = /狐神|玄狐|xuanhu/i.test(String(sourceHint || ''));
    const isFoxJudgePrompt = sample.includes('你是狐神抚，现在要执行【五狐裁决】') || sample.includes('【五狐分身】');
    const isFoxSummaryPrompt = firstSystem.includes('你是全文大总结模型。') || sample.includes('【大总结提示词');
    const isFoxBeatPrompt =
        sample.includes('你是用户画像深度分析师') ||
        sample.includes('你是用户偏好分析师') ||
        (sample.includes('用户对刚生成的AI回复不满意') && sample.includes('狐神抚'));
    const isFoxMemoryAnalyzePrompt =
        sample.includes('你是长期记忆库管理助手。你必须维护一个结构化长期记忆库。') ||
        sample.includes('【狐忆提取详细程度控制】') ||
        (sample.includes('【已有剧情摘要与本次目标】') && sample.includes('【已有长期记忆】'));
    const isFoxMemoryCompressPrompt =
        sample.includes('请立刻输出记忆压缩信息句（禁止寒暄、禁止标签、禁止解释）') ||
        (sample.includes('===== 召回记忆素材 =====') && sample.includes('===== 人设档案 ====='));
    const isFoxPushPrompt =
        sample.includes('你是剧情大纲润色、记忆召回与注意事项整理助手。') ||
        (sample.includes('===== 记忆数据 =====') && sample.includes('【记忆库召回内容】'));
    const isFoxParallelPrompt =
        sample.includes('【平行世界思考 · 核心规则】') ||
        sample.includes('【平行世界生成前思考】');
    const isFoxOutlinePrompt = sample.includes('【狐构跨模块补充资料');
    const isFoxAuxPrompt =
        !origin.isMainChatHostFlow && (
            isFoxJudgePrompt ||
            isFoxSummaryPrompt ||
            isFoxBeatPrompt ||
            isFoxMemoryAnalyzePrompt ||
            isFoxMemoryCompressPrompt ||
            isFoxPushPrompt ||
            isFoxParallelPrompt ||
            isFoxOutlinePrompt
        );

    if (/^xuanhu_/i.test(genId) || isFoxAuxPrompt || (isFoxIframeHint && !origin.isMainChatHostFlow)) {
        let taskLabel = '狐神抚-副任务';
        if (kind === 'embedding') {
            taskLabel = '狐神抚-狐忆向量';
        } else if (kind === 'rerank') {
            taskLabel = '狐神抚-狐忆重排';
        } else if (/^xuanhu_fox_judge/i.test(genId) || isFoxJudgePrompt) {
            taskLabel = '狐神抚-五狐裁决';
        } else if (/^xuanhu_full_summary/i.test(genId) || isFoxSummaryPrompt) {
            taskLabel = '狐神抚-全文大总结';
        } else if (/^xuanhu_outline_generate/i.test(genId) || isFoxOutlinePrompt) {
            taskLabel = '狐神抚-狐构大纲';
        } else if (/^xuanhu_beat_mode/i.test(genId) || isFoxBeatPrompt) {
            taskLabel = '狐神抚-拷打/偏好分析';
        } else if (/^xuanhu_fox_memory_compress/i.test(genId) || isFoxMemoryCompressPrompt) {
            taskLabel = '狐神抚-狐忆压缩';
        } else if (/^xuanhu_fox_memory/i.test(genId) || isFoxMemoryAnalyzePrompt) {
            taskLabel = '狐神抚-狐忆分析';
        } else if (/^xuanhu_fox_push/i.test(genId) || isFoxPushPrompt) {
            taskLabel = '狐神抚-狐忆推进';
        } else if (/^xuanhu_husou_search/i.test(genId)) {
            taskLabel = '狐神抚-狐搜';
        } else if (/^xuanhu_parallel_world/i.test(genId) || isFoxParallelPrompt) {
            taskLabel = '狐神抚-平行世界';
        }
        return {
            sourceId: 'other-ext',
            sourceLabel: '狐神抚',
            taskLabel,
            badgeClass: 'stti-badge-aux',
        };
    }

    // 4.8 卢克之光 (副 API 前置清洗 / 去清水化 / 战术破甲 / 词表扫描 / 连通测试，支持 __ar6SubApi、调用栈、iframe 与提示词四重识别)
    const isLukerSubApiInit = Boolean(init && typeof init === 'object' && init.__ar6SubApi);
    const isLukerSubApiStack = Array.isArray(stack) && stack.some(l =>
        /\b(subApiRawFetch|subApiCallOnce|subApiSendViaStProxy|subApiSendRequestSingle|subApiRunPool)\b/.test(String(l)),
    );
    const isLukerSubApiPrompt =
        sample.includes('[AR6_SUB_INTERNAL]') ||
        sample.includes('[AR6_WH_SCANNER_V1]');
    const isLukerIframeHint = /卢克之光|luker/i.test(String(sourceHint || ''));

    if (
        isLukerSubApiInit ||
        isLukerSubApiStack ||
        isLukerSubApiPrompt ||
        (isLukerIframeHint && !origin.isMainChatHostFlow)
    ) {
        let taskLabel = '卢克之光-副API';
        if (kind === 'embedding') {
            taskLabel = '卢克之光-向量';
        } else if (kind === 'rerank') {
            taskLabel = '卢克之光-重排';
        } else if (sample.includes('[AR6_WH_SCANNER_V1]')) {
            taskLabel = '卢克之光-词表扫描';
        } else if (sample.length < 400 && /\b(ok|pong|ping|test)\b|连通|测试/i.test(sample)) {
            taskLabel = '卢克之光-副API测试';
        } else if (/战术|破甲|拒答|诊断|撞墙|tact/i.test(sample)) {
            taskLabel = '卢克之光-战术破甲';
        } else if (/还原|去清水|润色|解包|恢复|后置|unmask/i.test(sample)) {
            taskLabel = '卢克之光-副API去清水化';
        } else if (/脱敏|掩码|前置|隐喻|替换|清洗|洗白|状态栏/i.test(sample)) {
            taskLabel = '卢克之光-副API前置清洗';
        }
        return {
            sourceId: 'other-ext',
            sourceLabel: '卢克之光',
            taskLabel,
            badgeClass: 'stti-badge-aux',
        };
    }

    // 4.8b GG缓存探针 (GG跳蛋缓存等脚本通过隐藏 about:blank iframe 发的 [[PG_CACHE_CTRL:probe=1,...]]，不误伤带 replay=1 的真实主对话)
    if (/\[\[PG_CACHE_CTRL:[^\]]*\bprobe=1\b/i.test(sample)) {
        return {
            sourceId: 'other-ext',
            sourceLabel: 'GG缓存',
            taskLabel: 'GG缓存-探针',
            badgeClass: 'stti-badge-aux',
        };
    }

    // 4.8c MagVarUpdate (MVU 变量更新脚本，经酒馆助手静默生成发出；放在故事神谕之后避免吞掉故事神谕 MVU 自动诊断)
    const isMagVarUpdateStack = Array.isArray(stack) && stack.some(l => /MagVarUpdate/i.test(String(l)));
    if (isMagVarUpdateStack && !origin.isMainChatHostFlow) {
        return {
            sourceId: 'other-ext',
            sourceLabel: 'MVU 变量更新',
            taskLabel: 'MVU-变量更新',
            badgeClass: 'stti-badge-aux',
        };
    }

    // 5. 向量 / 重排（其他插件或酒馆原生）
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
    if (kind === 'image') {
        return {
            sourceId: 'other-ext',
            sourceLabel: '图像生成',
            taskLabel: '生图请求',
            badgeClass: 'stti-badge-aux',
        };
    }

    // 6. 其他第三方扩展自动识别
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
