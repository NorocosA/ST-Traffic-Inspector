import assert from 'node:assert/strict';
import test from 'node:test';

import { buildDiagnosticCardMarkdown, describeErrorStatus } from '../core/analytics.js';
import { classifyRequest, matchAiEndpoint } from '../core/classify.js';
import { createTrafficStore } from '../core/interceptor.js';
import { createSseAccumulator, extractRequestInput, parseJsonResponse } from '../core/parser.js';
import { createProxyServer } from '../proxy/server.mjs';

test('Luker 与 TauriTavern 全量 AI / 向量 / 生图 / 语音 / 图生文端点匹配准确不误归类', () => {
    // 1. 单数 /api/vector/* 与 kobold embed / rerank（SillyTavern、Luker、TauriTavern 通用）
    for (const ep of [
        '/api/vector/query',
        '/api/vector/query-multi',
        '/api/vector/query-by-vector',
        '/api/vector/insert',
        '/api/vector/list',
        '/api/vector/test',
        '/api/backends/kobold/embed',
    ]) {
        const m = matchAiEndpoint(ep, 'POST');
        assert.equal(m.capture, true, `${ep} should capture`);
        assert.equal(m.kind, 'embedding', `${ep} should be embedding`);
    }
    assert.deepEqual(matchAiEndpoint('/api/vector/rerank', 'POST'), {
        capture: true,
        transport: 'tavern-backend',
        kind: 'rerank',
    });

    // 2. Luker & TT 生图/视频端点绝不误落入 chat
    for (const ep of [
        '/api/google/generate-image',
        '/api/google/generate-video',
        '/api/openai/generate-image',
        '/api/openai/generate-video',
        '/api/openrouter/image/generate',
        '/api/novelai/generate-image',
        '/api/horde/generate-image',
        '/api/sd/generate',
        '/api/sd/chat-image/generate',
        '/api/sd/falai/generate',
        '/api/sd/aimlapi/generate-image',
        '/api/sd/workersai/generate',
    ]) {
        const m = matchAiEndpoint(ep, 'POST');
        assert.equal(m.capture, true, `${ep} should capture`);
        assert.equal(m.kind, 'image', `${ep} must be image (not chat)`);
    }

    // 3. Luker & TT TTS 语音端点绝不误落入 chat
    for (const ep of [
        '/api/google/generate-voice',
        '/api/google/generate-native-tts',
        '/api/openai/generate-voice',
        '/api/openai/custom/generate-voice',
        '/api/openai/chutes/generate-voice',
        '/api/novelai/generate-voice',
        '/api/volcengine/generate-voice',
        '/api/minimax/generate-voice',
        '/api/speech/elevenlabs/synthesize',
        '/api/speech/pollinations/generate',
        '/api/tts/grok/generate',
        '/api/tts/mimo/generate',
        '/api/azure/generate',
    ]) {
        const m = matchAiEndpoint(ep, 'POST');
        assert.equal(m.capture, true, `${ep} should capture`);
        assert.equal(m.kind, 'audio', `${ep} must be audio (not chat)`);
    }

    // 4. NovelAI / Horde 文本补全与多模态 Caption 端点
    assert.equal(matchAiEndpoint('/api/novelai/generate', 'POST').kind, 'text');
    assert.equal(matchAiEndpoint('/api/horde/generate-text', 'POST').kind, 'text');
    for (const ep of ['/api/openai/caption-image', '/api/google/caption-image', '/api/anthropic/caption-image', '/api/extra/caption']) {
        const m = matchAiEndpoint(ep, 'POST');
        assert.equal(m.capture, true, `${ep} should capture`);
        const cls = classifyRequest({ url: ep, kind: m.kind, transport: m.transport, payload: {}, init: {}, stack: [] });
        assert.equal(cls.categoryId, 'media');
        assert.equal(cls.sourceLabel, '图像识别');
    }

    // 5. /proxy/ 单斜杠折叠与 URL 编码兼容
    assert.equal(matchAiEndpoint('/proxy/https:/api.example.com/v1/chat/completions', 'POST').capture, true);
    assert.equal(matchAiEndpoint('/proxy/https%3A%2F%2Fapi.example.com%2Fv1%2Fembeddings', 'POST').kind, 'embedding');
});

