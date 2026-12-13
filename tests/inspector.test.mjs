import test from 'node:test';
import assert from 'node:assert/strict';

import { redactText, redactUrl, sanitizeHeaders, sanitizePayload } from '../core/redact.js';
import { ACU_INTERNAL_FETCH_SYMBOL, classifyRequest, matchAiEndpoint } from '../core/classify.js';
import { createSseAccumulator, detectServerTransformHints, extractRequestInput, parseJsonResponse, splitInlineThinkBlocks } from '../core/parser.js';
import { createTrafficStore } from '../core/interceptor.js';

function makeSseResponse(chunks, contentType = 'text/event-stream; charset=utf-8', status = 200) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        start(controller) {
            for (const c of chunks) {
                controller.enqueue(encoder.encode(c));
            }
            controller.close();
        },
    });
    return new Response(stream, { status, headers: { 'Content-Type': contentType } });
}

test('redact: 彻底脱敏所有常见 Key、Header、URL 参数与 custom_include_headers', () => {
    const safeHeaders = sanitizeHeaders({
        Authorization: 'Bearer sk-proj-1234567890abcdef',
        'x-api-key': 'sk-demo-secret99999999',
        'x-goog-api-key': 'AIzaSyD1234567890abcdefghij12345',
        'Content-Type': 'application/json',
    });
    assert.equal(safeHeaders.Authorization, '[REDACTED]');
    assert.equal(safeHeaders['x-api-key'], '[REDACTED]');
    assert.equal(safeHeaders['x-goog-api-key'], '[REDACTED]');
    assert.equal(safeHeaders['Content-Type'], 'application/json');

    assert.equal(
        redactUrl('https://user:pass@proxy.example.com/v1/models:generateContent?key=AIzaSyD1234567890abcdefghij12345'),
        'https://REDACTED@proxy.example.com/v1/models:generateContent?key=%5BREDACTED%5D',
    );

    const payload = sanitizePayload({
        chat_completion_source: 'custom',
        custom_url: 'https://user:pass@proxy.example.com/v1',
        proxy_password: 'sk-super-secret-password',
        custom_include_headers: JSON.stringify({ Authorization: 'Bearer sk-9876543210abcdef', 'X-Trace': 'ok' }),
        messages: [{ role: 'user', content: 'leak test Bearer sk-abcdef1234567890' }],
    });

    assert.equal(payload.proxy_password, '[REDACTED]');
    assert.equal(payload.custom_url, 'https://REDACTED@proxy.example.com/v1');
    assert.ok(!payload.custom_include_headers.includes('sk-9876543210abcdef'));
    assert.ok(payload.custom_include_headers.includes('[REDACTED]'));
    assert.ok(!payload.messages[0].content.includes('sk-abcdef1234567890'));
    assert.ok(!redactText('AIzaSyD1234567890abcdefghij12345').includes('AIza'));
});

