import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { classifyProxyTarget, resolveUpstreamUrl } from '../proxy/router.mjs';
import { createProxyServer } from '../proxy/server.mjs';

test('proxy router: 动态前缀、折叠单斜杠、默认上游 /v1 去重与协议校验', () => {
    // 1. 标准动态前缀
    const r1 = resolveUpstreamUrl('/proxy/https://api.example.com/v1/chat/completions?foo=1');
    assert.deepEqual(r1, {
        ok: true,
        mode: 'dynamic',
        targetUrl: 'https://api.example.com/v1/chat/completions?foo=1',
    });

    // 2. 兼容客户端把 https:// 折叠成 https:/
    const r2 = resolveUpstreamUrl('/proxy/https:/api.example.com/v1/messages');
    assert.deepEqual(r2, {
        ok: true,
        mode: 'dynamic',
        targetUrl: 'https://api.example.com/v1/messages',
    });

    // 3. 默认上游 /v1 去重
    const r3 = resolveUpstreamUrl('/v1/chat/completions', 'https://proxy.example.com/v1');
    assert.deepEqual(r3, {
        ok: true,
        mode: 'default',
        targetUrl: 'https://proxy.example.com/v1/chat/completions',
    });

    // 4. 默认上游非 /v1（如 Gemini 原生 /v1beta）
    const r4 = resolveUpstreamUrl('/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse', 'https://generativelanguage.googleapis.com');
    assert.deepEqual(r4, {
        ok: true,
        mode: 'default',
        targetUrl: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    });

    // 5. 拒绝非 http/https 协议
    const r5 = resolveUpstreamUrl('/proxy/file:///etc/passwd');
    assert.equal(r5.ok, false);
    assert.equal(r5.status, 400);

    // 6. GET /v1/models 不污染 AI 记录列表，POST 生成进入记录
    assert.equal(classifyProxyTarget('https://api.example.com/v1/models', 'GET').record, false);
    assert.equal(classifyProxyTarget('https://api.example.com/v1/chat/completions', 'POST').kind, 'chat');
});

