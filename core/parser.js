/**
 * 多协议请求输入提取 & 流式/非流式原始响应解析器。
 * 兼容：
 * - OpenAI Chat Completions (含酒馆后端转发)
 * - OpenAI Responses API (/responses)
 * - Messages API (/messages)
 * - Gemini Native / Interactions API (:generateContent / :streamGenerateContent / /interactions)
 * - Embeddings / Rerank / 文本补全 / 纯文本报错
 */

/**
 * 将各种协议的消息内容规范化为可读字符串。
 * @param {unknown} content
 * @returns {string}
 */
export function stringifyContent(content) {
    if (content === null || content === undefined) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map(part => {
                if (typeof part === 'string') return part;
                if (!part || typeof part !== 'object') return String(part ?? '');
                if (part.type === 'text' && typeof part.text === 'string') return part.text;
                if (part.type === 'thinking' && typeof part.thinking === 'string') return `[thinking]\n${part.thinking}`;
                if (part.type === 'image_url') {
                    const rawUrl = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url || '(embedded)';
                    if (typeof rawUrl === 'string' && /^data:/i.test(rawUrl) && rawUrl.length > 256) {
                        const commaIdx = rawUrl.indexOf(',');
                        const prefix = commaIdx > 0 && commaIdx < 80 ? rawUrl.slice(0, commaIdx + 1) : 'data:...';
                        return `[image_url: ${prefix}... (已折叠 ${rawUrl.length} 字符)]`;
                    }
                    return `[image_url: ${rawUrl}]`;
                }
                if (part.type === 'image') return `[image: ${part.source?.media_type || 'embedded'}]`;
                if (part.inline_data && typeof part.inline_data.data === 'string' && part.inline_data.data.length > 256) {
                    return `[inline_data: ${part.inline_data.mime_type || 'binary'} (已折叠 ${part.inline_data.data.length} 字符)]`;
                }
                if (part.inlineData && typeof part.inlineData.data === 'string' && part.inlineData.data.length > 256) {
                    return `[inlineData: ${part.inlineData.mimeType || 'binary'} (已折叠 ${part.inlineData.data.length} 字符)]`;
                }
                if (part.type === 'tool_use') return `[tool_use: ${part.name}]\n${JSON.stringify(part.input ?? {}, null, 2)}`;
                if (part.type === 'tool_result') return `[tool_result: ${part.tool_use_id || ''}]\n${stringifyContent(part.content)}`;
                if (typeof part.text === 'string') return part.thought ? `[thought]\n${part.text}` : part.text;
                if (part.functionCall) return `[functionCall: ${part.functionCall.name}]\n${JSON.stringify(part.functionCall.args ?? {}, null, 2)}`;
                if (part.functionResponse) return `[functionResponse: ${part.functionResponse.name}]\n${JSON.stringify(part.functionResponse.response ?? {}, null, 2)}`;
                return JSON.stringify(part, null, 2);
            })
            .join('\n');
    }
    if (typeof content === 'object') {
        return JSON.stringify(content, null, 2);
    }
    return String(content);
}

/**
 * 从任意协议的请求体中提取结构化消息列表与参数摘要。
 * @param {any} payload
 * @returns {{
 *   model: string,
 *   stream: boolean,
 *   messages: Array<{ index: number, role: string, name?: string, content: string, toolCalls?: any[], chars: number }>,
 *   tools: any[],
 *   params: Record<string, unknown>,
 *   totalInputChars: number,
 * }}
 */