test('Luker 内置扩展（memory-graph / orchestrator / character-editor-assistant）与 custom-request-core.js 准确归类', () => {
    const mgLlm = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'user', content: 'extract graph' }] },
        init: {},
        stack: [
            'at sendRequest (http://127.0.0.1:8000/scripts/custom-request-core.js:131:20)',
            'at runExtraction (http://127.0.0.1:8000/scripts/extensions/memory-graph/extractor.js:88:12)',
        ],
    });
    assert.equal(mgLlm.sourceLabel, 'Luker 记忆图谱');
    assert.equal(mgLlm.categoryId, 'memory');

    const mgVec = classifyRequest({
        url: '/api/vector/query',
        kind: 'embedding',
        transport: 'tavern-backend',
        payload: { collectionId: 'mg_1', searchText: '城堡往事', topK: 5 },
        init: {},
        stack: [
            'at vectorFetch (http://127.0.0.1:8000/scripts/embedding-service.js:84:20)',
            'at queryGraph (http://127.0.0.1:8000/scripts/extensions/memory-graph/vector-index.js:42:10)',
        ],
    });
    assert.equal(mgVec.sourceLabel, 'Luker 记忆图谱');
    assert.equal(mgVec.categoryId, 'vector');

    const orchNode = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'user', content: 'plan beat' }] },
        init: {},
        stack: [
            'at generateTask (http://127.0.0.1:8000/scripts/generate-task.js:1265:12)',
            'at runNode (http://127.0.0.1:8000/scripts/extensions/orchestrator/director-runtime.js:435:9)',
        ],
    });
    assert.equal(orchNode.sourceLabel, 'Luker 编排器');
    assert.equal(orchNode.categoryId, 'plot');

    const orchMain = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: true, messages: [{ role: 'user', content: 'hi' }] },
        init: {},
        stack: [
            'at generateTaskStream (http://127.0.0.1:8000/scripts/generate-task.js:1455:12)',
            'at generateTaskStreamForMainAgent (http://127.0.0.1:8000/scripts/extensions/orchestrator/director-runtime.js:620:9)',
        ],
    });
    assert.equal(orchMain.categoryId, 'chat');
    assert.equal(orchMain.sourceLabel, '主对话');
});

