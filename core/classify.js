/**
 * 请求过滤与来源分类模块：
 * 识别酒馆主对话、柏宝书 (ST-BaiBai-Book)、龙血玄黄·数据库 (AlbusKen/shujuku)、
 * 酒馆助手 (JS-Slash-Runner) 及各类直连/向量/重排请求。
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
 * 提取请求体中的文本样本与首条 system 文本，用于准确判断来源任务类型。
 * @param {any} payload
 * @returns {{ sample: string, firstSystem: string, lastSystem: string }}
 */
function samplePayloadText(payload) {
    if (!payload || typeof payload !== 'object') return { sample: '', firstSystem: '', lastSystem: '' };
    const chunks = [];
    let firstSystem = '';
    let lastSystem = '';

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

    const pushText = (v) => {
        const t = toText(v);
        if (t) chunks.push(t);
    };

    if (typeof payload.system === 'string' || Array.isArray(payload.system)) {
        const t = toText(payload.system);
        if (t) { firstSystem = firstSystem || t; lastSystem = t; chunks.push(t); }
    }
    if (typeof payload.system_instruction === 'object') pushText(payload.system_instruction?.parts);
    if (typeof payload.instructions === 'string') pushText(payload.instructions);
    if (typeof payload.prompt === 'string') pushText(payload.prompt);

    if (Array.isArray(payload.messages) && payload.messages.length > 0) {
        for (const m of payload.messages) {
            if (m?.role === 'system') {
                const t = toText(m.content);
                if (t) {
                    if (!firstSystem) firstSystem = t;
                    lastSystem = t;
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

    return { sample: chunks.join('\n'), firstSystem, lastSystem };
}

/**
 * 从 JS 调用栈提取真实发起请求的第三方扩展目录名（忽略透明 fetch 包装层）。
 * @param {string[]} stack
 * @returns {string}
 */
function extractThirdPartyExtensionFromStack(stack) {
    if (!Array.isArray(stack)) return '';
    const IGNORED = new Set([
        'st-traffic-inspector',
        'js-slash-runner',
        'st-baibai-book',
        'shujuku',
    ]);
    for (const line of stack) {
        const m = String(line).match(/\/scripts\/extensions\/third-party\/([^/?#]+)\//i);
        if (!m) continue;
        const rawName = decodeURIComponent(m[1]);
        if (!IGNORED.has(rawName.toLowerCase())) {
            return rawName;
        }
    }
    return '';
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
    const stackText = Array.isArray(stack) ? stack.join('\n') : '';
    const { sample, firstSystem, lastSystem } = samplePayloadText(payload);
    const toolNames = Array.isArray(payload?.tools)
        ? payload.tools.map(t => t?.function?.name || t?.name || '').filter(Boolean)
        : [];

    const hasMainChatHostFrame = /\/scripts\/openai\.js|sendOpenAIRequest/i.test(stackText);
    const isAcuSymbol = Boolean(init && typeof init === 'object' && init[ACU_INTERNAL_FETCH_SYMBOL]);
    const hasTurnTools = toolNames.some(name => /^turn_\d+/i.test(name));
    // 注意：shujuku 的 host-generation-interceptor 会包装全局 fetch 做透传，因此主对话的调用栈里也可能出现 shujuku 帧；
    // 只有带内部 Symbol、turn_ 工具、直连/向量端点，或调用栈无主对话透传特征时，才认定为龙血数据库请求。
    const hasAcuFrame = /\/third-party\/[^/]*shujuku[^/]*\/|_ACU\b/i.test(stackText);
    const isAcuDirectOrAux = hasAcuFrame && (
        transport === 'direct-external' ||
        kind === 'embedding' ||
        kind === 'rerank' ||
        !hasMainChatHostFrame
    );

    // 1. 龙血玄黄·数据库 (AlbusKen/shujuku)
    if (isAcuSymbol || hasTurnTools || isAcuDirectOrAux) {
        let taskLabel = '数据库请求';
        if (kind === 'embedding') taskLabel = '数据库-向量嵌入';
        else if (kind === 'rerank') taskLabel = '数据库-重排';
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
    const isBaiBaiStack = /\/third-party\/[^/]*ST-BaiBai-Book[^/]*\//i.test(stackText);
    const hasBaiBaiMainInjection =
        sample.includes('【柏宝书旁注读取与正文分工】') ||
        sample.includes('〔记忆系统私密简报｜仅你可见〕');
    const isBaiBaiTaskPrompt = !hasBaiBaiMainInjection && (
        firstSystem.includes('<nvwa_standalone_core>') ||
        sample.includes('你是严谨的剧情记忆整理员') ||
        (lastSystem.includes('【输出前核查】') && lastSystem.includes('【检查记录与最终结果输出协议】')) ||
        (sample.includes('INTENT:') && sample.includes('Q1:') && /检索|query|重写/i.test(sample))
    );

    if (isBaiBaiStack || isBaiBaiTaskPrompt) {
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

    // 3. 向量 / 重排（其他插件或酒馆原生）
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

    // 4. 其他第三方扩展自动识别（优先按真实调用栈目录名标注）
    const extDirName = extractThirdPartyExtensionFromStack(stack);
    if (extDirName) {
        return {
            sourceId: 'other-ext',
            sourceLabel: extDirName,
            taskLabel: `${extDirName}`,
            badgeClass: 'stti-badge-aux',
        };
    }
    if (/story-oracle/i.test(stackText)) {
        return {
            sourceId: 'other-ext',
            sourceLabel: 'Story-Oracle',
            taskLabel: '扩展请求',
            badgeClass: 'stti-badge-aux',
        };
    }
    if (/\/extensions\/(memory|summarize)\//i.test(stackText)) {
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

    const isQuietOrNonStream = payload?.stream === false;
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