export function extractRequestInput(payload) {
    if (!payload || typeof payload !== 'object') {
        return {
            model: '',
            stream: false,
            messages: [],
            tools: [],
            params: {},
            totalInputChars: 0,
        };
    }

    const messages = [];
    const pushMsg = (role, content, extra = {}) => {
        const text = stringifyContent(content);
        const toolCalls = Array.isArray(extra.toolCalls) ? extra.toolCalls : undefined;
        const toolChars = toolCalls ? JSON.stringify(toolCalls).length : 0;
        messages.push({
            index: messages.length,
            role: String(role || 'unknown'),
            ...(extra.name ? { name: String(extra.name) } : {}),
            content: text,
            ...(toolCalls ? { toolCalls } : {}),
            chars: text.length + toolChars,
        });
    };

    // system / system_instruction / instructions 顶层系统提示
    if (payload.system !== undefined && payload.system !== null && payload.system !== '') {
        pushMsg('system', payload.system);
    }
    if (payload.system_instruction) {
        pushMsg('system', payload.system_instruction.parts ?? payload.system_instruction);
    }
    if (typeof payload.instructions === 'string' && payload.instructions) {
        pushMsg('system', payload.instructions);
    }
    if (typeof payload.instruction === 'string' && payload.instruction) {
        pushMsg('instruction', payload.instruction);
    }

    // OpenAI / Messages / ST Chat Completions messages
    if (Array.isArray(payload.messages)) {
        for (const m of payload.messages) {
            if (!m || typeof m !== 'object') continue;
            pushMsg(m.role, m.content, {
                name: m.name || m.tool_call_id,
                toolCalls: m.tool_calls,
            });
        }
    } else if (Array.isArray(payload.contents)) {
        // Gemini native contents
        for (const c of payload.contents) {
            if (!c || typeof c !== 'object') continue;
            pushMsg(c.role || 'user', c.parts ?? c.content);
        }
    } else if (payload.input !== undefined) {
        // OpenAI Responses API / Embeddings / NovelAI Image
        if (typeof payload.input === 'string') {
            pushMsg('input', payload.input);
            if (typeof payload.parameters?.negative_prompt === 'string' && payload.parameters.negative_prompt) {
                pushMsg('negative_prompt', payload.parameters.negative_prompt);
            }
        } else if (Array.isArray(payload.input)) {
            for (const item of payload.input) {
                if (typeof item === 'string') pushMsg('input', item);
                else if (item && typeof item === 'object') {
                    pushMsg(item.role || item.type || 'input', item.content ?? item.arguments ?? item.output ?? item);
                }
            }
        }
    } else if (typeof payload.prompt === 'string') {
        // Text Completion / Image Caption / SD
        pushMsg('prompt', payload.prompt);
    } else if (typeof payload.searchText === 'string') {
        // SillyTavern / Luker / TauriTavern /api/vector/query & query-multi
        pushMsg('query', payload.searchText);
    } else if (Array.isArray(payload.items) && payload.items.length > 0) {
        // SillyTavern / Luker / TauriTavern /api/vector/insert & /api/backends/kobold/embed
        payload.items.forEach((item, idx) => {
            pushMsg(`item#${idx + 1}`, typeof item === 'string' ? item : item?.text ?? item);
        });
    } else if (typeof payload.query === 'string') {
        // Rerank / Vector query
        pushMsg('query', payload.query);
        if (Array.isArray(payload.documents)) {
            payload.documents.forEach((doc, idx) => {
                pushMsg(`doc#${idx + 1}`, typeof doc === 'string' ? doc : doc?.text ?? doc);
            });
        }
    }

    const tools = Array.isArray(payload.tools) ? payload.tools : [];
    const totalInputChars =
        messages.reduce((sum, m) => sum + m.chars, 0) +
        (tools.length ? JSON.stringify(tools).length : 0);

    const paramKeys = [
        'chat_completion_source',
        'model',
        'stream',
        'temperature',
        'max_tokens',
        'max_completion_tokens',
        'max_output_tokens',
        'top_p',
        'top_k',
        'presence_penalty',
        'frequency_penalty',
        'reasoning_effort',
        'enable_thinking',
        'tool_choice',
        'response_format',
        'top_n',
        'topK',
        'threshold',
        'collectionId',
        'source',
        'return_documents',
        'encoding_format',
        'dimensions',
        'voice',
        'speed',
        'reverse_proxy',
        'custom_url',
        'custom_prompt_post_processing',
    ];
    const params = {};
    for (const k of paramKeys) {
        if (payload[k] !== undefined && payload[k] !== '') {
            params[k] = payload[k];
        }
    }

    return {
        model: String(payload.model || payload.deployment || ''),
        stream: Boolean(payload.stream),
        messages,
        tools,
        params,
        totalInputChars,
        customIncludeBody: typeof payload.custom_include_body === 'string' ? payload.custom_include_body.trim() : '',
        customExcludeBody: typeof payload.custom_exclude_body === 'string' ? payload.custom_exclude_body.trim() : '',
    };
}