test('parser: Chat Completions / Messages / Responses / Gemini 多协议流式与非流式还原', () => {
    // 1. OpenAI SSE (reasoning_content + content + tool_calls + usage)
    const oai = createSseAccumulator();
    oai.pushText(
        'data: {"choices":[{"delta":{"reasoning_content":"先分析局势"}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"你好，世界！"}}]}\n\n' +
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"soliumbra_reply","arguments":"{\\"text\\":"}}]}}]}\n\n' +
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"喵\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":213921,"completion_tokens":7559}}\n\n' +
        'data: [DONE]\n\n',
    );
    const oaiRes = oai.finish();
    assert.equal(oaiRes.reasoning, '先分析局势');
    assert.equal(oaiRes.rawText, '你好，世界！');
    assert.equal(oaiRes.toolCalls.length, 1);
    assert.equal(oaiRes.toolCalls[0].function.name, 'soliumbra_reply');
    assert.equal(oaiRes.toolCalls[0].function.arguments, '{"text":"喵"}');
    assert.equal(oaiRes.usage.promptTokens, 213921);

    // 2. Messages API SSE
    const msgSse = createSseAccumulator();
    msgSse.pushText(
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n' +
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"深度思考中"}}\n\n' +
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"原始回复文本"}}\n\n' +
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":128}}\n\n',
    );
    const msgRes = msgSse.finish();
    assert.equal(msgRes.reasoning, '深度思考中');
    assert.equal(msgRes.rawText, '原始回复文本');
    assert.equal(msgRes.finishReason, 'end_turn');

    // 3. Gemini Native JSON (thought: true + text + functionCall)
    const gem = parseJsonResponse({
        candidates: [{
            finishReason: 'STOP',
            content: {
                parts: [
                    { text: 'Gemini内部思考', thought: true },
                    { text: '最终正文' },
                    { functionCall: { name: 'updateTable', args: { row: 1 } } },
                ],
            },
        }],
        usageMetadata: { promptTokenCount: 12000, candidatesTokenCount: 300, thoughtsTokenCount: 80 },
    });
    assert.equal(gem.reasoning, 'Gemini内部思考');
    assert.equal(gem.rawText, '最终正文');
    assert.equal(gem.toolCalls[0].function.name, 'updateTable');
    assert.equal(gem.usage.reasoningTokens, 80);

    // 4. Inline <think_nya> 拆分，同时保留原文不丢字符
    const split = splitInlineThinkBlocks('<think_nya>小猫思考</think_nya><game>正文内容</game>');
    assert.equal(split.reasoning, '小猫思考');
    assert.equal(split.contentWithoutThink, '<game>正文内容</game>');
});

