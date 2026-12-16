import test from 'node:test';
import assert from 'node:assert/strict';

import { extractRequestSecrets, redactText, redactUrl, sanitizeHeaders, sanitizePayload } from '../core/redact.js';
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

test('redact: 按凭证类型（不依赖前缀）彻底脱敏 Header、URL、JSON 字段、上下文文本、请求级回显并折叠大图与向量数组', () => {
    // 1. Header 按语义类型脱敏（任意自定义前缀、无前缀、UUID 均可脱敏，且不误伤 idempotency-key）
    const safeHeaders = sanitizeHeaders({
        Authorization: 'Bearer customRelayToken_9f8e7d6c',
        'x-api-key': '550e8400-e29b-41d4-a716-446655440000',
        'x-goog-api-key': 'any-custom-provider-value-1234',
        'x-siliconflow-key': 'arbitraryKeyWithoutPrefix999',
        'ocp-apim-subscription-key': 'sub-key-abcdef123456',
        'idempotency-key': 'req-idem-001',
        'Content-Type': 'application/json',
    });
    assert.equal(safeHeaders.Authorization, '[REDACTED]');
    assert.equal(safeHeaders['x-api-key'], '[REDACTED]');
    assert.equal(safeHeaders['x-goog-api-key'], '[REDACTED]');
    assert.equal(safeHeaders['x-siliconflow-key'], '[REDACTED]');
    assert.equal(safeHeaders['ocp-apim-subscription-key'], '[REDACTED]');
    assert.equal(safeHeaders['idempotency-key'], 'req-idem-001');
    assert.equal(safeHeaders['Content-Type'], 'application/json');

    // 2. URL 按参数类型脱敏（含任意无前缀 key / signature 及内嵌账密，同时保留目标域名）
    assert.equal(
        redactUrl('https://user:pass@proxy.example.com/v1/models:generateContent?key=plainRelaySecret888&signature=sig123456789&alt=sse'),
        'https://REDACTED@proxy.example.com/v1/models:generateContent?key=%5BREDACTED%5D&signature=%5BREDACTED%5D&alt=sse',
    );

    // 3. JSON 字段按类型与父对象上下文脱敏，绝不误伤 max_tokens / prompt_tokens 或普通业务 key
    const payload = sanitizePayload({
        chat_completion_source: 'custom',
        custom_url: 'https://user:pass@proxy.example.com/v1',
        proxy_password: 'arbitrary-password-001',
        embeddingApiKey: 'cr_arbitrary_embed_secret_999',
        rerank_key: 'noPrefixRerankSecret777',
        api_keys: ['keyOne123456', 'keyTwo654321'],
        embeddingApi: { provider: 'siliconflow', url: 'https://relay.example.com/v1', key: 'anyPrefixRelaySecret12345' },
        characterStat: { key: 'HP', value: 100 },
        max_tokens: 4096,
        usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 },
        custom_include_headers: JSON.stringify({ Authorization: 'Bearer relay-secret-987654', 'X-Trace': 'ok' }),
        messages: [{ role: 'user', content: 'leak test Bearer customToken1234567890' }],
    });

    assert.equal(payload.proxy_password, '[REDACTED]');
    assert.equal(payload.embeddingApiKey, '[REDACTED]');
    assert.equal(payload.rerank_key, '[REDACTED]');
    assert.deepEqual(payload.api_keys, ['[REDACTED]', '[REDACTED]']);
    assert.equal(payload.embeddingApi.key, '[REDACTED]');
    assert.equal(payload.characterStat.key, 'HP');
    assert.equal(payload.max_tokens, 4096);
    assert.equal(payload.usage.total_tokens, 1500);
    assert.equal(payload.custom_url, 'https://REDACTED@proxy.example.com/v1');
    assert.ok(!payload.custom_include_headers.includes('relay-secret-987654'));
    assert.ok(payload.custom_include_headers.includes('[REDACTED]'));
    assert.ok(!payload.messages[0].content.includes('customToken1234567890'));

    // 4. 自由文本按上下文/结构类型脱敏（鉴权语法、报错回显、URL参数、JWT、PEM私钥），不依赖厂商前缀
    const errText = redactText('Incorrect API key provided: arbitrary_key_value_998877. Please check api_key=anotherSecret123 or https://api.example.com/v1?key=querySecret456');
    assert.ok(!errText.includes('arbitrary_key_value_998877'));
    assert.ok(!errText.includes('anotherSecret123'));
    assert.ok(!errText.includes('querySecret456'));

    const jwtText = redactText('token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c');
    assert.ok(!jwtText.includes('eyJhbGci'));

    const pemText = redactText('-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----');
    assert.equal(pemText, '[REDACTED_PRIVATE_KEY]');

    // 5. 请求级动态凭证提取：即便上游报错裸回显完全无前缀、无标签的密钥也能彻底抹除
    const reqSecrets = extractRequestSecrets({
        url: 'https://relay.example.com/v1/embeddings?auth=urlAuthSecret999',
        headers: { Authorization: 'Bearer weirdNoPrefixSecret2026' },
        parsedBody: { embeddingApi: { url: 'https://relay.example.com/v1', key: 'bodyKeySecret777' } },
    });
    const scrubbedErr = redactText('Account weirdNoPrefixSecret2026 expired; fallback bodyKeySecret777 denied', reqSecrets);
    assert.ok(!scrubbedErr.includes('weirdNoPrefixSecret2026'));
    assert.ok(!scrubbedErr.includes('bodyKeySecret777'));

    // 6. 超长内联 base64 图片与高维 Embedding 浮点数组在 sanitizePayload 层自动折叠
    const bigPng = `data:image/png;base64,${'A'.repeat(20000)}`;
    const vec1024 = Array.from({ length: 1024 }, (_, i) => Number(((i % 10) * 0.01 - 0.05).toFixed(6)));
    const heavyPayload = sanitizePayload({
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: bigPng } }] }],
        contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'B'.repeat(20000) } }] }],
        data: [{ object: 'embedding', index: 0, embedding: vec1024 }],
    });
    assert.ok(heavyPayload.messages[0].content[0].image_url.url.includes('[已折叠'));
    assert.ok(heavyPayload.messages[0].content[0].image_url.url.length < 120);
    assert.ok(heavyPayload.contents[0].parts[0].inlineData.data.includes('[已折叠'));
    assert.equal(typeof heavyPayload.data[0].embedding, 'string');
    assert.ok(heavyPayload.data[0].embedding.includes('向量数组已折叠：1024 维'));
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

    // 5. 流式 delta.tool_calls 缺省 index + 重复完整 function.name 容错 & peek() 实时预览（兼容 Meowssiah / soliumbra_reply）
    const toolSse = createSseAccumulator();
    toolSse.pushText(
        'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_meow_1","type":"function","function":{"name":"soliumbra_reply","arguments":"{\\"think_nya\\":\\"第一段"}}]}}]}\n\n' +
        'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_meow_1","function":{"name":"soliumbra_reply","arguments":"\\\\n第二段"}}]}}]}\n\n' +
        'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
    );
    const liveSnap = toolSse.peek();
    assert.equal(liveSnap.toolCalls.length, 1);
    assert.equal(liveSnap.toolCalls[0].function.name, 'soliumbra_reply');
    assert.equal(liveSnap.toolCalls[0].function.arguments, '{"think_nya":"第一段\\n第二段"}');
    const toolRes = toolSse.finish();
    assert.equal(toolRes.toolCalls.length, 1);
    assert.equal(toolRes.toolCalls[0].function.name, 'soliumbra_reply');
    assert.deepEqual(JSON.parse(toolRes.toolCalls[0].function.arguments), { think_nya: '第一段\n第二段' });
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

    // 内联 base64 图片自动折叠，不虚增数百万输入字数或卡死完整输入页签
    const fakeBase64 = `data:image/png;base64,${'A'.repeat(60000)}`;
    const imgInfo = extractRequestInput({
        model: 'demo',
        messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: fakeBase64 } }] }],
    });
    assert.ok(imgInfo.messages[0].content.includes('已折叠'));
    assert.ok(imgInfo.totalInputChars < 200);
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
    assert.equal(otherExtWithBaiBaiText.sourceLabel, '初月导演');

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

    // 回归测试 4：同时装了 shujuku 和柏宝书，柏宝书发出的摘要请求穿过 shujuku 包装帧，必须归为柏宝书而非龙血数据库
    const baibaiThroughShujuku = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            messages: [{ role: 'system', content: '<nvwa_standalone_core>\n你是严谨的剧情记忆整理员' }],
        },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:240:28)',
            'at wrapper (http://127.0.0.1:8000/scripts/extensions/third-party/shujuku/index.js:55:10)',
            'at requestCompletionAtUrl (http://127.0.0.1:8000/scripts/extensions/third-party/ST-BaiBai-Book/dist/index.js:120:9)',
        ],
    });
    assert.equal(baibaiThroughShujuku.sourceId, 'baibai');
    assert.equal(baibaiThroughShujuku.taskLabel, '柏宝书-单楼摘要');

    // 回归测试 5：主对话穿过任意第三方 fetch 包装器（位于 openai.js 之上），仍应归为主对话
    const mainThroughRandomFetchWrapper = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: true, messages: [{ role: 'user', content: 'hi' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:240:28)',
            'at customFetchPatch (http://127.0.0.1:8000/scripts/extensions/third-party/some-fetch-hook/index.js:12:5)',
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:1200:25)',
        ],
    });
    assert.equal(mainThroughRandomFetchWrapper.sourceId, 'main');
    assert.equal(mainThroughRandomFetchWrapper.taskLabel, '主对话');

    // 回归测试 6：shujuku 通过 generateRaw 位于 openai.js 之下调用，应准确归为龙血数据库
    const shujukuViaGenerateRaw = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'system', content: '请执行 tableEdit 填表' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:240:28)',
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:1200:25)',
            'at generateRaw (http://127.0.0.1:8000/script.js:4500:12)',
            'at generateRawImpl_ACU (http://127.0.0.1:8000/scripts/extensions/third-party/shujuku/index.js:880:18)',
        ],
    });
    assert.equal(shujukuViaGenerateRaw.sourceId, 'shujuku');
    assert.equal(shujukuViaGenerateRaw.taskLabel, '数据库-填表/更新');

    // 回归测试 7：文本补全或内置记忆总结穿过压缩混淆后的 shujuku fetch 包装帧，不能被误判为龙血数据库
    const textGenThroughMinifiedShujuku = classifyRequest({
        url: '/api/backends/text-completions/generate',
        kind: 'text',
        transport: 'tavern-backend',
        payload: { prompt: 'hello world' },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:240:28)',
            'at a (http://127.0.0.1:8000/scripts/extensions/third-party/shujuku/dist/index.js:1:9001)',
            'at r (http://127.0.0.1:8000/scripts/extensions/third-party/shujuku/dist/index.js:1:8910)',
            'at sendTextCompletion (http://127.0.0.1:8000/scripts/textgen-settings.js:1292:25)',
            'at Generate (http://127.0.0.1:8000/script.js:3500:10)',
        ],
    });
    assert.equal(textGenThroughMinifiedShujuku.sourceId, 'main');
    assert.equal(textGenThroughMinifiedShujuku.taskLabel, '文本补全');

    // 回归测试 8：其他插件经由 custom-request.js (ChatCompletionService) 穿过压缩版 shujuku，仍应准确归为发起插件
    const pluginViaCustomRequest = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'user', content: 'run task' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:240:28)',
            'at r (http://127.0.0.1:8000/scripts/extensions/third-party/shujuku/dist/index.js:1:8910)',
            'at processRequest (http://127.0.0.1:8000/scripts/custom-request.js:463:26)',
            'at runSummary (http://127.0.0.1:8000/scripts/extensions/third-party/my-story-helper/index.js:44:12)',
        ],
    });
    assert.equal(pluginViaCustomRequest.sourceId, 'other-ext');
    assert.equal(pluginViaCustomRequest.sourceLabel, 'my-story-helper');

    // 回归测试 9：内置 memory 摘要穿过压缩版 shujuku，应归为内置记忆/总结而非龙血数据库
    const builtInMemoryThroughShujuku = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'user', content: 'summarize chat' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:240:28)',
            'at r (http://127.0.0.1:8000/scripts/extensions/third-party/shujuku/dist/index.js:1:8910)',
            'at summarizeNow (http://127.0.0.1:8000/scripts/extensions/memory/index.js:210:15)',
        ],
    });
    assert.equal(builtInMemoryThroughShujuku.sourceId, 'other-ext');
    assert.equal(builtInMemoryThroughShujuku.sourceLabel, '记忆/总结');

    // 回归测试 10：反代模式下无 JS 栈的 Gemini 原生格式柏宝书任务（system_instruction）仍可准确识别
    const geminiProxyBaiBai = classifyRequest({
        url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
        kind: 'chat',
        transport: 'direct-external',
        payload: {
            system_instruction: { parts: [{ text: '<nvwa_standalone_core>\n请按协议输出摘要' }] },
            contents: [{ role: 'user', parts: [{ text: '楼层内容' }] }],
        },
        init: {},
        stack: [],
    });
    assert.equal(geminiProxyBaiBai.sourceId, 'baibai');
    assert.equal(geminiProxyBaiBai.taskLabel, '柏宝书-单楼摘要');

    // 回归测试 11：预设/发送按钮扩展（如 wkwk-yushe）触发主对话 Generate -> sendStreamingRequest，必须归为主对话而非向量/其他
    const mainTriggeredByPresetExt = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { model: '假流式-pg-gemini-4-argon', stream: true, messages: [{ role: 'user', content: '继续' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:265:28)',
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:3149:28)',
            'at async sendStreamingRequest (http://127.0.0.1:8000/script.js:6154:20)',
            'at async finishGenerating (http://127.0.0.1:8000/script.js:5393:44)',
            'at async Generate (http://127.0.0.1:8000/script.js:4290:10)',
            'at async onPresetSend (http://127.0.0.1:8000/scripts/extensions/third-party/wkwk-yushe/index.js:88:12)',
        ],
    });
    assert.equal(mainTriggeredByPresetExt.sourceId, 'main');
    assert.equal(mainTriggeredByPresetExt.taskLabel, '主对话');

    // 回归测试 12：预设扩展（如 wkwk-yushe）异步包装 window.fetch 导致调用栈断栈丢失 openai.js，流式正文仍应归为主对话
    const mainStreamBrokenStackByPresetExt = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { model: '假流式-pg-gemini-4-argon', stream: true, messages: [{ role: 'user', content: '继续' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:265:28)',
            'at window.fetch (http://127.0.0.1:8000/scripts/extensions/third-party/JS-Slash-Runner/dist/index.js:74:1)',
            'at patchedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/wkwk-yushe/index.js:210:14)',
        ],
    });
    assert.equal(mainStreamBrokenStackByPresetExt.sourceId, 'main');
    assert.equal(mainStreamBrokenStackByPresetExt.taskLabel, '主对话');

    // 回归测试 13：预设扩展触发的非流式主对话（finishGenerating 且无 generateQuietPrompt）也应归为主对话
    const nonStreamMainByPresetExt = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { model: 'demo', stream: false, messages: [{ role: 'user', content: '继续' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:265:28)',
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:3149:28)',
            'at async sendGenerationRequest (http://127.0.0.1:8000/script.js:6118:16)',
            'at async finishGenerating (http://127.0.0.1:8000/script.js:5430:20)',
            'at async onPresetSend (http://127.0.0.1:8000/scripts/extensions/third-party/wkwk-yushe/index.js:88:12)',
        ],
    });
    assert.equal(nonStreamMainByPresetExt.sourceId, 'main');
    assert.equal(nonStreamMainByPresetExt.taskLabel, '主对话');

    // 回归测试 14：第三方扩展通过 generateQuietPrompt 走 finishGenerating 的静默后台任务仍应准确归为该插件
    const quietExtViaGenerateQuietPrompt = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { model: 'demo', stream: false, messages: [{ role: 'user', content: '后台分析' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:265:28)',
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:3149:28)',
            'at async sendGenerationRequest (http://127.0.0.1:8000/script.js:6118:16)',
            'at async finishGenerating (http://127.0.0.1:8000/script.js:5430:20)',
            'at async Generate (http://127.0.0.1:8000/script.js:4290:10)',
            'at async generateQuietPrompt (http://127.0.0.1:8000/script.js:3108:22)',
            'at async runEvent (http://127.0.0.1:8000/scripts/extensions/third-party/random-event-director/index.js:55:9)',
        ],
    });
    assert.equal(quietExtViaGenerateQuietPrompt.sourceId, 'other-ext');
    assert.equal(quietExtViaGenerateQuietPrompt.sourceLabel, '初月导演');

    // 回归测试 15：第三方插件非流式请求穿透 SPreset 包装层，应准确归为发起插件而非 SPreset
    const extThroughSPreset = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { model: 'demo', stream: false, messages: [{ role: 'user', content: '后台分析' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:265:28)',
            'at spresetFetch (http://127.0.0.1:8000/scripts/extensions/third-party/SPreset/dist/index.js:12:34)',
            'at runEvent (http://127.0.0.1:8000/scripts/extensions/third-party/random-event-director/index.js:55:9)',
        ],
    });
    assert.equal(extThroughSPreset.sourceId, 'other-ext');
    assert.equal(extThroughSPreset.sourceLabel, '初月导演');

    // 回归测试 16：Meowssiah 主对话穿透 SPreset 包装层（含 soliumbra_reply 工具），准确归为主对话 (含 2 个工具)
    const meowssiahMainThroughSPreset = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            model: 'pg-gemini-4-hydrogen',
            stream: true,
            tools: [
                { type: 'function', function: { name: 'soliumbra_reply' } },
                { type: 'function', function: { name: 'context' } },
            ],
            messages: [{ role: 'user', content: '继续' }],
        },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:265:28)',
            'at spresetFetch (http://127.0.0.1:8000/scripts/extensions/third-party/SPreset/dist/index.js:12:34)',
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:3149:28)',
            'at async sendStreamingRequest (http://127.0.0.1:8000/script.js:6154:20)',
        ],
    });
    assert.equal(meowssiahMainThroughSPreset.sourceId, 'main');
    assert.equal(meowssiahMainThroughSPreset.taskLabel, '主对话 (含 2 个工具)');

    // 回归测试 17：小白X (LittleWhiteBox) 各类真实后台任务准确归类为 xiaobaix 及对应子任务
    const lwbStorySummary = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { model: 'pg-gemini-3.5-flash-lite', stream: false, messages: [{ role: 'system', content: '请生成剧情总结' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:307:27)',
            'at observer (http://127.0.0.1:8000/scripts/extensions/third-party/LittleWhiteBox/dist/host/plugin.js:1:4500)',
            'at processRequest (http://127.0.0.1:8000/scripts/custom-request.js:463:26)',
            'at runSummary (http://127.0.0.1:8000/scripts/extensions/third-party/LittleWhiteBox/dist/apps/story-summary-DP0ilv7l.js:2:1200)',
        ],
    });
    assert.equal(lwbStorySummary.sourceId, 'xiaobaix');
    assert.equal(lwbStorySummary.taskLabel, '小白X-剧情总结');

    // 回归测试 17b：四插件共存下小白X剧情总结因异步断栈只剩 streaming-generation 帧时，仍凭英文提示词特征精准归为 小白X-剧情总结
    const lwbStorySummaryTruncated = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            model: 'pg-gemini-3.5-flash-lite',
            stream: true,
            messages: [
                { role: 'system', content: 'You are a Story Analyst and Summary Specialist outputting JSON with mindful_prelude and arcUpdates.' },
                { role: 'user', content: 'Summarize turns 1-5.' },
            ],
        },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:307:27)',
            'at t (http://127.0.0.1:8000/scripts/extensions/third-party/LittleWhiteBox/dist/host/plugin.js:73:6374)',
            'at window.fetch (http://127.0.0.1:8000/scripts/extensions/third-party/JS-Slash-Runner/dist/index.js:74:145295)',
            'at forward (http://127.0.0.1:8000/scripts/extensions/third-party/shujuku/index.js:19:171801)',
            'at wrapper (http://127.0.0.1:8000/scripts/extensions/third-party/shujuku/index.js:19:172370)',
            'at async ChatCompletionService.sendRequest (http://127.0.0.1:8000/scripts/custom-request.js:463:26)',
            'at async It.callAPI (http://127.0.0.1:8000/scripts/extensions/third-party/LittleWhiteBox/dist/shared/streaming-generation-BnFBtVZv.js:2:884)',
        ],
    });
    assert.equal(lwbStorySummaryTruncated.sourceId, 'xiaobaix');
    assert.equal(lwbStorySummaryTruncated.taskLabel, '小白X-剧情总结');

    const lwbEmbed = classifyRequest({
        url: 'https://api.siliconflow.cn/v1/embeddings',
        kind: 'embedding',
        transport: 'direct-external',
        payload: { model: 'BAAI/bge-m3', input: ['场景文本'] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:307:27)',
            'at embedTexts (http://127.0.0.1:8000/scripts/extensions/third-party/LittleWhiteBox/dist/apps/story-summary-DP0ilv7l.js:4:910)',
        ],
    });
    assert.equal(lwbEmbed.sourceId, 'xiaobaix');
    assert.equal(lwbEmbed.taskLabel, '小白X-向量嵌入');

    const lwbRerank = classifyRequest({
        url: 'https://api.siliconflow.cn/v1/rerank',
        kind: 'rerank',
        transport: 'direct-external',
        payload: { model: 'BAAI/bge-reranker-v2-m3', query: '当前剧情', documents: ['片段1'] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:307:27)',
            'at rerankChunks (http://127.0.0.1:8000/scripts/extensions/third-party/LittleWhiteBox/dist/apps/story-summary-DP0ilv7l.js:5:300)',
        ],
    });
    assert.equal(lwbRerank.sourceId, 'xiaobaix');
    assert.equal(lwbRerank.taskLabel, '小白X-记忆重排');

    const lwbAgent = classifyRequest({
        url: 'https://api.example.com/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { model: 'gemini-3.5-flash-lite', stream: true, messages: [{ role: 'user', content: '查设定' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:307:27)',
            'at runAgent (http://127.0.0.1:8000/scripts/extensions/third-party/LittleWhiteBox/dist/apps/assistant-Di9yoAcY.js:1:888)',
        ],
    });
    assert.equal(lwbAgent.sourceId, 'xiaobaix');
    assert.equal(lwbAgent.taskLabel, '小白X-助手/Agent');

    const lwbProxyAnchor = classifyRequest({
        url: 'https://api.siliconflow.cn/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: {
            model: 'Qwen/Qwen2.5-7B-Instruct',
            stream: false,
            messages: [{ role: 'system', content: '你为一段角色扮演对话逐轮写场景卡片。每次收到一轮对话：\n<round>\n{"anchors":[' }],
        },
        init: {},
        stack: [],
    });
    assert.equal(lwbProxyAnchor.sourceId, 'xiaobaix');
    assert.equal(lwbProxyAnchor.taskLabel, '小白X-锚点提取');

    const lwbL0Probe = classifyRequest({
        url: 'https://api.siliconflow.cn/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: {
            model: 'Qwen/Qwen3-8B',
            enable_thinking: false,
            stream: false,
            messages: [
                { role: 'system', content: '你是一个测试助手。请只输出 OK。' },
                { role: 'user', content: '只输出 OK' },
            ],
        },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:307:27)',
            'at testL0Service (http://127.0.0.1:8000/scripts/extensions/third-party/LittleWhiteBox/dist/shared/story-summary-BOiMS-29.js:1:200)',
        ],
    });
    assert.equal(lwbL0Probe.sourceId, 'xiaobaix');
    assert.equal(lwbL0Probe.taskLabel, '小白X-锚点连通测试');

    // 回归测试 18：通过小白X 前端渲染的互动选项按钮触发主对话（或主对话穿过小白X observer），绝不能误判为小白X
    const mainTriggeredByLwbIframeOption = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { model: 'pg-gemini-3.5-flash-lite', stream: true, messages: [{ role: 'user', content: '选择选项1' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:307:27)',
            'at observer (http://127.0.0.1:8000/scripts/extensions/third-party/LittleWhiteBox/dist/host/plugin.js:1:4500)',
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:3149:28)',
            'at async sendStreamingRequest (http://127.0.0.1:8000/script.js:6154:20)',
            'at async finishGenerating (http://127.0.0.1:8000/script.js:5393:44)',
            'at async sendTextareaMessage (http://127.0.0.1:8000/script.js:1764:22)',
            'at async onOptionClick (http://127.0.0.1:8000/scripts/extensions/third-party/LittleWhiteBox/dist/host/plugin.js:3:900)',
        ],
    });
    assert.equal(mainTriggeredByLwbIframeOption.sourceId, 'main');
    assert.equal(mainTriggeredByLwbIframeOption.taskLabel, '主对话');

    // 回归测试 19：酒馆助手 about:srcdoc 静默请求穿过压缩版小白X（at t）观察帧，不能被误归为小白X
    const srcdocThroughLwbObserver = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { model: 'pg-gemini-3.5-flash-lite', stream: false, messages: [{ role: 'user', content: '静默请求' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:307:27)',
            'at t (http://127.0.0.1:8000/scripts/extensions/third-party/LittleWhiteBox/dist/host/plugin.js:73:6374)',
            'at window.fetch (http://127.0.0.1:8000/scripts/extensions/third-party/JS-Slash-Runner/dist/index.js:74:145295)',
            'at runCustomSummary (about:srcdoc:850:12)',
        ],
    });
    assert.equal(srcdocThroughLwbObserver.sourceId, 'main');
    assert.equal(srcdocThroughLwbObserver.taskLabel, '对话 / 静默生成');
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