/**
 * 检测经酒馆后端转发的请求是否会在 Node 服务端经历二次协议转换或后处理。
 * @param {any} payload
 * @param {'tavern-backend' | 'direct-external'} transport
 * @returns {string[]}
 */
export function detectServerTransformHints(payload, transport) {
    if (transport !== 'tavern-backend' || !payload || typeof payload !== 'object') {
        return [];
    }
    const hints = [];
    const source = String(payload.chat_completion_source || '').toLowerCase();

    if (source === 'makersuite' || source === 'vertexai') {
        hints.push(`原生 ${source} 源：酒馆后端发送前会将 messages 转换为 Gemini 原生 contents / systemInstruction / generationConfig 格式`);
    } else if (source === 'claude') {
        hints.push('原生 Messages 协议源：酒馆后端发送前会拆分顶层 system 并按配置注入缓存断点等协议字段');
    } else if (['ai21', 'mistralai', 'cohere', 'xai', 'deepseek', 'minimax'].includes(source)) {
        hints.push(`原生 ${source} 源：酒馆后端发送前会按该服务商规则转换/合并消息结构`);
    }

    const postProc = String(payload.custom_prompt_post_processing || '').trim();
    if (postProc && postProc.toLowerCase() !== 'none') {
        hints.push(`提示词后处理（${postProc}）：酒馆后端发送前会对 messages 执行相邻角色合并/调整`);
    }

    if (typeof payload.custom_include_body === 'string' && payload.custom_include_body.trim()) {
        hints.push('custom_include_body：酒馆后端发送前会将下方附加参数解析并合并进最终请求体');
    }

    if (typeof payload.custom_exclude_body === 'string' && payload.custom_exclude_body.trim()) {
        hints.push('custom_exclude_body：酒馆后端发送前会从最终请求体中剔除指定字段');
    }

    return hints;
}

/**
 * 从原始正文中拆分内联 <think> / <thinking> / <think_nya> / <think_fox(~)> / <lk_cot> / <fix_think> / <thought> 思考块（保留原始全文不丢任何字符）。
 * @param {string} rawText
 * @param {string} existingReasoning
 * @returns {{ reasoning: string, contentWithoutThink: string }}
 */
export function splitInlineThinkBlocks(rawText, existingReasoning = '') {
    if (!rawText) {
        return { reasoning: existingReasoning, contentWithoutThink: '' };
    }
    const found = [];
    const cleaned = rawText.replace(/<(think|thinking|think_nya|think_fox~?|lk_cot|fix_think|thought)(?=[\s>])[^>]*>([\s\S]*?)<\/\1>/gi, (_, tag, inner) => {
        if (inner && inner.trim()) {
            found.push(inner.trim());
        }
        return '';
    });
    const mergedReasoning = [existingReasoning, ...found].filter(Boolean).join('\n\n---\n\n');
    return {
        reasoning: mergedReasoning,
        contentWithoutThink: cleaned.trim(),
    };
}

/**
 * 归一化各家 API 的 token usage 对象。
 * @param {any} raw
 * @returns {{ promptTokens?: number, completionTokens?: number, totalTokens?: number, reasoningTokens?: number, cachedTokens?: number } | null}
 */