test('proxy server: 真实本地 HTTP 反向代理透传 SSE、Gemini 原生解析、脱敏落盘与重启恢复', async () => {
    const tmpLogs = fs.mkdtempSync(path.join(os.tmpdir(), 'stti-proxy-test-'));

    // 启动本地模拟上游 API 服务器
    const upstream = http.createServer((req, res) => {
        if (req.url.startsWith('/v1/chat/completions')) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            res.write('data: {"choices":[{"delta":{"reasoning_content":"上游思考过程"}}]}\n\n');
            res.write('data: {"choices":[{"delta":{"content":"真实流式回复内容"},"finish_reason":"stop"}],"usage":{"prompt_tokens":321,"completion_tokens":45}}\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
            return;
        }
        if (req.url.startsWith('/v1beta/models/gemini-2.5-flash:generateContent')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                candidates: [{
                    finishReason: 'STOP',
                    content: {
                        parts: [
                            { text: 'Gemini思考', thought: true },
                            { text: 'Gemini原文回复' },
                        ],
                    },
                }],
                usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 88 },
            }));
            return;
        }
        res.writeHead(404);
        res.end('not found');
    });

    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = upstream.address().port;
    const upstreamBase = `http://127.0.0.1:${upstreamPort}`;

    const proxy = createProxyServer({
        host: '127.0.0.1',
        port: 0,
        defaultUpstream: upstreamBase,
        persist: true,
        logsDir: tmpLogs,
        token: 'secret-panel-pass',
    });

    const { port: proxyPort } = await proxy.start();
    const proxyBase = `http://127.0.0.1:${proxyPort}`;

    try {
        // 1. CORS OPTIONS 预检（兼容 TauriTavern / WebView）
        const optRes = await fetch(`${proxyBase}/v1/chat/completions`, {
            method: 'OPTIONS',
            headers: { Origin: 'tauri://localhost' },
        });
        assert.equal(optRes.status, 204);
        assert.equal(optRes.headers.get('access-control-allow-origin'), 'tauri://localhost');

        // 2. 动态前缀路由 + 流式 SSE 逐块透传
        const sseRes = await fetch(`${proxyBase}/proxy/${upstreamBase}/v1/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer sk-real-user-key-99999999',
                'User-Agent': 'TauriTavern/1.0',
            },
            body: JSON.stringify({
                model: 'pg-gemini-4-hydrogen',
                stream: true,
                messages: [{ role: 'user', content: '你好，反代测试' }],
            }),
        });
        assert.equal(sseRes.status, 200);
        const sseText = await sseRes.text();
        assert.ok(sseText.includes('真实流式回复内容'));

        // 3. 默认上游路由 + Gemini 原生协议 + URL query key 脱敏
        const gemRes = await fetch(`${proxyBase}/v1beta/models/gemini-2.5-flash:generateContent?key=AIzaSySecretKey1234567890abcdef`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'Luker/2.0' },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: 'Gemini 原生请求测试' }] }],
            }),
        });
        assert.equal(gemRes.status, 200);
        const gemJson = await gemRes.json();
        assert.equal(gemJson.candidates[0].content.parts[1].text, 'Gemini原文回复');

        // 4. 面板管理 API token 鉴权校验
        const unauthRes = await fetch(`${proxyBase}/inspector/api/state`);
        assert.equal(unauthRes.status, 401);

        const stateRes = await fetch(`${proxyBase}/inspector/api/state`, {
            headers: { 'x-stti-token': 'secret-panel-pass' },
        });
        assert.equal(stateRes.status, 200);
        const stateData = await stateRes.json();
        assert.equal(stateData.records.length, 2);

        const [recGem, recSse] = stateData.records;
        // 核验 Gemini 原生记录：路径自动提模型、key 脱敏、域名透明
        assert.equal(recGem.model, 'gemini-2.5-flash');
        assert.equal(recGem.clientHint, 'Luker');
        assert.equal(recGem.reasoning, 'Gemini思考');
        assert.equal(recGem.rawReply, 'Gemini原文回复');
        assert.ok(!recGem.url.includes('AIzaSySecretKey1234567890abcdef'));
        assert.ok(recGem.url.includes(`127.0.0.1:${upstreamPort}`));

        // 核验动态路由 SSE 记录：Authorization 脱敏、TauriTavern 识别、思考+正文+Token 完整
        assert.equal(recSse.routeMode, 'dynamic');
        assert.equal(recSse.clientHint, 'TauriTavern');
        assert.equal(recSse.requestHeaders.authorization, '[REDACTED]');
        assert.equal(recSse.reasoning, '上游思考过程');
        assert.equal(recSse.rawReply, '真实流式回复内容');
        assert.equal(recSse.usage.promptTokens, 321);

        // 5. 核验导出 JSON 不含明文密钥
        const expRes = await fetch(`${proxyBase}/inspector/api/export?format=json&token=secret-panel-pass`);
        const expText = await expRes.text();
        assert.ok(!expText.includes('sk-real-user-key-99999999'));
        assert.ok(!expText.includes('AIzaSySecretKey1234567890abcdef'));

        // 等待异步日志落盘完成后测试重启恢复
        await new Promise(r => setTimeout(r, 60));
        await proxy.stop();

        const proxy2 = createProxyServer({
            host: '127.0.0.1',
            port: 0,
            persist: true,
            logsDir: tmpLogs,
        });
        assert.equal(proxy2.getRecords().length, 2);
        assert.equal(proxy2.getRecords()[0].rawReply, 'Gemini原文回复');
        await proxy2.stop();
    } finally {
        await proxy.stop().catch(() => {});
        await new Promise(resolve => upstream.close(resolve));
        fs.rmSync(tmpLogs, { recursive: true, force: true });
    }
});