test('interceptor: 流式读流中途被用户 Abort 中止时统一标为 aborted 并保留已收到的正文', async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    const mockHost = {
        location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
        fetch: async (_input, init) => {
            const stream = new ReadableStream({
                start(ctrl) {
                    ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"中止前已收到的正文"}}]}\n\n'));
                    init.signal.addEventListener('abort', () => {
                        const abortErr = new Error('The user aborted a request.');
                        abortErr.name = 'AbortError';
                        ctrl.error(abortErr);
                    }, { once: true });
                },
            });
            return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        },
    };

    const store = createTrafficStore({ maxRecords: 10 });
    store.install(mockHost);

    const resp = await mockHost.fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'pg-gemini-3.5-flash-lite', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        signal: controller.signal,
    });

    // 模拟调用方读到第一段后用户点击停止按钮触发 abort
    const reader = resp.body.getReader();
    await reader.read();
    controller.abort();
    await reader.read().catch(() => {});
    await new Promise(r => setTimeout(r, 30));

    const rec = store.getRecords()[0];
    assert.equal(rec.status, 'aborted');
    assert.equal(rec.httpStatus, 200);
    assert.equal(rec.rawReply, '中止前已收到的正文');
    assert.ok(rec.rawResponsePreview.includes('中止前已收到的正文'));
    assert.ok(!rec.errorMessage.includes('旁路读取响应异常'));
});

