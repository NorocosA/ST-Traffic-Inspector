/**
 * 请求过滤与来源分类模块：
 * 识别酒馆主对话、百宝书 (ST-BaiBai-Book)、龙血玄黄·数据库 (AlbusKen/shujuku)、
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
 * 提取请求体中的文本样本，用于快速判断来源任务类型。
 * @param {any} payload
 * @returns {string}
 */
function samplePayloadText(payload) {
    if (!payload || typeof payload !== 'object') return '';
    const chunks = [];
    const pushText = (v) => {
        if (typeof v === 'string') chunks.push(v.slice(0, 1200));
        else if (Array.isArray(v)) {
            for (const part of v.slice(0, 4)) {
                if (typeof part === 'string') chunks.push(part.slice(0, 400));
                else if (part && typeof part.text === 'string') chunks.push(part.text.slice(0, 400));
                else if (part && typeof part.content === 'string') chunks.push(part.content.slice(0, 400));
            }
        }
    };

    if (typeof payload.system === 'string' || Array.isArray(payload.system)) pushText(payload.system);
    if (typeof payload.system_instruction === 'object') pushText(payload.system_instruction?.parts);
    if (typeof payload.instructions === 'string') pushText(payload.instructions);
    if (typeof payload.prompt === 'string') pushText(payload.prompt);

    if (Array.isArray(payload.messages) && payload.messages.length > 0) {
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

    return chunks.join('\n');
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
    const { kind, payload, init, stack } = ctx;
    const stackText = Array.isArray(stack) ? stack.join('\n') : '';
    const sample = samplePayloadText(payload);
    const toolNames = Array.isArray(payload?.tools)
        ? payload.tools.map(t => t?.function?.name || t?.name || '').filter(Boolean)
        : [];

    const isAcuSymbol = Boolean(init && typeof init === 'object' && init[ACU_INTERNAL_FETCH_SYMBOL]);
    const isAcuStack = /shujuku|_ACU\b|acu-/i.test(stackText);
    const hasTurnTools = toolNames.some(name => /^turn_\d+/i.test(name));

    // 1. 龙血玄黄·数据库 (AlbusKen/shujuku)
    if (isAcuSymbol || isAcuStack || hasTurnTools) {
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

    // 2. 百宝书 (ST-BaiBai-Book)
    const isBaiBaiStack = /ST-BaiBai-Book|baibai/i.test(stackText);
    const isBaiBaiPrompt =
        sample.includes('<nvwa_standalone_core>') ||
        sample.includes('你是严谨的剧情记忆整理员') ||
        sample.includes('柏宝书') ||
        sample.includes('INTENT:') && sample.includes('Q1:');

    if (isBaiBaiStack || isBaiBaiPrompt) {
        let taskLabel = '百宝书-记忆任务';
        if (kind === 'embedding') {
            taskLabel = '百宝书-向量嵌入';
        } else if (sample.includes('INTENT') && /检索|query|重写/i.test(sample)) {
            taskLabel = '百宝书-Query重写';
        } else if (/重摘要|高层总结|合并以下.*摘要|resummary/i.test(sample)) {
            taskLabel = '百宝书-重摘要压缩';
        } else if (sample.includes('你是严谨的剧情记忆整理员') || sample.includes('<nvwa_standalone_core>')) {
            taskLabel = '百宝书-单楼摘要';
        }
        return {
            sourceId: 'baibai',
            sourceLabel: '百宝书',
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

    // 4. 其他常见第三方扩展识别
    if (/story-oracle/i.test(stackText)) {
        return {
            sourceId: 'other-ext',
            sourceLabel: 'Story-Oracle',
            taskLabel: '扩展请求',
            badgeClass: 'stti-badge-aux',
        };
    }
    if (/summarize|memory/i.test(stackText) && !/openai\.js/i.test(stackText)) {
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