test('parser: 超长 12 万字大卡输入完整保留，不发生任何截断或 [Object] 折叠', () => {
    const hugeContent = '世界书设定条目：'.repeat(15000); // 120,000 chars
    const info = extractRequestInput({
        model: 'pg-gemini-4-hydrogen',
        stream: true,
        messages: [
            { role: 'system', content: hugeContent },
            { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ctx', arguments: '{"deep":{"nested":true}}' } }] },
        ],
    });
    assert.equal(info.messages[0].content.length, hugeContent.length);
    assert.equal(info.messages[1].toolCalls[0].function.arguments, '{"deep":{"nested":true}}');
    assert.ok(info.totalInputChars >= 120000);
});

test('shujuku 兼容：loading_order 链底拦截 + 零层接管取消 + pristineFetch_ACU + 直连协议', async () => {
    const receivedSymbols = [];
    const mockHost = {
        location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
        fetch: async (input, init) => {
            receivedSymbols.push(Boolean(init && init[ACU_INTERNAL_FETCH_SYMBOL]));
            const url = typeof input === 'string' ? input : input.url;
            if (url.includes('/messages')) {
                return new Response(JSON.stringify({
                    content: [{ type: 'text', text: '{"table":"updated"}' }],
                    usage: { input_tokens: 5000, output_tokens: 200 },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return makeSseResponse([
                'data: {"choices":[{"delta":{"content":"数据库接管后的完整原始正文"}}]}\n\n',
                'data: [DONE]\n\n',
            ]);
        },
    };

    // 1. 我们的扩展先安装 (loading_order = 1)
    const store = createTrafficStore({ maxRecords: 20 });
    store.install(mockHost);

    // 2. 模拟 shujuku (loading_order = 200) 在我们之上安装 host-generation-interceptor
    const ACU_MARKER = '__acuHostGenerationInterceptor__';
    const belowAcu = mockHost.fetch;
    let acuTakeoverActive = true;
    const acuWrapper = function (input, init) {
        if (init && init[ACU_INTERNAL_FETCH_SYMBOL]) {
            return belowAcu.call(this || mockHost, input, init);
        }
        if (acuTakeoverActive && String(input).includes('/api/backends/chat-completions/generate')) {
            const err = new Error('酒馆原发送已取消，本轮由数据库处理。');
            err.name = 'AbortError';
            err.code = 'ACU_HOST_GENERATION_INTERCEPTED';
            return Promise.reject(err);
        }
        return belowAcu.call(this || mockHost, input, init);
    };
    Object.defineProperty(acuWrapper, ACU_MARKER, { value: { original: belowAcu } });
    mockHost.fetch = acuWrapper;

    // 2A. 模拟酒馆原发送被 shujuku 零层接管取消：不应在我们的记录里留下报错垃圾
    await assert.rejects(
        () => mockHost.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify({ model: 'main', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        }),
        { code: 'ACU_HOST_GENERATION_INTERCEPTED' },
    );
    assert.equal(store.getRecords().length, 0);

    // 2B. 模拟 shujuku 的 pristineFetch_ACU（只剥离 ACU_MARKER，打上 Symbol 标记后走我们的 wrapper）
    const pristineSend = mockHost.fetch[ACU_MARKER].original;
    const resp1 = await pristineSend.call(mockHost, '/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model: 'pg-gemini-4-hydrogen',
            stream: true,
            messages: [{ role: 'user', content: '继续剧情' }],
        }),
        [ACU_INTERNAL_FETCH_SYMBOL]: true,
    });
    // 验证调用方拿到的响应流完好无损
    const consumerText = await resp1.text();
    assert.ok(consumerText.includes('数据库接管后的完整原始正文'));
    // 验证 Symbol 被原样透传到了最底层 fetch
    assert.equal(receivedSymbols[0], true);

    // 2C. 模拟 shujuku 直连外部 Messages 协议填表
    const resp2 = await pristineSend.call(mockHost, 'https://api.provider.example/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': 'sk-demo-secret-key-123456' },
        body: JSON.stringify({
            model: 'demo-messages-model',
            stream: false,
            system: '你是数据库填表助手，请执行 tableEdit',
            messages: [{ role: 'user', content: '更新角色状态表' }],
        }),
        [ACU_INTERNAL_FETCH_SYMBOL]: true,
    });
    const directBody = await resp2.json();
    assert.equal(directBody.content[0].text, '{"table":"updated"}');

    // 等待异步旁路读取落盘
    await new Promise(r => setTimeout(r, 30));

    const recs = store.getRecords();
    assert.equal(recs.length, 2);

    // 最新一条是外部直连填表
    assert.equal(recs[0].sourceId, 'shujuku');
    assert.equal(recs[0].taskLabel, '数据库-填表/更新');
    assert.equal(recs[0].transport, 'direct-external');
    assert.equal(recs[0].requestHeaders['x-api-key'], '[REDACTED]');
    assert.equal(recs[0].rawReply, '{"table":"updated"}');

    // 前一条是零层接管流式正文
    assert.equal(recs[1].sourceId, 'shujuku');
    assert.equal(recs[1].rawReply, '数据库接管后的完整原始正文');
    assert.equal(recs[1].status, 'success');

    // 2D. 模拟 shujuku 卸载拦截器，验证我们的拦截器依然存活
    if (mockHost.fetch === acuWrapper) mockHost.fetch = acuWrapper[ACU_MARKER].original;
    const resp3 = await mockHost.fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        body: JSON.stringify({
            model: 'pg-gemini-3.8-flash',
            stream: false,
            messages: [{ role: 'system', content: '<nvwa_standalone_core>\n你是严谨的剧情记忆整理员' }],
        }),
    });
    await resp3.text();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(store.getRecords().length, 3);
    assert.equal(store.getRecords()[0].sourceId, 'baibai');
    assert.equal(store.getRecords()[0].taskLabel, '柏宝书-单楼摘要');

    // 验证导出的 JSON 和 Markdown 不含任何明文 Key，同时保留目标域名便于安全核查
    const exportedJson = store.buildSafeExportJson();
    assert.ok(!exportedJson.includes('sk-demo-secret-key-123456'));
    assert.ok(exportedJson.includes('api.provider.example'));
    const exportedMd = store.buildSafeExportMarkdown();
    assert.ok(exportedMd.includes('数据库接管后的完整原始正文'));
    assert.ok(!exportedMd.includes('sk-demo-secret-key-123456'));
});