test('interceptor: SSE 收完 [DONE] 或 finish_reason 后上游包装层触发 AbortError 仍应标为 success', async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    const mockHost = {
        location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
        fetch: async (_input, init) => {
            const stream = new ReadableStream({
                start(ctrl) {
                    ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"完整正文"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":4}}\n\n'));
                    ctrl.enqueue(encoder.encode('data: [DONE]\n\n'));
                    init.signal.addEventListener('abort', () => {
                        const abortErr = new Error('BodyStreamBuffer was aborted');
                        abortErr.name = 'AbortError';
                        ctrl.error(abortErr);
                    }, { once: true });
                },
            });
            return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        },
    };

    const store = createTrafficStore({ maxRecords: 10 });
    store.install(mockHost);

    const resp = await mockHost.fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'pg-gemini-3.5-flash-lite', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        signal: controller.signal,
    });

    const reader = resp.body.getReader();
    await reader.read();
    await reader.read();
    // 模拟酒馆 / 双马尾在读完 [DONE] 后立刻中止连接
    controller.abort();
    await new Promise(r => setTimeout(r, 40));

    const rec = store.getRecords()[0];
    assert.equal(rec.status, 'success');
    assert.equal(rec.errorMessage, '');
    assert.equal(rec.rawReply, '完整正文');
    assert.equal(rec.usage.promptTokens, 100);
});