export function normalizeUsage(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const promptTokens = raw.prompt_tokens ?? raw.input_tokens ?? raw.promptTokenCount;
    const completionTokens = raw.completion_tokens ?? raw.output_tokens ?? raw.candidatesTokenCount;
    const totalTokens = raw.total_tokens ?? raw.totalTokenCount ?? (
        Number.isFinite(promptTokens) && Number.isFinite(completionTokens)
            ? promptTokens + completionTokens
            : undefined
    );
    const reasoningTokens =
        raw.completion_tokens_details?.reasoning_tokens ??
        raw.output_tokens_details?.reasoning_tokens ??
        raw.thoughtsTokenCount;
    const cachedTokens =
        raw.prompt_tokens_details?.cached_tokens ??
        raw.cache_read_input_tokens ??
        raw.cachedContentTokenCount;
    const cacheCreationTokens =
        raw.cache_creation_input_tokens ??
        raw.prompt_tokens_details?.cache_creation_tokens;

    if (
        promptTokens === undefined &&
        completionTokens === undefined &&
        totalTokens === undefined
    ) {
        return null;
    }

    const out = {};
    if (Number.isFinite(promptTokens)) out.promptTokens = promptTokens;
    if (Number.isFinite(completionTokens)) out.completionTokens = completionTokens;
    if (Number.isFinite(totalTokens)) out.totalTokens = totalTokens;
    if (Number.isFinite(reasoningTokens)) out.reasoningTokens = reasoningTokens;
    if (Number.isFinite(cachedTokens)) out.cachedTokens = cachedTokens;
    if (Number.isFinite(cacheCreationTokens)) out.cacheCreationTokens = cacheCreationTokens;
    return Object.keys(out).length ? out : null;
}

/**
 * 将上游/后端 JSON 或 SSE 事件中的 error 字段归一化为带真实错误码（如 [503 UNAVAILABLE] / [429]）的可读字符串。
 * @param {unknown} errField
 * @returns {string}
 */
function formatStructuredError(errField) {
    if (!errField) return '';
    if (typeof errField === 'string') return errField;
    if (typeof errField !== 'object') return String(errField);
    const errObj = /** @type {Record<string, any>} */ (errField);
    const code = errObj.code;
    const status = typeof errObj.status === 'string' && errObj.status.trim() ? errObj.status.trim() : '';
    const msg = typeof errObj.message === 'string' && errObj.message.trim()
        ? errObj.message.trim()
        : JSON.stringify(errObj);
    const tagParts = [];
    if (code !== undefined && code !== null && code !== '' && !String(msg).includes(String(code))) {
        tagParts.push(String(code));
    }
    if (status && !String(msg).includes(status) && String(code ?? '') !== status) {
        tagParts.push(status);
    }
    return tagParts.length ? `[${tagParts.join(' ')}] ${msg}` : msg;
}

/**
 * 解析非流式 JSON 响应。
 * @param {any} data
 * @param {{ ok?: boolean }} [options]
 * @returns {{ rawText: string, reasoning: string, toolCalls: any[], usage: any, finishReason: string, errorMessage: string }}
 */