test('classify & match: 正确匹配各类端点与忽略无关请求', () => {
    assert.equal(matchAiEndpoint('/api/chats/get', 'POST').capture, false);
    assert.equal(matchAiEndpoint('/api/backends/chat-completions/generate', 'POST').capture, true);
    assert.equal(matchAiEndpoint('https://proxy.example.com/v1/embeddings', 'POST').kind, 'embedding');
    assert.equal(matchAiEndpoint('https://proxy.example.com/v1/rerank', 'POST').kind, 'rerank');

    const cls = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { messages: [{ role: 'system', content: 'INTENT: 检索记忆\nQ1: ...' }], stream: false },
        init: {},
        stack: ['at rewriteQuery (http://127.0.0.1:8000/scripts/extensions/third-party/ST-BaiBai-Book/dist/index.js:1:1)'],
    });
    assert.equal(cls.sourceId, 'baibai');
    assert.equal(cls.taskLabel, '柏宝书-Query重写');

    // 回归测试 1：主对话里带有柏宝书注入的旁注/私密简报，绝不能被误判为「柏宝书-记忆任务」
    const mainWithBaiBaiInject = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: true,
            messages: [
                { role: 'system', content: '你是一个角色扮演助手。' },
                { role: 'user', content: '你好' },
                { role: 'system', content: '【柏宝书旁注读取与正文分工】\n〔记忆系统私密简报｜仅你可见〕\n当前地点：王都' },
            ],
        },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:240:28)',
            'at window.fetch (http://127.0.0.1:8000/scripts/extensions/third-party/JS-Slash-Runner/dist/index.js:74:1)',
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:1200:25)',
        ],
    });
    assert.equal(mainWithBaiBaiInject.sourceId, 'main');
    assert.equal(mainWithBaiBaiInject.taskLabel, '主对话');

    // 回归测试 2：其他第三方插件（如导演系统）读到含柏宝书旁注的聊天上下文，应按真实插件目录名归类
    const otherExtWithBaiBaiText = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            messages: [
                { role: 'system', content: '请推进剧情事件。参考：柏宝书旁注记录...' },
                { role: 'user', content: '生成随机事件' },
            ],
        },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:240:28)',
            'at triggerEvent (http://127.0.0.1:8000/scripts/extensions/third-party/random-event-director/index.js:88:12)',
        ],
    });
    assert.equal(otherExtWithBaiBaiText.sourceId, 'other-ext');
    assert.equal(otherExtWithBaiBaiText.sourceLabel, 'random-event-director');

    // 回归测试 3：装了 shujuku 时，普通主对话仅经过 shujuku 的 fetch 透传包装帧，不能误判为龙血数据库
    const mainPassingThroughShujuku = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: true, messages: [{ role: 'user', content: '普通聊天' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:240:28)',
            'at wrapper (http://127.0.0.1:8000/scripts/extensions/third-party/shujuku/index.js:55:10)',
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:1200:25)',
        ],
    });
    assert.equal(mainPassingThroughShujuku.sourceId, 'main');
    assert.equal(mainPassingThroughShujuku.taskLabel, '主对话');
});

test('parser: 准确检测酒馆后端二次转换提示并提取 custom_include_body / custom_exclude_body', () => {
    const info = extractRequestInput({
        chat_completion_source: 'custom',
        model: 'pg-gemini-4-hydrogen',
        custom_prompt_post_processing: 'merge',
        custom_include_body: '{"reasoning_effort":"high"}',
        custom_exclude_body: 'presence_penalty\nfrequency_penalty',
        messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(info.customIncludeBody, '{"reasoning_effort":"high"}');
    assert.equal(info.customExcludeBody, 'presence_penalty\nfrequency_penalty');

    const customHints = detectServerTransformHints({
        chat_completion_source: 'custom',
        custom_prompt_post_processing: 'merge',
        custom_include_body: '{"reasoning_effort":"high"}',
        custom_exclude_body: 'presence_penalty',
    }, 'tavern-backend');
    assert.equal(customHints.length, 3);
    assert.ok(customHints[0].includes('merge'));

    const googleHints = detectServerTransformHints({
        chat_completion_source: 'makersuite',
    }, 'tavern-backend');
    assert.equal(googleHints.length, 1);
    assert.ok(googleHints[0].includes('Gemini'));

    // 外部直连不经酒馆后端转换，不应出现后端转换提示
    assert.deepEqual(detectServerTransformHints({
        chat_completion_source: 'makersuite',
        custom_prompt_post_processing: 'merge',
    }, 'direct-external'), []);
});