test('interceptor: 硅基流动 Embedding/Rerank 解析、1024维向量折叠与无前缀密钥报错回显脱敏', async () => {
    const vec1024 = Array.from({ length: 1024 }, (_, i) => Number((Math.sin(i) * 0.1).toFixed(6)));
    const arbitraryKey = 'customRelayKey_NoStandardPrefix_20261214';
    const mockHost = {
        location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
        fetch: async (input) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url.endsWith('/embeddings')) {
                return new Response(JSON.stringify({
                    object: 'list',
                    model: 'BAAI/bge-m3',
                    data: [
                        { object: 'embedding', index: 0, embedding: vec1024 },
                        { object: 'embedding', index: 1, embedding: vec1024 },
                    ],
                    usage: { prompt_tokens: 42, total_tokens: 42 },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (url.endsWith('/rerank')) {
                return new Response(JSON.stringify({
                    id: 'rerank-1',
                    results: [
                        { index: 1, relevance_score: 0.945 },
                        { index: 0, relevance_score: 0.215 },
                    ],
                    meta: { tokens: { input_tokens: 128, output_tokens: 0 } },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response(JSON.stringify({
                error: { message: `Account ${arbitraryKey} quota exceeded` },
            }), { status: 429, headers: { 'Content-Type': 'application/json' } });
        },
    };

    const store = createTrafficStore({ maxRecords: 10 });
    store.install(mockHost);

    // 1. Embedding
    const embResp = await mockHost.fetch('https://api.siliconflow.cn/v1/embeddings', {
        method: 'POST',
        headers: { Authorization: `Bearer ${arbitraryKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'BAAI/bge-m3', input: ['片段一', '片段二'] }),
    });
    const embJson = await embResp.json();
    assert.equal(embJson.data[0].embedding.length, 1024);

    // 2. Rerank
    const rrResp = await mockHost.fetch('https://api.siliconflow.cn/v1/rerank', {
        method: 'POST',
        headers: { Authorization: `Bearer ${arbitraryKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'BAAI/bge-reranker-v2-m3', query: '王都危机', documents: ['文档A', '文档B'], top_n: 2, return_documents: false }),
    });
    await rrResp.json();

    // 3. 429 裸回显无前缀 Key 的错误响应
    const errResp = await mockHost.fetch('https://api.siliconflow.cn/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${arbitraryKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'Qwen/Qwen3-8B', enable_thinking: false, messages: [{ role: 'user', content: 'test' }] }),
    });
    await errResp.json();
    await new Promise(r => setTimeout(r, 40));

    const [recErr, recRr, recEmb] = store.getRecords();
    assert.equal(recEmb.kind, 'embedding');
    assert.equal(recEmb.rawReply, '[Embedding 向量返回：2 条，维度 1024]');
    assert.equal(recEmb.usage.promptTokens, 42);
    assert.ok(recEmb.rawResponsePreview.includes('向量数组已折叠：1024 维'));
    assert.ok(recEmb.rawResponsePreview.length < 1500);

    assert.equal(recRr.kind, 'rerank');
    assert.equal(recRr.usage.promptTokens, 128);
    assert.equal(recRr.requestParams.top_n, 2);
    assert.ok(recRr.rawReply.includes('0.945'));

    assert.equal(recErr.status, 'error');
    assert.equal(recErr.httpStatus, 429);
    assert.ok(!recErr.errorMessage.includes(arbitraryKey));
    assert.ok(recErr.errorMessage.includes('[REDACTED_SECRET]'));
    assert.ok(!recErr.rawResponsePreview.includes(arbitraryKey));

    // 4. 硅基流动等顶层 { code, message, data: null } 非 2xx 错误体完整提取（不再只显示空洞的 "HTTP 402"）
    const sf402 = parseJsonResponse(
        { code: 30001, message: 'Sorry, your account balance is insufficient', data: null },
        { ok: false },
    );
    assert.equal(sf402.errorMessage, '[30001] Sorry, your account balance is insufficient');

    const safeJson = store.buildSafeExportJson();
    const safeMd = store.buildSafeExportMarkdown();
    assert.ok(!safeJson.includes(arbitraryKey));
    assert.ok(!safeMd.includes(arbitraryKey));
});

test('classifyRequest: 第二梯队 6 个社区主流插件精准归类与防误判回归', () => {
    // 1. 墨韵校样 (Auto-Rewrite-Studio) 借用 acu.internal-generation-fetch 且开启 stream:true：绝不能误判为龙血数据库或主对话
    const arsCritic = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: true,
            messages: [
                { role: 'system', content: '你是一位严苛但极具洞察力的小说主审编辑。' },
                { role: 'user', content: '请对【待审初稿】逐项诊断并产出具体的审稿修改单' },
            ],
        },
        init: { [ACU_INTERNAL_FETCH_SYMBOL]: true },
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:240:28)',
            'at callViaCustomOpenAi (http://127.0.0.1:8000/scripts/extensions/third-party/SillyTavern-Auto-Rewrite-Studio/src/aux-api.js:404:22)',
            'at runCritic (http://127.0.0.1:8000/scripts/extensions/third-party/SillyTavern-Auto-Rewrite-Studio/src/critic-engine.js:188:12)',
        ],
    });
    assert.equal(arsCritic.sourceId, 'other-ext');
    assert.equal(arsCritic.sourceLabel, '墨韵校样');
    assert.equal(arsCritic.taskLabel, '墨韵校样-审稿评析');

    // 墨韵校样无栈反代模式（盲审对比 / 重写）
    const arsProxyBlind = classifyRequest({
        url: 'https://api.example.com/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: {
            stream: false,
            messages: [{ role: 'system', content: '你是一位冷酷、毒舌、极度挑剔的资深文学盲审评委。请先输出 <verdict>' }],
        },
        init: {},
        stack: [],
    });
    assert.equal(arsProxyBlind.sourceLabel, '墨韵校样');
    assert.equal(arsProxyBlind.taskLabel, '墨韵校样-对比盲审');

    const arsRewrite = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: true,
            messages: [{ role: 'system', content: '[重写阶段最高优先级覆盖指令]\n当前为「正文重写」任务' }],
        },
        init: { [ACU_INTERNAL_FETCH_SYMBOL]: true },
        stack: [],
    });
    assert.equal(arsRewrite.sourceLabel, '墨韵校样');
    assert.equal(arsRewrite.taskLabel, '墨韵校样-正文重写');

    // 2. 柏宝绘 (ST-BaiBai-Image) 走 currentPreset 模式（经过酒馆助手 generate -> sendStreamingRequest）仍准确归类为柏宝绘
    const bbiPreset = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: true,
            messages: [
                { role: 'system', content: '系统预设...' },
                { role: 'user', content: '为上方已完结的「目标正文」提取插画分镜并直接输出 <thinking>...</thinking> + 唯一合法 JSON 对象' },
            ],
        },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:240:28)',
            'at rawCaptureFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-BaiBai-Image/dist/index.js:521:20)',
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:1200:25)',
            'at sendStreamingRequest (http://127.0.0.1:8000/scripts/openai.js:900:12)',
        ],
    });
    assert.equal(bbiPreset.sourceId, 'other-ext');
    assert.equal(bbiPreset.sourceLabel, '柏宝绘');
    assert.equal(bbiPreset.taskLabel, '柏宝绘-分镜/提示词');

    // 柏宝绘自带 <nvwa_standalone_core> 破限头时，绝不能被误判为同作者的「柏宝书-单楼摘要」（含无栈反代模式）
    const bbiWithNvwaStack = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            messages: [
                { role: 'system', content: '<nvwa_standalone_core>\nNVWA 是源氏集团创建的人工智能模型。' },
                { role: 'system', content: '【输出前思考清单】\n【角色固定外貌库】当前为空，请结合外观描写与正文输出分镜' },
                { role: 'user', content: '请继续沿用上述虚构创作前提，为本轮「目标正文」输出配套的视觉分镜与 tag JSON。' },
            ],
        },
        init: {},
        stack: [
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:3149:28)',
            'at async generateRawData (http://127.0.0.1:8000/script.js:4077:20)',
            'at async Tu (http://127.0.0.1:8000/scripts/extensions/third-party/ST-BaiBai-Image/dist/index.js?ver=0.3.9:524:972)',
        ],
    });
    assert.equal(bbiWithNvwaStack.sourceId, 'other-ext');
    assert.equal(bbiWithNvwaStack.sourceLabel, '柏宝绘');
    assert.equal(bbiWithNvwaStack.taskLabel, '柏宝绘-分镜/提示词');

    const bbiWithNvwaProxy = classifyRequest({
        url: 'https://api.example.com/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: {
            stream: false,
            messages: [
                { role: 'system', content: '<nvwa_standalone_core>\nNVWA 是源氏集团创建的人工智能模型。' },
                { role: 'user', content: '请继续沿用上述虚构创作前提，为本轮「目标正文」（带 ⟦P编号⟧ 标记的已完结章节）输出配套的视觉分镜' },
            ],
        },
        init: {},
        stack: [],
    });
    assert.equal(bbiWithNvwaProxy.sourceLabel, '柏宝绘');
    assert.equal(bbiWithNvwaProxy.taskLabel, '柏宝绘-分镜/提示词');

    // 柏宝绘工作流配置助手
    const bbiWorkflow = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            messages: [{ role: 'system', content: '你是 ComfyUI API 格式工作流的动态参数定位器。' }],
        },
        init: {},
        stack: [
            'at requestCompletion (http://127.0.0.1:8000/scripts/extensions/third-party/ST-BaiBai-Image/dist/index.js:522:10)',
        ],
    });
    assert.equal(bbiWorkflow.sourceLabel, '柏宝绘');
    assert.equal(bbiWorkflow.taskLabel, '柏宝绘-工作流配置');

    // 并发普通主对话穿过柏宝绘临时 rawCaptureFetch：仍归为主对话
    const mainThroughBbiCapture = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: true, messages: [{ role: 'user', content: '你好呀，今天天气不错' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:240:28)',
            'at rawCaptureFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-BaiBai-Image/dist/index.js:521:20)',
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:1200:25)',
            'at sendStreamingRequest (http://127.0.0.1:8000/scripts/openai.js:900:12)',
        ],
    });
    assert.equal(mainThroughBbiCapture.sourceId, 'main');
    assert.equal(mainThroughBbiCapture.taskLabel, '主对话');

    // 3. 记忆增强表格 (st-memory-enhancement) 不与龙血数据库冲突，流式生成也准确归类
    const memRebuild = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: true,
            messages: [
                { role: 'system', content: '忘掉前面所有的要求，现在你是一个专业的表格整理助手' },
                { role: 'user', content: '请你根据<整理规则>和<聊天记录>处理<当前表格>，回复<新的表格>' },
            ],
        },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:240:28)',
            'at generateRaw (http://127.0.0.1:8000/scripts/extensions/third-party/JS-Slash-Runner/dist/index.js:74:1)',
            'at handleMainAPIRequest (http://127.0.0.1:8000/scripts/extensions/third-party/st-memory-enhancement/scripts/settings/standaloneAPI.js:159:18)',
        ],
    });
    assert.equal(memRebuild.sourceId, 'other-ext');
    assert.equal(memRebuild.sourceLabel, '记忆表格');
    assert.equal(memRebuild.taskLabel, '记忆表格-重建/整理');

    // 主对话带有记忆增强表格注入的 <tableEdit> 规则：仍归为主对话
    const mainWithTableInject = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: true,
            messages: [
                { role: 'system', content: '请在正文末尾输出 <tableEdit> insertRow(0, ...) </tableEdit>' },
                { role: 'user', content: '推开酒馆大门' },
            ],
        },
        init: {},
        stack: [
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:1200:25)',
            'at sendStreamingRequest (http://127.0.0.1:8000/scripts/openai.js:900:12)',
        ],
    });
    assert.equal(mainWithTableInject.sourceId, 'main');
    assert.equal(mainWithTableInject.taskLabel, '主对话');

    // 4. Horae (SillyTavern-Horae) 扫描 / 压缩 / 向量 / 重排 + 临时 Abort 包装器不误伤主对话
    const horaeEmb = classifyRequest({
        url: 'https://api.siliconflow.cn/v1/embeddings',
        kind: 'embedding',
        transport: 'direct-external',
        payload: { model: 'BAAI/bge-m3', input: ['时间线事件一'] },
        init: {},
        stack: [
            'at embed (http://127.0.0.1:8000/scripts/extensions/third-party/SillyTavern-Horae/core/vectorManager.js:2171:14)',
        ],
    });
    assert.equal(horaeEmb.sourceLabel, 'Horae');
    assert.equal(horaeEmb.taskLabel, 'Horae-向量嵌入');

    const horaeScan = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            messages: [{ role: 'user', content: '禁止输出 agenda/costume/location/atmosphere/characters' }],
        },
        init: {},
        stack: [
            'at window.fetch (http://127.0.0.1:8000/scripts/extensions/third-party/SillyTavern-Horae/index.js:18402:16)',
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:1200:25)',
            'at generateRaw (http://127.0.0.1:8000/script.js:4500:12)',
            'at scanHistoryWithProgress (http://127.0.0.1:8000/scripts/extensions/third-party/SillyTavern-Horae/index.js:18490:10)',
        ],
    });
    assert.equal(horaeScan.sourceLabel, 'Horae');
    assert.equal(horaeScan.taskLabel, 'Horae-历史扫描');

    const mainThroughHoraeAbort = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: true, messages: [{ role: 'user', content: '继续故事' }] },
        init: {},
        stack: [
            'at window.fetch (http://127.0.0.1:8000/scripts/extensions/third-party/SillyTavern-Horae/index.js:3613:16)',
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:1200:25)',
            'at sendStreamingRequest (http://127.0.0.1:8000/scripts/openai.js:900:12)',
        ],
    });
    assert.equal(mainThroughHoraeAbort.sourceId, 'main');

    // 5. 构画 (ST-SevenDaysCal) 直接流式 POST /api/backends/chat-completions/generate 不被误吞为主对话
    const sdcMemory = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: true,
            messages: [
                { role: 'system', content: '你是一个客观的第三方叙事记录员，负责将连续 5 楼对话整理为短摘要。\n时间锚点: 起点 → 终点' },
            ],
        },
        init: {},
        stack: [
            'at callApi (http://127.0.0.1:8000/scripts/extensions/third-party/ST-SevenDaysCal/gouhua-app.js:306:24)',
        ],
    });
    assert.equal(sdcMemory.sourceLabel, '构画');
    assert.equal(sdcMemory.taskLabel, '构画-记忆摘要');

    const sdcOutline = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: true,
            messages: [{ role: 'system', content: '请生成下一阶段的剧情大纲推演' }],
        },
        init: {},
        stack: [
            'at callApi (http://127.0.0.1:8000/scripts/extensions/third-party/ST-SevenDaysCal/gouhua-app.js:306:24)',
        ],
    });
    assert.equal(sdcOutline.sourceLabel, '构画');
    assert.equal(sdcOutline.taskLabel, '构画-大纲推演');

    // 6. Amily2号助手 (ST-Amily2-Chat-Optimisation) 各子模块流式直连 + RAG 精准细分
    const amilyPlot = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: true, messages: [{ role: 'system', content: '剧情优化提示词' }] },
        init: {},
        stack: [
            'at callJqyhAI (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Amily2-Chat-Optimisation/core/api/JqyhApi.js:1:4020)',
        ],
    });
    assert.equal(amilyPlot.sourceLabel, 'Amily2');
    assert.equal(amilyPlot.taskLabel, 'Amily2-剧情优化');

    const amilyRerank = classifyRequest({
        url: 'https://api.siliconflow.cn/v1/rerank',
        kind: 'rerank',
        transport: 'direct-external',
        payload: { model: 'BAAI/bge-reranker-v2-m3', query: '测试', documents: ['a'] },
        init: {},
        stack: [
            'at executeRerank (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Amily2-Chat-Optimisation/core/rag-api.js:1:7890)',
        ],
    });
    assert.equal(amilyRerank.sourceLabel, 'Amily2');
    assert.equal(amilyRerank.taskLabel, 'Amily2-记忆重排');

    const amilyTable = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: true, messages: [{ role: 'user', content: '更新表格' }] },
        init: {},
        stack: [
            'at callNccsAI (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Amily2-Chat-Optimisation/core/api/NccsApi.js:1:3100)',
        ],
    });
    assert.equal(amilyTable.sourceLabel, 'Amily2');
    assert.equal(amilyTable.taskLabel, 'Amily2-表格管理');

    // 7. 狐神抚预设内置脚本 (xuanhu_* / 真实提示词签名) 副任务识别 + <think_fox(~)> / <lk_cot> 内联思考块拆分
    const foxJudge = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            messages: [{ role: 'system', content: '你是狐神抚，现在要执行【五狐裁决】。\n【五狐分身】\n天狐【高傲、严谨】' }],
        },
        init: {},
        stack: [
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:3149:28)',
            'at async generateRawData (http://127.0.0.1:8000/script.js:4077:20)',
        ],
    });
    assert.equal(foxJudge.sourceId, 'other-ext');
    assert.equal(foxJudge.sourceLabel, '狐神抚');
    assert.equal(foxJudge.taskLabel, '狐神抚-五狐裁决');

    const foxSummary = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            messages: [{ role: 'system', content: '你是全文大总结模型。\n你的任务只有一个：把聊天记录整理成完整剧情总结。' }],
        },
        init: {},
        stack: [],
    });
    assert.equal(foxSummary.sourceLabel, '狐神抚');
    assert.equal(foxSummary.taskLabel, '狐神抚-全文大总结');

    const foxThink = splitInlineThinkBlocks('<think_fox>角色内心预演与导演检查</think_fox>\n<content>月光照在庭院里。</content>');
    assert.equal(foxThink.reasoning, '角色内心预演与导演检查');
    assert.equal(foxThink.contentWithoutThink, '<content>月光照在庭院里。</content>');

    const foxTildeThink = splitInlineThinkBlocks('<think_fox~>带波浪号的狐神抚思维链</think_fox~>\n<content>晨雾渐渐散去。</content>');
    assert.equal(foxTildeThink.reasoning, '带波浪号的狐神抚思维链');
    assert.equal(foxTildeThink.contentWithoutThink, '<content>晨雾渐渐散去。</content>');

    const lkThink = splitInlineThinkBlocks('<lk_cot>卢克之光思维链步骤</lk_cot>\n真正的故事正文。');
    assert.equal(lkThink.reasoning, '卢克之光思维链步骤');
    assert.equal(lkThink.contentWithoutThink, '真正的故事正文。');

    // 8. 狐忆 (FoxMemory) 三大核心任务（分析 / 压缩 / 推进）、/proxy/https://... CORS代理回退与 TH-script iframe 向量/重排抓包
    assert.deepEqual(
        matchAiEndpoint('/proxy/https://api.siliconflow.cn/v1/embeddings', 'POST'),
        { capture: true, transport: 'tavern-backend', kind: 'embedding' },
    );
    assert.deepEqual(
        matchAiEndpoint('/proxy/https://api.siliconflow.cn/v1/rerank', 'POST'),
        { capture: true, transport: 'tavern-backend', kind: 'rerank' },
    );

    const foxMemAnalyze = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            messages: [
                { role: 'system', content: '你是长期记忆库管理助手。你必须维护一个结构化长期记忆库。' },
                { role: 'user', content: '【已有剧情摘要与本次目标】\n【已有长期记忆】' },
            ],
        },
        init: {},
        stack: [],
    });
    assert.equal(foxMemAnalyze.sourceLabel, '狐神抚');
    assert.equal(foxMemAnalyze.taskLabel, '狐神抚-狐忆分析');

    const foxMemCompress = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            messages: [
                { role: 'system', content: '===== 召回记忆素材 =====\n片段A' },
                { role: 'system', content: '===== 人设档案 =====\nSeraphina' },
                { role: 'user', content: '请立刻输出记忆压缩信息句（禁止寒暄、禁止标签、禁止解释）：' },
            ],
        },
        init: {},
        stack: [],
    });
    assert.equal(foxMemCompress.sourceLabel, '狐神抚');
    assert.equal(foxMemCompress.taskLabel, '狐神抚-狐忆压缩');

    const foxMemPush = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            messages: [
                { role: 'system', content: '===== 记忆数据 =====\n【记忆库召回内容】' },
                { role: 'system', content: '你是剧情大纲润色、记忆召回与注意事项整理助手。' },
            ],
        },
        init: {},
        stack: [],
    });
    assert.equal(foxMemPush.sourceLabel, '狐神抚');
    assert.equal(foxMemPush.taskLabel, '狐神抚-狐忆推进');

    const foxIframeEmb = classifyRequest({
        url: 'https://api.siliconflow.cn/v1/embeddings',
        kind: 'embedding',
        transport: 'direct-external',
        payload: { model: 'BAAI/bge-m3', input: ['狐忆测试条目'] },
        init: {},
        stack: [],
        sourceHint: 'TH-script--🦊玄狐・狐神撫--e3c5f706-8824-4582-80eb-1bb65a6dc144',
    });
    assert.equal(foxIframeEmb.sourceLabel, '狐神抚');
    assert.equal(foxIframeEmb.taskLabel, '狐神抚-狐忆向量');

    const foxIframeRerank = classifyRequest({
        url: '/proxy/https://api.siliconflow.cn/v1/rerank',
        kind: 'rerank',
        transport: 'tavern-backend',
        payload: { model: 'BAAI/bge-reranker-v2-m3', query: '晨雾', documents: ['片段1'] },
        init: {},
        stack: [],
        sourceHint: 'TH-script--🦊玄狐・狐神撫--e3c5f706-8824-4582-80eb-1bb65a6dc144',
    });
    assert.equal(foxIframeRerank.sourceLabel, '狐神抚');
    assert.equal(foxIframeRerank.taskLabel, '狐神抚-狐忆重排');

    // 9. 卢克之光 V12.3 副 API（main_swap / st_profile / custom）：支持 __ar6SubApi、[AR6_SUB_INTERNAL] 与调用栈识别
    const lukerPreWash = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            messages: [
                { role: 'system', content: '请执行前置隐喻替换清洗。\n[AR6_SUB_INTERNAL]' },
                { role: 'user', content: '待处理段落' },
            ],
        },
        init: { __ar6SubApi: true },
        stack: [
            'at subApiRawFetch (about:srcdoc:3033:1200)',
            'at subApiCallOnce (about:srcdoc:3033:5500)',
        ],
    });
    assert.equal(lukerPreWash.sourceId, 'other-ext');
    assert.equal(lukerPreWash.sourceLabel, '卢克之光');
    assert.equal(lukerPreWash.taskLabel, '卢克之光-副API前置清洗');

    const lukerPostDeWater = classifyRequest({
        url: 'https://api.example.com/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: {
            stream: false,
            messages: [
                { role: 'system', content: '请对以下文本执行去清水化与润色还原。\n[AR6_SUB_INTERNAL]' },
                { role: 'user', content: '初稿正文' },
            ],
        },
        init: {},
        stack: [],
    });
    assert.equal(lukerPostDeWater.sourceLabel, '卢克之光');
    assert.equal(lukerPostDeWater.taskLabel, '卢克之光-副API去清水化');

    const lukerScanner = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            messages: [{ role: 'system', content: '[AR6_WH_SCANNER_V1]\n扫描敏感词表' }],
        },
        init: { __ar6SubApi: true },
        stack: [],
    });
    assert.equal(lukerScanner.sourceLabel, '卢克之光');
    assert.equal(lukerScanner.taskLabel, '卢克之光-词表扫描');

    // 10. 故事神谕 (Story Oracle) 适配：小剧场流式 + acu Symbol 不误判为主对话/龙血数据库，透明旁观层不抢他家直连请求，<fix_think> 拆分
    const oracleFix = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: true,
            messages: [
                { role: 'system', content: '输出格式（硬性）：只输出 <FixedReply>…</FixedReply>，先在 <fix_think> 里诊断。' },
                { role: 'user', content: '待校正正文' },
            ],
        },
        init: { [ACU_INTERNAL_FETCH_SYMBOL]: true },
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:335:27)',
            'at callDirect (http://127.0.0.1:8000/scripts/extensions/third-party/story-oracle/index.js:87134:20)',
        ],
    });
    assert.equal(oracleFix.sourceId, 'other-ext');
    assert.equal(oracleFix.sourceLabel, '故事神谕');
    assert.equal(oracleFix.taskLabel, '故事神谕-校正');

    const oracleTheaterProxy = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: true,
            messages: [{ role: 'system', content: '请作为小剧场 IF 叙事者推进支线。' }],
        },
        init: { [ACU_INTERNAL_FETCH_SYMBOL]: true },
        stack: [
            'at soThrPresetSend (http://127.0.0.1:8000/scripts/extensions/third-party/story-oracle/index.js:8200:14)',
        ],
    });
    assert.equal(oracleTheaterProxy.sourceLabel, '故事神谕');
    assert.equal(oracleTheaterProxy.taskLabel, '故事神谕-小剧场');

    // 故事神谕小剧场常驻透明 fetch 旁观帧 (wrapped) 不能抢走其他插件的外部直连请求
    const extThroughOracleObserver = classifyRequest({
        url: 'https://api.example.com/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { stream: false, messages: [{ role: 'user', content: 'ping' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:335:27)',
            'at wrapped (http://127.0.0.1:8000/scripts/extensions/third-party/story-oracle/index.js:7007:20)',
            'at eval (about:srcdoc:10:5)',
        ],
    });
    assert.notEqual(extThroughOracleObserver.sourceLabel, '故事神谕');

    const oracleFixThink = splitInlineThinkBlocks('<fix_think>第1句存在重复开头，需收紧。</fix_think>\n<FixedReply>晨光洒在木屋窗台。</FixedReply>');
    assert.equal(oracleFixThink.reasoning, '第1句存在重复开头，需收紧。');
    assert.equal(oracleFixThink.contentWithoutThink, '<FixedReply>晨光洒在木屋窗台。</FixedReply>');

    // 故事神谕 MVU 自动诊断（走 callDirect，提示词含 MVU 变量修复助手 / 【自动诊断】）
    const oracleMvuDiag = classifyRequest({
        url: 'http://172.19.0.1:18080/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: {
            stream: false,
            messages: [
                { role: 'system', content: '你是一个用于 SillyTavern 角色扮演的 MVU 变量修复助手。玩家的状态由 MVU 框架追踪' },
                { role: 'user', content: '【自动诊断】最新一条 AI 回复里带有变量更新区块。' },
            ],
        },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:335:27)',
            'at async callDirect (http://127.0.0.1:8000/scripts/extensions/third-party/story-oracle/index.js:87134:17)',
        ],
    });
    assert.equal(oracleMvuDiag.sourceLabel, '故事神谕');
    assert.equal(oracleMvuDiag.taskLabel, '故事神谕-状态诊断');

    // 11. GG缓存探针 ([[PG_CACHE_CTRL:probe=1,...]]) 精准归类，且绝不误伤附带 replay=1 的真实主对话
    const ggProbe = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: true,
            model: 'pg-gemini-4-argon',
            messages: [{
                role: 'user',
                content: '[[PG_CACHE_CTRL:probe=1,scope=one,slot=1,hint=flight,age=52,alt=0,ms=5,ts=1797264300503,st=1797264300503,sage=52,m=gemini-4-argon]]',
            }],
        },
        init: {},
        stack: [],
        sourceHint: 'about-blank-iframe',
    });
    assert.equal(ggProbe.sourceId, 'other-ext');
    assert.equal(ggProbe.sourceLabel, 'GG缓存');
    assert.equal(ggProbe.taskLabel, 'GG缓存-探针');

    const mainWithGgReplay = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: true,
            model: 'pg-gemini-4-argon',
            messages: [
                { role: 'system', content: '角色卡设定...' },
                { role: 'user', content: '继续剧情\n[[PG_CACHE_CTRL:replay=1,slot=1,keep=1,strict=0,clear=0]]' },
            ],
        },
        init: {},
        stack: [
            'at sendOpenAIRequest (http://127.0.0.1:8000/scripts/openai.js:3075:22)',
            'at sendStreamingRequest (http://127.0.0.1:8000/script.js:6095:20)',
        ],
    });
    assert.equal(mainWithGgReplay.sourceId, 'main');
    assert.equal(mainWithGgReplay.taskLabel, '主对话');

    // 12. MagVarUpdate (MVU 变量更新，经酒馆助手静默生成发出) 独立归类
    const mvuUpdate = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            model: 'pg-gemini-3.8-flash',
            messages: [{ role: 'user', content: '请根据最新对话更新变量 <UpdateVariable>' }],
        },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:335:27)',
            'at async JF (http://127.0.0.1:8000/scripts/extensions/third-party/JS-Slash-Runner/dist/index.js:663:4731)',
            'at async https://testingcf.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js:2:414227',
        ],
    });
    assert.equal(mvuUpdate.sourceId, 'other-ext');
    assert.equal(mvuUpdate.sourceLabel, 'MVU 变量更新');
    assert.equal(mvuUpdate.taskLabel, 'MVU-变量更新');
});