export function parseJsonResponse(data, options = {}) {
    const result = {
        rawText: '',
        reasoning: '',
        toolCalls: [],
        usage: null,
        finishReason: '',
        errorMessage: '',
    };

    if (!data || typeof data !== 'object') {
        result.rawText = typeof data === 'string' ? data : '';
        return result;
    }

    if (data.error) {
        result.errorMessage = formatStructuredError(data.error);
    } else {
        const hasNormalOutput = Boolean(
            (Array.isArray(data.choices) && data.choices.length > 0) ||
            Array.isArray(data.content) ||
            typeof data.content === 'string' ||
            (Array.isArray(data.candidates) && data.candidates.length > 0) ||
            Array.isArray(data.output) ||
            Array.isArray(data.outputs) ||
            Array.isArray(data.results) ||
            Array.isArray(data.data?.results) ||
            (Array.isArray(data.data) && data.data.length > 0) ||
            (Array.isArray(data.embeddings) && data.embeddings.length > 0) ||
            Array.isArray(data.embedding?.values),
        );
        if (options.ok === false || !hasNormalOutput) {
            const topMsg =
                (typeof data.message === 'string' && data.message.trim()) ||
                (typeof data.msg === 'string' && data.msg.trim()) ||
                (typeof data.detail === 'string' && data.detail.trim()) ||
                (Array.isArray(data.detail) ? JSON.stringify(data.detail) : '');
            if (topMsg) {
                const code = data.code ?? data.err_code ?? data.error_code;
                result.errorMessage =
                    code !== undefined && code !== null && code !== '' && code !== 0 && !topMsg.includes(String(code))
                        ? `[${code}] ${topMsg}`
                        : topMsg;
            }
        }
    }

    result.usage = normalizeUsage(data.usage ?? data.usageMetadata ?? data.meta?.tokens ?? data.meta?.billed_units);

    // 1. OpenAI Chat Completions / Text Completions
    if (Array.isArray(data.choices) && data.choices.length > 0) {
        const choice = data.choices[0];
        result.finishReason = String(choice?.finish_reason || '');
        const msg = choice?.message;
        if (msg) {
            if (typeof msg.reasoning_content === 'string') result.reasoning = msg.reasoning_content;
            else if (typeof msg.reasoning === 'string') result.reasoning = msg.reasoning;
            result.rawText = stringifyContent(msg.content);
            if (Array.isArray(msg.tool_calls)) {
                result.toolCalls = msg.tool_calls;
            }
        } else if (typeof choice?.text === 'string') {
            result.rawText = choice.text;
        }
        // TauriTavern 非静默请求失败时会以 HTTP 200 返回 id="tauritavern-error-..." 的合成错误补全
        if (!result.errorMessage && typeof data.id === 'string' && data.id.startsWith('tauritavern-error-')) {
            result.errorMessage = result.rawText || 'TauriTavern 上游生成失败';
        }
        return result;
    }

    // 2. Messages API (content blocks)
    if (Array.isArray(data.content)) {
        result.finishReason = String(data.stop_reason || '');
        const textParts = [];
        const thinkParts = [];
        for (const block of data.content) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'text' && typeof block.text === 'string') {
                textParts.push(block.text);
            } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
                thinkParts.push(block.thinking);
            } else if (block.type === 'tool_use') {
                result.toolCalls.push({
                    id: block.id,
                    type: 'function',
                    function: { name: block.name, arguments: JSON.stringify(block.input ?? {}, null, 2) },
                });
            }
        }
        result.rawText = textParts.join('');
        result.reasoning = thinkParts.join('\n');
        return result;
    }

    // 3. Gemini / Vertex Native (candidates / promptFeedback 拦截)
    if (Array.isArray(data.candidates) && data.candidates.length > 0) {
        const cand = data.candidates[0];
        result.finishReason = String(cand?.finishReason || '');
        const parts = cand?.content?.parts;
        if (Array.isArray(parts)) {
            const textParts = [];
            const thinkParts = [];
            for (const p of parts) {
                if (!p || typeof p !== 'object') continue;
                if (typeof p.text === 'string') {
                    if (p.thought) thinkParts.push(p.text);
                    else textParts.push(p.text);
                } else if (p.functionCall) {
                    result.toolCalls.push({
                        type: 'function',
                        function: {
                            name: p.functionCall.name,
                            arguments: JSON.stringify(p.functionCall.args ?? {}, null, 2),
                        },
                    });
                }
            }
            result.rawText = textParts.join('');
            result.reasoning = thinkParts.join('\n');
        }
        if (!result.errorMessage && !result.rawText && result.toolCalls.length === 0 && data.promptFeedback?.blockReason) {
            result.errorMessage = `[BLOCKED] ${data.promptFeedback.blockReason}`;
        }
        return result;
    }
    if (!result.errorMessage && data.promptFeedback?.blockReason) {
        result.errorMessage = `[BLOCKED] ${data.promptFeedback.blockReason}`;
        return result;
    }

    // 4. OpenAI Responses API / Gemini Interactions API (output / outputs)
    const outputs = Array.isArray(data.output) ? data.output : Array.isArray(data.outputs) ? data.outputs : null;
    if (outputs) {
        result.finishReason = String(data.status || '');
        const textParts = [];
        const thinkParts = [];
        for (const item of outputs) {
            if (!item || typeof item !== 'object') continue;
            if (item.type === 'message' && Array.isArray(item.content)) {
                for (const c of item.content) {
                    if (typeof c?.text === 'string') textParts.push(c.text);
                }
            } else if (item.type === 'text' && typeof item.text === 'string') {
                textParts.push(item.text);
            } else if (item.type === 'reasoning' || item.type === 'thought') {
                if (typeof item.text === 'string') thinkParts.push(item.text);
                else if (Array.isArray(item.summary)) {
                    for (const s of item.summary) {
                        if (typeof s?.text === 'string') thinkParts.push(s.text);
                    }
                }
            } else if (item.type === 'function_call') {
                result.toolCalls.push({
                    id: item.call_id || item.id,
                    type: 'function',
                    function: {
                        name: item.name,
                        arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}, null, 2),
                    },
                });
            }
        }
        result.rawText = textParts.join('');
        result.reasoning = thinkParts.join('\n');
        return result;
    }

    // 5. Rerank / Embeddings / SillyTavern simple text
    if (Array.isArray(data.results)) {
        result.rawText = JSON.stringify(data.results, null, 2);
        return result;
    }
    if (Array.isArray(data.data?.results)) {
        result.rawText = JSON.stringify(data.data.results, null, 2);
        return result;
    }
    if (Array.isArray(data.data) && data.data[0] && ('relevance_score' in data.data[0] || 'relevanceScore' in data.data[0] || 'score' in data.data[0])) {
        result.rawText = JSON.stringify(data.data, null, 2);
        return result;
    }
    if (Array.isArray(data.data) && Array.isArray(data.data[0]?.embedding)) {
        result.rawText = `[Embedding 向量返回：${data.data.length} 条，维度 ${data.data[0].embedding.length}]`;
        return result;
    }
    if (Array.isArray(data.embeddings) && data.embeddings.length > 0) {
        const firstVec = Array.isArray(data.embeddings[0])
            ? data.embeddings[0]
            : (Array.isArray(data.embeddings[0]?.values) ? data.embeddings[0].values : null);
        if (firstVec) {
            result.rawText = `[Embedding 向量返回：${data.embeddings.length} 条，维度 ${firstVec.length}]`;
            return result;
        }
    }
    if (Array.isArray(data.embedding?.values)) {
        result.rawText = `[Embedding 向量返回：1 条，维度 ${data.embedding.values.length}]`;
        return result;
    }
    // 6. 生图后端 JSON 返回（ComfyUI ST 代理 / OpenAI Images / SD WebUI）
    if (typeof data.format === 'string' && typeof data.data === 'string' && data.data.length > 0) {
        result.rawText = `[生图返回：${data.format}，图像数据已折叠]`;
        return result;
    }
    if (Array.isArray(data.data) && data.data.length > 0 && ('b64_json' in data.data[0] || 'revised_prompt' in data.data[0])) {
        const revised = data.data.map(item => item?.revised_prompt).filter(Boolean).join('\n');
        result.rawText = revised
            ? `[生图返回：${data.data.length} 张图像]\n${revised}`
            : `[生图返回：${data.data.length} 张图像]`;
        return result;
    }
    if (Array.isArray(data.images) && data.images.length > 0 && typeof data.images[0] === 'string') {
        result.rawText = `[生图返回：${data.images.length} 张图像]`;
        return result;
    }
    if (typeof data.caption === 'string') {
        result.rawText = data.caption;
        return result;
    }
    if (Array.isArray(data.metadata) && Array.isArray(data.hashes)) {
        result.rawText = `[向量检索命中：${data.hashes.length} 条]\n${JSON.stringify(data.metadata.slice(0, 10), null, 2)}`;
        return result;
    }
    if (typeof data.content === 'string') {
        result.rawText = data.content;
        return result;
    }

    return result;
}