test('Luker ws-delivery 合并大小写 Content-Type（报错 JSON / 二进制图片）与 HTTP 499 中止状态正确处理', async () => {
    const store = createTrafficStore({ enabled: true });

    const mockHost = {
        fetch: async (url) => {
            if (url === '/api/backends/chat-completions/generate') {
                // 模拟 Luker ws-delivery.js 同时展开 'content-type' 与 'Content-Type' 导致逗号拼接头
                return new Response(JSON.stringify({ error: { message: 'Upstream 429 rate limited' } }), {
                    status: 429,
                    headers: { 'content-type': 'text/event-stream; charset=utf-8, application/json' },
                });
            }
            if (url === '/api/google/generate-image') {
                return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), {
                    status: 200,
                    headers: { 'content-type': 'application/json; charset=utf-8, image/png' },
                });
            }
            if (url === '/api/vector/query') {
                return new Response('Aborted from request inspector', {
                    status: 499,
                    headers: { 'content-type': 'text/plain' },
                });
            }
            return new Response('{}', { status: 200 });
        },
    };

    store.install(mockHost);

    await mockHost.fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        body: JSON.stringify({ model: 'gemini-2.5-pro', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    await mockHost.fetch('/api/google/generate-image', {
        method: 'POST',
        body: JSON.stringify({ prompt: 'a sunset over mountains' }),
    });
    await mockHost.fetch('/api/vector/query', {
        method: 'POST',
        body: JSON.stringify({ collectionId: 'chat_1', searchText: '昔日誓言', topK: 5 }),
    });

    await new Promise(r => setTimeout(r, 60));
    const recs = store.getRecords();
    assert.equal(recs.length, 3);

    const vecRec = recs[0];
    assert.equal(vecRec.status, 'aborted');
    assert.equal(vecRec.httpStatus, 499);
    assert.equal(vecRec.categoryId, 'vector');
    assert.equal(vecRec.messages[0]?.content, '昔日誓言');

    const imgRec = recs[1];
    assert.equal(imgRec.status, 'success');
    assert.equal(imgRec.categoryId, 'media');
    assert.match(imgRec.rawReply, /\[二进制响应已跳过/);

    const errRec = recs[2];
    assert.equal(errRec.status, 'error');
    assert.equal(errRec.httpStatus, 429);
    assert.match(errRec.errorMessage, /Upstream 429 rate limited/);
});

test('TauriTavern HTTP 200 合成错误响应（tauritavern-error-*）与标准向量载荷解析', () => {
    const nonStreamErr = parseJsonResponse({
        id: 'tauritavern-error-1700000000',
        object: 'chat.completion',
        model: 'gpt-4o',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Upstream connection refused' }, finish_reason: 'stop' }],
    }, { ok: true });
    assert.equal(nonStreamErr.errorMessage, 'Upstream connection refused');
    assert.equal(nonStreamErr.rawText, 'Upstream connection refused');

    const sse = createSseAccumulator();
    sse.pushText('data: {"id":"tauritavern-error-chunk-1700000001","choices":[{"delta":{"content":"Invalid API key"}}]}\n\n');
    sse.pushText('data: [DONE]\n\n');
    const sseFinal = sse.finish();
    assert.equal(sseFinal.errorMessage, 'Invalid API key');
    assert.equal(sseFinal.rawText, 'Invalid API key');

    const vecInput = extractRequestInput({
        collectionId: 'world_lore',
        items: [{ hash: 1, text: '银月城邦史' }, { hash: 2, text: '铁炉堡条约' }],
        topK: 8,
    });
    assert.equal(vecInput.messages.length, 2);
    assert.equal(vecInput.messages[0].content, '银月城邦史');
    assert.equal(vecInput.params.collectionId, 'world_lore');
    assert.equal(vecInput.params.topK, 8);

    const vecResp = parseJsonResponse({
        hashes: [1, 2],
        metadata: [{ hash: 1, score: 0.91, text: '银月城邦史' }],
    }, { ok: true });
    assert.match(vecResp.rawText, /向量检索命中：2 条/);
});

test('独立本地反代二进制流零损透传不乱码，且支持 HTTP 499 与单斜杠归一化', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff]);
    const srv = createProxyServer({
        host: '127.0.0.1',
        port: 0,
        persist: false,
        upstreamFetch: async (url) => {
            if (url.includes('/images/generations')) {
                return new Response(pngBytes, {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                });
            }
            return new Response('cancelled', { status: 499, headers: { 'content-type': 'text/plain' } });
        },
    });
    const started = await srv.start();
    const localBase = started.addresses?.local || `http://127.0.0.1:${started.port}`;
    try {
        const resImg = await fetch(`${localBase}/proxy/https:/img.example.com/v1/images/generations`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'TauriTavern/2.5.1' },
            body: JSON.stringify({ prompt: 'starry sky' }),
        });
        assert.equal(resImg.status, 200);
        const gotBuf = Buffer.from(await resImg.arrayBuffer());
        assert.deepEqual(gotBuf, pngBytes);

        const res499 = await fetch(`${localBase}/proxy/https://api.example.com/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'Luker/1.0' },
            body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(res499.status, 499);

        const recs = srv.getRecords();
        assert.equal(recs.length, 2);
        assert.equal(recs[0].status, 'aborted');
        assert.equal(recs[0].clientHint, 'Luker');
        assert.equal(recs[1].status, 'success');
        assert.equal(recs[1].clientHint, 'TauriTavern');
        assert.match(recs[1].rawReply, /二进制响应已原样透传：image\/png/);
    } finally {
        await srv.stop();
    }
});

test('Vertex / SSE HTTP 200 开流后断流、流内携带错误码与安全拦截不再误显示为「失败 200」', async () => {
    // 1. SSE 流内带 code: 503 + status: UNAVAILABLE
    const sse = createSseAccumulator();
    sse.pushText('data: {"error":{"code":503,"status":"UNAVAILABLE","message":"Vertex model overloaded"}}\n\n');
    const sseFinal = sse.finish();
    assert.equal(sseFinal.errorMessage, '[503 UNAVAILABLE] Vertex model overloaded');

    const info503 = describeErrorStatus({
        status: 'error',
        httpStatus: 200,
        stream: true,
        errorMessage: sseFinal.errorMessage,
    });
    assert.equal(info503.badgeText, '失败 503');
    assert.equal(info503.headerSuffix, '上游 503 · 外层 HTTP 200');

    // 2. HTTP 200 开流后 Premature close（典型 Vertex/反代长思考断流）
    const store = createTrafficStore({ enabled: true });
    const mockHost = {
        fetch: async () => {
            const stream = new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode(': keep-alive\n\n'));
                    setTimeout(() => controller.error(new Error('Premature close')), 15);
                },
            });
            return new Response(stream, {
                status: 200,
                headers: { 'content-type': 'text/event-stream; charset=utf-8' },
            });
        },
    };
    store.install(mockHost);
    const resp = await mockHost.fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        body: JSON.stringify({ model: 'gemini-4-argon', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    await resp.text().catch(() => {});
    await new Promise(r => setTimeout(r, 50));

    const rec = store.getRecords()[0];
    assert.equal(rec.status, 'error');
    assert.equal(rec.httpStatus, 200);
    assert.match(rec.errorMessage, /流式连接中断 \(上游提前断流\): Error: Premature close/);
    assert.ok(!rec.errorMessage.includes('旁路读取响应异常'));

    const dropInfo = describeErrorStatus(rec);
    assert.equal(dropInfo.badgeText, '断流');
    assert.equal(dropInfo.headerSuffix, 'HTTP 200 开流后中断');

    const helpCard = buildDiagnosticCardMarkdown(rec);
    assert.match(helpCard, /HTTP 200 开流后中断/);
    assert.ok(!helpCard.includes('(HTTP 200)'));

    // 3. Vertex / Gemini HTTP 200 promptFeedback.blockReason 拦截
    const blocked = parseJsonResponse({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }, { ok: true });
    assert.equal(blocked.errorMessage, '[BLOCKED] PROHIBITED_CONTENT');
    const blockedInfo = describeErrorStatus({
        status: 'error',
        httpStatus: 200,
        stream: false,
        errorMessage: blocked.errorMessage,
    });
    assert.equal(blockedInfo.badgeText, '响应报错');
    assert.equal(blockedInfo.headerSuffix, 'HTTP 200 · 响应体内报错');

    // 4. 真实 HTTP 429 保持「失败 429」
    const info429 = describeErrorStatus({ status: 'error', httpStatus: 429, stream: true, errorMessage: 'Rate limit' });
    assert.equal(info429.badgeText, '失败 429');
});

test('红鸟工具箱 (SillyTavern-RedBird-Tools) 双层 window.fetch 透明包装穿透不误抢来源', () => {
    const quietThroughRbt = classifyRequest({
        url: '/api/backends/chat-completions/generate',
        kind: 'chat',
        transport: 'tavern-backend',
        payload: { stream: false, messages: [{ role: 'user', content: 'quiet task' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:376:27)',
            'at window.fetch (http://127.0.0.1:8000/scripts/extensions/third-party/JS-Slash-Runner/dist/index.js:74:145292)',
            'at GB.window.fetch (http://127.0.0.1:8000/scripts/extensions/third-party/SillyTavern-RedBird-Tools/dist/index.js:28:4155)',
            'at window.fetch (http://127.0.0.1:8000/scripts/extensions/third-party/SillyTavern-RedBird-Tools/dist/index.js:20:24122)',
        ],
    });
    assert.equal(quietThroughRbt.sourceLabel, '主对话');
    assert.equal(quietThroughRbt.taskLabel, '对话 / 静默生成');
    assert.equal(quietThroughRbt.categoryId, 'chat');

    const otherPluginThroughRbt = classifyRequest({
        url: 'https://api.example.com/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { stream: false, messages: [{ role: 'user', content: 'summarize chapter' }] },
        init: {},
        stack: [
            'at wrappedFetch (http://127.0.0.1:8000/scripts/extensions/third-party/ST-Traffic-Inspector/core/interceptor.js:376:27)',
            'at GB.window.fetch (http://127.0.0.1:8000/scripts/extensions/third-party/redbird-tools/dist/index.js:28:4155)',
            'at runSummary (http://127.0.0.1:8000/scripts/extensions/third-party/fish-memory/index.js:120:15)',
        ],
    });
    assert.equal(otherPluginThroughRbt.sourceLabel, '鱼忆');
    assert.equal(otherPluginThroughRbt.categoryId, 'memory');
});