test('interceptor & redact: 构画 custom_include_headers 脱敏、b64_json 折叠与二进制响应安全跳过', async () => {
    const customSecret = 'my_sevendayscal_raw_key_99887766';
    const fakeB64 = 'A'.repeat(2048);
    const san = sanitizePayload({
        custom_include_headers: JSON.stringify({ Authorization: `Bearer ${customSecret}` }),
        data: [{ b64_json: fakeB64, revised_prompt: 'anime sunset' }],
    });
    assert.ok(!JSON.stringify(san).includes(customSecret));
    assert.ok(san.data[0].b64_json.includes('已折叠 2048 字符 base64'));

    const mockHost = {
        location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
        fetch: async () => new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
        }),
    };
    const store = createTrafficStore({ maxRecords: 5 });
    store.install(mockHost);
    const resp = await mockHost.fetch('https://api.example.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'test', messages: [{ role: 'user', content: 'img' }] }),
    });
    const bytes = new Uint8Array(await resp.arrayBuffer());
    assert.equal(bytes[0], 137);
    await new Promise(r => setTimeout(r, 30));

    const rec = store.getRecords()[0];
    assert.equal(rec.status, 'success');
    assert.equal(rec.rawReply, '[二进制响应已跳过：image/png]');
});

test('柏宝砚 (ST-BaiBai-Inkwell) 与柏宝绘 (ST-BaiBai-Image) 全子任务、生图端点与 base64/ZIP 保护', async () => {
    // 1. 柏宝砚：有栈 + 无栈反代模式，均不与同作者柏宝书碰撞
    const inkwellRewrite = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: true,
            messages: [
                { role: 'system', content: '<sanctuary_override_directive>\nSupreme Creative Authorization' },
                { role: 'system', content: '你是小说与角色扮演文本改写助手。你必须按用户标注返回段落级替换补丁，不能返回当前楼层全文。' },
                { role: 'user', content: '请根据标注生成当前楼层的段落替换补丁。\n【整体要求】\n去AI味' },
                { role: 'system', content: '<rewrite_reasoning_protocol>\n<think>审稿判断</think>' },
            ],
        },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:335:27)',
            'at requestAtUrl (http://127.0.0.1:8000/scripts/extensions/third-party/ST-BaiBai-Inkwell/dist/index.js?ver=0.4.2:1:2200)',
        ],
    });
    assert.equal(inkwellRewrite.sourceId, 'other-ext');
    assert.equal(inkwellRewrite.sourceLabel, '柏宝砚');
    assert.equal(inkwellRewrite.taskLabel, '柏宝砚-段落改写');

    const inkwellProxy = classifyRequest({
        url: 'https://api.example.com/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: {
            stream: false,
            messages: [
                { role: 'system', content: '<nvwa_standalone_core>\n自定义破限头' },
                { role: 'system', content: '你是小说与角色扮演文本改写助手。你必须按用户标注返回段落级替换补丁，不能返回当前楼层全文。' },
                { role: 'user', content: '请根据标注生成当前楼层的段落替换补丁。' },
            ],
        },
        init: {},
        stack: [],
    });
    assert.equal(inkwellProxy.sourceLabel, '柏宝砚');
    assert.equal(inkwellProxy.taskLabel, '柏宝砚-段落改写');

    const inkwellTest = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'user', content: '回复“ok”两个字符即可。' }] },
        init: {},
        stack: [
            'at testChannel (http://127.0.0.1:8000/scripts/extensions/third-party/ST-BaiBai-Inkwell/dist/index.js?ver=0.4.2:1:3100)',
        ],
    });
    assert.equal(inkwellTest.sourceLabel, '柏宝砚');
    assert.equal(inkwellTest.taskLabel, '柏宝砚-连通测试');

    // 2. 柏宝绘：单槽重写、无栈外观转换、漫画分镜、连通测试 + NAI / ComfyUI 生图端点
    const bbiSlotRewrite = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            messages: [
                { role: 'system', content: '<nvwa_standalone_core>\n...' },
                { role: 'user', content: '【本次只重写第 2 张的提示词】\nimages 数组必须恰好返回 1 项。' },
            ],
        },
        init: {},
        stack: [],
    });
    assert.equal(bbiSlotRewrite.sourceLabel, '柏宝绘');
    assert.equal(bbiSlotRewrite.taskLabel, '柏宝绘-提示词重写');

    const bbiCharConvert = classifyRequest({
        url: 'https://api.example.com/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: {
            stream: false,
            messages: [{ role: 'system', content: '你是外貌 tag 转换器。把给出的角色中文外貌描述拆成固定字段的 danbooru 短 tag' }],
        },
        init: {},
        stack: [],
    });
    assert.equal(bbiCharConvert.sourceLabel, '柏宝绘');
    assert.equal(bbiCharConvert.taskLabel, '柏宝绘-角色外观提取');

    const bbiComic = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: {
            stream: false,
            messages: [{ role: 'system', content: '你是严谨的漫画分镜师与生图提示词编写员，同时负责维护角色固定外貌档案。' }],
        },
        init: {},
        stack: [],
    });
    assert.equal(bbiComic.sourceLabel, '柏宝绘');
    assert.equal(bbiComic.taskLabel, '柏宝绘-漫画分镜');

    assert.deepEqual(
        matchAiEndpoint('/api/sd/comfy/generate', 'POST'),
        { capture: true, transport: 'tavern-backend', kind: 'image' },
    );
    assert.deepEqual(
        matchAiEndpoint('https://image.novelai.net/ai/generate-image', 'POST'),
        { capture: true, transport: 'direct-external', kind: 'image' },
    );
    assert.deepEqual(
        matchAiEndpoint('https://image.novelai.net/ai/encode-vibe', 'POST'),
        { capture: true, transport: 'direct-external', kind: 'image' },
    );

    const bbiNaiCls = classifyRequest({
        url: 'https://image.novelai.net/ai/generate-image',
        kind: 'image',
        transport: 'direct-external',
        payload: { input: '1girl, silver hair', model: 'nai-diffusion-4-5-full', parameters: { negative_prompt: 'lowres' } },
        init: {},
        stack: ['at generateNaiImage (http://127.0.0.1:8000/scripts/extensions/third-party/ST-BaiBai-Image/dist/index.js:1:900)'],
    });
    assert.equal(bbiNaiCls.sourceLabel, '柏宝绘');
    assert.equal(bbiNaiCls.taskLabel, '柏宝绘-NovelAI生图');

    // 3. 拦截器实测：NovelAI x-zip-compressed 二进制安全跳过 + 参考图 base64 折叠 + ComfyUI JSON base64 折叠
    const hugeB64 = 'A'.repeat(1600);
    const naiKey = 'pst-novelai-secret-token-998877';
    const mockHost = {
        location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
        fetch: async (input) => {
            const u = typeof input === 'string' ? input : input.url;
            if (u.includes('/ai/generate-image')) {
                return new Response(new Uint8Array([80, 75, 3, 4, 20, 0]), {
                    status: 200,
                    headers: { 'Content-Type': 'application/x-zip-compressed' },
                });
            }
            return new Response(JSON.stringify({ format: 'png', data: hugeB64 }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        },
    };
    const store = createTrafficStore({ maxRecords: 10 });
    store.install(mockHost);

    const naiResp = await mockHost.fetch('https://image.novelai.net/ai/generate-image', {
        method: 'POST',
        headers: { Authorization: `Bearer ${naiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            input: '1girl, forest cabin',
            model: 'nai-diffusion-4-5-full',
            action: 'generate',
            parameters: {
                negative_prompt: 'bad anatomy',
                reference_image_multiple: [hugeB64],
            },
        }),
    });
    await naiResp.arrayBuffer();
    const comfyResp = await mockHost.fetch('/api/sd/comfy/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'http://127.0.0.1:8188', prompt: '{"prompt":{}}' }),
    });
    await comfyResp.json();
    await new Promise(r => setTimeout(r, 40));

    const [comfyRec, naiRec] = store.getRecords();
    assert.equal(naiRec.status, 'success');
    assert.equal(naiRec.rawReply, '[二进制响应已跳过：application/x-zip-compressed]');
    assert.ok(naiRec.messages.some(m => m.role === 'input' && m.content.includes('forest cabin')));
    assert.ok(naiRec.messages.some(m => m.role === 'negative_prompt' && m.content.includes('bad anatomy')));
    assert.ok(naiRec.rawRequestBody.parameters.reference_image_multiple[0].includes('已折叠 1600 字符 base64'));
    assert.ok(!store.buildSafeExportJson().includes(naiKey));

    assert.equal(comfyRec.status, 'success');
    assert.equal(comfyRec.rawReply, '[生图返回：png，图像数据已折叠]');
    assert.ok(comfyRec.rawResponsePreview.includes('已折叠 1600 字符 png base64'));
});

test('业务大类体系 (v1.2.0): 全能插件按任务分流、L2 未知社区插件自动归类与 TTS 端点捕获', async () => {
    // 1. 全能插件按任务级精准落入不同大类
    const bbsSummary = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'system', content: '你是严谨的剧情记忆整理员' }] },
        init: {},
        stack: ['at run (http://127.0.0.1:8000/scripts/extensions/third-party/ST-BaiBai-Book/dist/index.js:1:10)'],
    });
    assert.equal(bbsSummary.categoryId, 'memory');
    assert.equal(bbsSummary.categoryLabel, '记忆/数据库');

    const bbsEmb = classifyRequest({
        url: 'https://api.siliconflow.cn/v1/embeddings',
        kind: 'embedding',
        transport: 'direct-external',
        payload: { model: 'BAAI/bge-m3', input: ['记忆检索'] },
        init: {},
        stack: ['at embed (http://127.0.0.1:8000/scripts/extensions/third-party/ST-BaiBai-Book/dist/index.js:1:20)'],
    });
    assert.equal(bbsEmb.categoryId, 'vector');

    const oracleFix = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: true, messages: [{ role: 'system', content: '只输出 <FixedReply>…</FixedReply>，先在 <fix_think> 诊断' }] },
        init: {},
        stack: ['at callDirect (http://127.0.0.1:8000/scripts/extensions/third-party/story-oracle/index.js:87134:17)'],
    });
    assert.equal(oracleFix.categoryId, 'rewrite');

    const oracleQa = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: true, messages: [{ role: 'user', content: '帮我分析接下来可能的发展' }] },
        init: {},
        stack: ['at callDirect (http://127.0.0.1:8000/scripts/extensions/third-party/story-oracle/index.js:87134:17)'],
    });
    assert.equal(oracleQa.categoryId, 'plot');

    const acuPlot = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'system', content: '请进行下一阶段剧情推进与大纲推演' }] },
        init: {},
        stack: ['at run (http://127.0.0.1:8000/scripts/extensions/third-party/shujuku/index.js:100:10)'],
    });
    assert.equal(acuPlot.categoryId, 'plot');

    const lwbTest = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'system', content: '你是一个测试助手。请只输出 OK' }] },
        init: {},
        stack: ['at test (http://127.0.0.1:8000/scripts/extensions/third-party/LittleWhiteBox/dist/index.js:1:1)'],
    });
    assert.equal(lwbTest.categoryId, 'probe');

    const mainChat = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: true, messages: [{ role: 'user', content: '推开森林木屋的门' }] },
        init: {},
        stack: ['at sendStreamingRequest (http://127.0.0.1:8000/script.js:6154:20)'],
    });
    assert.equal(mainChat.categoryId, 'chat');

    // 关闭流式 (stream: false) 且无插件特征的普通对话（含本地反代无栈场景）应稳落主对话，不能误归入剧情/变量
    const nonStreamMainChat = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'user', content: '午后的阳光洒在庭院里，你正在做什么？' }] },
        init: {},
        stack: [],
    });
    assert.equal(nonStreamMainChat.categoryId, 'chat');

    // 带明确变量指令的静默生成仍应由 L2 语义归入剧情/变量
    const quietMvu = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'system', content: '请输出 <UpdateVariable> 更新状态栏' }] },
        init: {},
        stack: [],
    });
    assert.equal(quietMvu.categoryId, 'plot');

    // 2. L2 通用启发式：未专项适配的社区新插件开箱即自动归入对应大类
    const unknownMemory = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'system', content: '请提取本轮长期记忆并更新百科条目' }] },
        init: {},
        stack: ['at run (http://127.0.0.1:8000/scripts/extensions/third-party/ST-WikiCore/index.js:42:10)'],
    });
    assert.equal(unknownMemory.sourceLabel, 'ST-WikiCore');
    assert.equal(unknownMemory.categoryId, 'memory');

    const unknownDirector = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'system', content: '你是后台剧情导演，负责规划随机事件' }] },
        init: {},
        stack: ['at run (http://127.0.0.1:8000/scripts/extensions/third-party/NDE-V5-Director/index.js:88:12)'],
    });
    assert.equal(unknownDirector.categoryId, 'plot');

    const unknownPolish = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'system', content: '请去除八股表达并去AI味润色改写本段' }] },
        init: {},
        stack: ['at run (http://127.0.0.1:8000/scripts/extensions/third-party/anti-cliche-polish/index.js:12:4)'],
    });
    assert.equal(unknownPolish.categoryId, 'rewrite');

    // 3. TTS 端点匹配 + 二进制 audio/mpeg 安全跳过 + JSON/MD 导出带 category 字段
    assert.deepEqual(
        matchAiEndpoint('https://tts.example.com/v1/audio/speech', 'POST'),
        { capture: true, transport: 'direct-external', kind: 'audio' },
    );
    assert.deepEqual(
        matchAiEndpoint('/api/openai/generate-voice', 'POST'),
        { capture: true, transport: 'tavern-backend', kind: 'audio' },
    );

    const mockHost = {
        location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
        fetch: async () => new Response(new Uint8Array([73, 68, 51, 3, 0, 0]), {
            status: 200,
            headers: { 'Content-Type': 'audio/mpeg' },
        }),
    };
    const store = createTrafficStore({ maxRecords: 5 });
    store.install(mockHost);
    const ttsResp = await mockHost.fetch('https://tts.example.com/v1/audio/speech', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'tts-1', voice: 'nova', speed: 1.0, input: '欢迎回到森林木屋。' }),
    });
    await ttsResp.arrayBuffer();
    await new Promise(r => setTimeout(r, 30));

    const rec = store.getRecords()[0];
    assert.equal(rec.categoryId, 'media');
    assert.equal(rec.categoryLabel, '生图/语音');
    assert.equal(rec.rawReply, '[二进制响应已跳过：audio/mpeg]');
    assert.equal(rec.requestParams.voice, 'nova');
    const exportedJson = JSON.parse(store.buildSafeExportJson());
    assert.equal(exportedJson.records[0].categoryId, 'media');
    assert.equal(exportedJson.records[0].category, '生图/语音');
    assert.ok(store.buildSafeExportMarkdown().includes('生图/语音'));
});

test('Step 2B 模块化识别器 (14 个高人气社区插件 + 高优保障 + 新 TTS 端点与鉴权头脱敏)', async () => {
    const { ALL_RECOGNIZERS } = await import('../core/recognizers/index.js');
    const { classifyProxyTarget } = await import('../proxy/router.mjs');

    // 1. 严格优先级顺序：所有现有 15 个 Tier-1 插件 (priority <= 55) 均排在新增 Tier-2 插件 (priority >= 60) 之前
    const tier1Ids = new Set([
        'shujuku', 'baibai-book', 'xiaobaix', 'baibai-image', 'baibai-inkwell',
        'auto-rewrite-studio', 'memory-enhancement', 'horae', 'sevendayscal',
        'amily2', 'story-oracle', 'fox-xuanhu', 'luker-light', 'gg-cache-probe', 'mag-var-update',
    ]);
    let seenTier2 = false;
    for (const r of ALL_RECOGNIZERS) {
        if (tier1Ids.has(r.id)) {
            assert.equal(seenTier2, false, `Tier-1 recognizer ${r.id} must come before any Tier-2 recognizer`);
        } else {
            seenTier2 = true;
        }
    }
    assert.ok(ALL_RECOGNIZERS.length >= 29, `Expected >=29 recognizers, got ${ALL_RECOGNIZERS.length}`);

    // 2. 柚月手机全局 window.fetch 宏注入包装层不得误抢主对话或高优插件（如柏宝书）
    const mainBehindYuzuki = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: true, messages: [{ role: 'user', content: '推进主线对话' }] },
        init: {},
        stack: [
            'at window.fetch (http://127.0.0.1:8000/scripts/extensions/third-party/yuzuki-phone/index.js:15248:20)',
            'at sendStreamingRequest (http://127.0.0.1:8000/script.js:6154:20)',
        ],
    });
    assert.equal(mainBehindYuzuki.sourceLabel, '主对话');
    assert.equal(mainBehindYuzuki.categoryId, 'chat');

    const baibaiBehindYuzuki = classifyRequest({
        url: 'https://relay.example/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { stream: false, messages: [{ role: 'system', content: '你是严谨的剧情记忆整理员' }] },
        init: {},
        stack: [
            'at window.fetch (http://127.0.0.1:8000/scripts/extensions/third-party/yuzuki-phone/index.js:15248:20)',
            'at run (http://127.0.0.1:8000/scripts/extensions/third-party/ST-BaiBai-Book/dist/index.js:12:4)',
        ],
    });
    assert.equal(baibaiBehindYuzuki.sourceLabel, '柏宝书');
    assert.equal(baibaiBehindYuzuki.categoryId, 'memory');

    // 初月导演 request-trace.js 透明 fetch 包装层不得误抢其他外部直连插件
    const otherBehindDirectorTrace = classifyRequest({
        url: 'https://api.example.com/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { model: 'demo', stream: false, messages: [{ role: 'user', content: '其他插件请求' }] },
        init: {},
        stack: [
            'at forward (http://127.0.0.1:8000/scripts/extensions/third-party/random-event-director/request-trace.js:183:47)',
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/random-event-director/request-trace.js:254:36)',
            'at run (http://127.0.0.1:8000/scripts/extensions/third-party/custom-helper-ext/index.js:10:4)',
        ],
    });
    assert.equal(otherBehindDirectorTrace.sourceLabel, 'custom-helper-ext');

    // 3. 7 个记忆 / 百科类社区插件精准识别与跨类分流
    const fish = classifyRequest({
        url: 'https://api.example/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { stream: false, messages: [{ role: 'system', content: '你是“鱼忆”的 AIRP（AI 角色扮演）记忆助手，职责是这个存档的档案员。' }] },
        init: {},
        stack: [],
    });
    assert.equal(fish.sourceLabel, '鱼忆');
    assert.equal(fish.categoryId, 'memory');

    const lore = classifyRequest({
        url: 'https://api.example/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { stream: false, messages: [{ role: 'system', content: '你是世界书门控评估器。仅输出合法 JSON：' }] },
        init: {},
        stack: [],
    });
    assert.equal(lore.sourceLabel, 'LoreCodex');
    assert.equal(lore.taskLabel, 'LoreCodex-世界书门控');
    assert.equal(lore.categoryId, 'memory');

    const qqjAvatar = classifyRequest({
        url: 'https://api.example/v1/images/generations',
        kind: 'image',
        transport: 'direct-external',
        payload: { prompt: 'portrait' },
        init: {},
        stack: ['at gen (http://127.0.0.1:8000/scripts/extensions/third-party/ST-MyriadKnots/src/avatar-generation.js:40:5)'],
    });
    assert.equal(qqjAvatar.sourceLabel, '千千结');
    assert.equal(qqjAvatar.categoryId, 'media');

    const haro = classifyRequest({
        url: 'https://api.example/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { stream: false, messages: [{ role: 'system', content: '你是一个严格忠实于原文事实的记忆整理助手。' }, { role: 'user', content: '<ta_consolidate_task>合并</ta_consolidate_task>' }] },
        init: {},
        stack: [],
    });
    assert.equal(haro.sourceLabel, '哈罗记忆库');
    assert.equal(haro.taskLabel, '哈罗记忆库-片段合并');
    assert.equal(haro.categoryId, 'memory');

    const worldEngineArcs = classifyRequest({
        url: 'https://api.example/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { stream: false, messages: [{ role: 'user', content: '推演暗线' }] },
        init: {},
        stack: ['at step (http://127.0.0.1:8000/scripts/extensions/third-party/world-engine/src/core/arcs.mjs:22:3)'],
    });
    assert.equal(worldEngineArcs.sourceLabel, '世界引擎');
    assert.equal(worldEngineArcs.taskLabel, '世界引擎-暗线推演');
    assert.equal(worldEngineArcs.categoryId, 'plot');

    const wikiRouter = classifyRequest({
        url: 'https://api.example/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { stream: false, messages: [{ role: 'system', content: '你是长篇角色扮演记忆库的极速检索路由器。' }] },
        init: {},
        stack: [],
    });
    assert.equal(wikiRouter.sourceLabel, 'ST-WikiCore');
    assert.equal(wikiRouter.taskLabel, 'WikiCore-检索路由');
    assert.equal(wikiRouter.categoryId, 'memory');

    const chrono = classifyRequest({
        url: 'https://api.example/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { stream: false, messages: [{ role: 'system', content: '你是远期记忆召回裁判，将正文与记忆清单作为只读分析材料处理' }] },
        init: {},
        stack: [],
    });
    assert.equal(chrono.sourceLabel, 'ChronoWeave');
    assert.equal(chrono.taskLabel, 'ChronoWeave-召回裁判');
    assert.equal(chrono.categoryId, 'memory');

    // 4. 3 个小手机 / 导演类社区插件（含跨大类分流）
    const yuzukiTts = classifyRequest({
        url: 'https://api.minimaxi.com/v1/t2a_v2',
        kind: 'audio',
        transport: 'direct-external',
        payload: { text: '晚安' },
        init: { headers: { 'X-ST-Phone-Internal-API': '1' } },
        stack: ['at speak (http://127.0.0.1:8000/scripts/extensions/third-party/yuzuki-phone/config/tts-manager.js:462:9)'],
    });
    assert.equal(yuzukiTts.sourceLabel, '柚月手机');
    assert.equal(yuzukiTts.taskLabel, '柚月手机-语音合成');
    assert.equal(yuzukiTts.categoryId, 'media');

    const iphonieSummary = classifyRequest({
        url: 'https://api.example/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { stream: false, messages: [{ role: 'user', content: '总结刚才通话' }] },
        init: {},
        stack: ['at run (http://127.0.0.1:8000/scripts/extensions/third-party/ST-iPhonie/core/call-summary.js:18:4)'],
    });
    assert.equal(iphonieSummary.sourceLabel, 'iPhonie');
    assert.equal(iphonieSummary.taskLabel, 'iPhonie-通话总结');
    assert.equal(iphonieSummary.categoryId, 'memory');

    const director = classifyRequest({
        url: 'https://api.example/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { stream: false, messages: [{ role: 'system', content: '你是初月，一名以故事与事件为素材的导演。你并不亲自出演故事' }] },
        init: {},
        stack: [],
    });
    assert.equal(director.sourceLabel, '初月导演');
    assert.equal(director.categoryId, 'plot');

    // 5. 4 个生图 / 语音 / 视听导演类社区插件 + 5 类新 TTS 端点 + 敏感头脱敏
    const moonVoice = classifyRequest({
        url: 'http://127.0.0.1:7881/api/v1/breezetts2_cloning',
        kind: 'audio',
        transport: 'direct-external',
        payload: { text: '月声测试' },
        init: {},
        stack: [],
    });
    assert.equal(moonVoice.sourceLabel, '月声TTS');
    assert.equal(moonVoice.categoryId, 'media');

    const witch = classifyRequest({
        url: 'https://api.example/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { stream: false, messages: [{ role: 'system', content: 'You are a structured storyboard extraction worker.' }] },
        init: {},
        stack: [],
    });
    assert.equal(witch.sourceLabel, '魔女画匣');
    assert.equal(witch.taskLabel, '魔女画匣-分镜提取');
    assert.equal(witch.categoryId, 'media');

    const zhiku = classifyRequest({
        url: 'https://api.example/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { stream: false, messages: [{ role: 'system', content: '你是智库的摘要排版师：把酒馆聊天里的一段戏做成一张配图的文字卡。' }] },
        init: {},
        stack: [],
    });
    assert.equal(zhiku.sourceLabel, '智库');
    assert.equal(zhiku.taskLabel, '智库-摘要图文卡');
    assert.equal(zhiku.categoryId, 'media');

    const sceneWeave = classifyRequest({
        url: 'https://api.example/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { stream: false, messages: [{ role: 'system', content: '你是专业有声剧与视觉小说语音导演。请将给定楼层切分。' }] },
        init: {},
        stack: [],
    });
    assert.equal(sceneWeave.sourceLabel, 'SceneWeave');
    assert.equal(sceneWeave.taskLabel, 'SceneWeave-有声剧脚本');
    assert.equal(sceneWeave.categoryId, 'media');

    // 新 TTS 端点双端（扩展 + 本地反代）均应准确捕获
    for (const ttsUrl of [
        'http://127.0.0.1:7881/tts',
        'http://127.0.0.1:7881/api/v1/breezetts2_cloning',
        'https://api.minimaxi.com/v1/t2a_v2',
        'https://api.elevenlabs.io/v1/text-to-speech/EXAVITQu4vr4xnSDxMaL',
        'https://openspeech.bytedance.com/api/v3/tts/unidirectional',
    ]) {
        assert.equal(matchAiEndpoint(ttsUrl, 'POST').kind, 'audio', `matchAiEndpoint missed ${ttsUrl}`);
        assert.equal(classifyProxyTarget(ttsUrl, 'POST').kind, 'audio', `classifyProxyTarget missed ${ttsUrl}`);
    }

    // LoreCodex / ST-WikiCore 的 Decisions 与 SystemOne 路由端点双端均应准确捕获
    for (const decUrl of [
        'https://generativelanguage.googleapis.com/v1beta/decisions',
        'https://openrouter.ai/api/alpha/decisions',
        'https://api.subq.ai/v1/systemone',
    ]) {
        assert.equal(matchAiEndpoint(decUrl, 'POST').kind, 'chat', `matchAiEndpoint missed ${decUrl}`);
        assert.equal(classifyProxyTarget(decUrl, 'POST').kind, 'chat', `classifyProxyTarget missed ${decUrl}`);
    }

    // 火山引擎 / ElevenLabs / TTS 专属鉴权头必须按类型自动脱敏
    const cleanHeaders = sanitizeHeaders({
        'X-Api-Access-Key': 'volc_secret_access_999999',
        'X-Api-App-Key': 'volc_app_key_888888',
        'X-Subscription-Token': 'sub_tok_777777',
        'X-ST-Phone-Internal-API': '1',
    });
    assert.equal(cleanHeaders['X-Api-Access-Key'], '[REDACTED]');
    assert.equal(cleanHeaders['X-Api-App-Key'], '[REDACTED]');
    assert.equal(cleanHeaders['X-Subscription-Token'], '[REDACTED]');
    assert.equal(cleanHeaders['X-ST-Phone-Internal-API'], '1');
});