/**
 * 创建流式 SSE 增量聚合器（支持 Chat Completions / Responses / Messages / Gemini SSE）。
 */
export function createSseAccumulator() {
    let text = '';
    let reasoning = '';
    let finishReason = '';
    let errorMessage = '';
    let usage = null;
    let chunkCount = 0;
    let sawDone = false;

    /** @type {Map<number, { id: string, type: string, function: { name: string, arguments: string } }>} */
    const toolCallsByIndex = new Map();
    const contentBlocksByIndex = new Map();

    const feedEvent = (eventType, payloadText) => {
        if (!payloadText) return;
        if (payloadText === '[DONE]') {
            sawDone = true;
            return;
        }
        let json;
        try {
            json = JSON.parse(payloadText);
        } catch {
            return;
        }
        chunkCount += 1;

        const evtType = json?.type || eventType;
        if (evtType === 'message_stop' || evtType === 'response.completed') {
            sawDone = true;
        }

        if (json?.error) {
            errorMessage = formatStructuredError(json.error);
        } else if (typeof json?.id === 'string' && json.id.startsWith('tauritavern-error-')) {
            const ttErr = json?.choices?.[0]?.delta?.content ?? json?.choices?.[0]?.message?.content;
            errorMessage = typeof ttErr === 'string' && ttErr.trim() ? ttErr.trim() : 'TauriTavern 上游流式生成失败';
        } else if (!text && json?.promptFeedback?.blockReason) {
            errorMessage = `[BLOCKED] ${json.promptFeedback.blockReason}`;
        }

        const u = normalizeUsage(json?.usage ?? json?.usageMetadata ?? json?.message?.usage ?? json?.response?.usage);
        if (u) usage = { ...(usage || {}), ...u };

        // 1. OpenAI Chat Completions SSE
        if (Array.isArray(json?.choices) && json.choices.length > 0) {
            const choice = json.choices[0];
            if (choice?.finish_reason) finishReason = String(choice.finish_reason);
            const delta = choice?.delta;
            if (delta && typeof delta === 'object') {
                if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
                else if (typeof delta.reasoning === 'string') reasoning += delta.reasoning;
                if (typeof delta.content === 'string') text += delta.content;
                if (Array.isArray(delta.tool_calls)) {
                    for (const tc of delta.tool_calls) {
                        let idx;
                        if (typeof tc.index === 'number') {
                            idx = tc.index;
                        } else if (tc.id) {
                            const matched = [...toolCallsByIndex.entries()].find(([, v]) => v.id === tc.id);
                            idx = matched ? matched[0] : toolCallsByIndex.size;
                        } else if (!tc.function?.name && toolCallsByIndex.size > 0) {
                            // 兼容部分反代续传 arguments 分片时省略 index 与 id
                            idx = Math.max(...toolCallsByIndex.keys());
                        } else {
                            idx = toolCallsByIndex.size;
                        }
                        const entry = toolCallsByIndex.get(idx) || {
                            id: '',
                            type: 'function',
                            function: { name: '', arguments: '' },
                        };
                        if (tc.id) entry.id = tc.id;
                        if (tc.type) entry.type = tc.type;
                        if (tc.function?.name) {
                            // 兼容部分反代每片重复携带完整 function.name 而非增量片段
                            if (!entry.function.name) {
                                entry.function.name = tc.function.name;
                            } else if (entry.function.name !== tc.function.name) {
                                entry.function.name += tc.function.name;
                            }
                        }
                        if (tc.function?.arguments) entry.function.arguments += tc.function.arguments;
                        toolCallsByIndex.set(idx, entry);
                    }
                }
            } else if (choice?.message) {
                const parsed = parseJsonResponse(json);
                if (parsed.rawText) text += parsed.rawText;
                if (parsed.reasoning) reasoning += parsed.reasoning;
                for (const tc of parsed.toolCalls) {
                    toolCallsByIndex.set(toolCallsByIndex.size, tc);
                }
            } else if (typeof choice?.text === 'string') {
                text += choice.text;
            }
            return;
        }

        // 2. Messages API SSE
        const type = json?.type || eventType;
        if (type === 'content_block_start' && json.content_block) {
            const idx = json.index ?? contentBlocksByIndex.size;
            contentBlocksByIndex.set(idx, json.content_block);
            if (json.content_block.type === 'tool_use') {
                toolCallsByIndex.set(idx, {
                    id: json.content_block.id || '',
                    type: 'function',
                    function: { name: json.content_block.name || '', arguments: '' },
                });
            }
            return;
        }
        if (type === 'content_block_delta' && json.delta) {
            if (json.delta.type === 'text_delta' && typeof json.delta.text === 'string') {
                text += json.delta.text;
            } else if (json.delta.type === 'thinking_delta' && typeof json.delta.thinking === 'string') {
                reasoning += json.delta.thinking;
            } else if (json.delta.type === 'input_json_delta' && typeof json.delta.partial_json === 'string') {
                const idx = json.index ?? 0;
                const entry = toolCallsByIndex.get(idx);
                if (entry) entry.function.arguments += json.delta.partial_json;
            }
            return;
        }
        if (type === 'message_delta' && json.delta?.stop_reason) {
            finishReason = String(json.delta.stop_reason);
            return;
        }

        // 3. OpenAI Responses SSE
        if (type === 'response.output_text.delta' && typeof json.delta === 'string') {
            text += json.delta;
            return;
        }
        if ((type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') && typeof json.delta === 'string') {
            reasoning += json.delta;
            return;
        }
        if (type === 'response.output_item.added' && json.item?.type === 'function_call') {
            const idx = json.output_index ?? toolCallsByIndex.size;
            toolCallsByIndex.set(idx, {
                id: json.item.call_id || json.item.id || '',
                type: 'function',
                function: { name: json.item.name || '', arguments: json.item.arguments || '' },
            });
            return;
        }
        if (type === 'response.function_call_arguments.delta' && typeof json.delta === 'string') {
            const idx = json.output_index ?? 0;
            const entry = toolCallsByIndex.get(idx);
            if (entry) entry.function.arguments += json.delta;
            return;
        }
        if (type === 'response.completed' && json.response) {
            finishReason = String(json.response.status || 'completed');
            return;
        }

        // 4. Gemini Native SSE (candidates)
        if (Array.isArray(json?.candidates) && json.candidates.length > 0) {
            const parsed = parseJsonResponse(json);
            if (parsed.rawText) text += parsed.rawText;
            if (parsed.reasoning) reasoning += parsed.reasoning;
            if (parsed.finishReason) finishReason = parsed.finishReason;
            for (const tc of parsed.toolCalls) {
                toolCallsByIndex.set(toolCallsByIndex.size, tc);
            }
            return;
        }

        // 5. Gemini Interactions SSE
        if (type === 'content.delta' && json.delta) {
            if (json.delta.type === 'text' && typeof json.delta.text === 'string') text += json.delta.text;
            else if (json.delta.type === 'thought' && typeof json.delta.thought === 'string') reasoning += json.delta.thought;
        }
    };

    let buffer = '';
    let currentEvent = '';

    const pushText = (chunk) => {
        buffer += chunk;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) {
                currentEvent = '';
                continue;
            }
            if (line.startsWith('event:')) {
                currentEvent = line.slice(6).trim();
                continue;
            }
            if (line.startsWith('data:')) {
                feedEvent(currentEvent, line.slice(5).trim());
            }
        }
    };

    const snapshotToolCalls = () => [...toolCallsByIndex.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => ({
            id: v.id,
            type: v.type,
            function: {
                name: v.function?.name || '',
                arguments: v.function?.arguments || '',
            },
        }));

    const finish = () => {
        if (buffer.trim()) {
            const line = buffer.trim();
            if (line.startsWith('data:')) {
                feedEvent(currentEvent, line.slice(5).trim());
            } else if (chunkCount === 0) {
                // 兼容某些接口虽然标了 stream:true 但实际返回整块 JSON
                try {
                    const obj = JSON.parse(line);
                    const parsed = parseJsonResponse(obj);
                    text = parsed.rawText;
                    reasoning = parsed.reasoning;
                    finishReason = parsed.finishReason;
                    errorMessage = parsed.errorMessage;
                    usage = parsed.usage;
                    for (const tc of parsed.toolCalls) {
                        toolCallsByIndex.set(toolCallsByIndex.size, tc);
                    }
                } catch {
                    // 非 JSON 文本直接保留
                    if (!text) text = line;
                }
            }
            buffer = '';
        }

        const toolCalls = snapshotToolCalls();

        return {
            rawText: text,
            reasoning,
            toolCalls,
            usage,
            finishReason,
            errorMessage,
            chunkCount,
            sawDone,
        };
    };

    const peek = () => ({
        rawText: text,
        reasoning,
        toolCalls: snapshotToolCalls(),
        chunkCount,
        sawDone,
        finishReason,
    });

    return { pushText, peek, finish };
}
