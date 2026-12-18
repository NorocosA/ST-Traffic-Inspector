import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    buildDiagnosticCardMarkdown,
    compareRequestInputs,
    computeLineDiff,
    computeTimingMetrics,
    findDefaultCompareTarget,
    formatTimingBadge,
    hasVisibleMainOutput,
    summarizeSessionRecords,
} from '../core/analytics.js';
import { createTrafficStore } from '../core/interceptor.js';
import { createProxyServer } from '../proxy/server.mjs';

test('analytics v1.3.0: Prompt Cache 前缀 Diff 精准识别一致、尾部追加、前缀断点、tools 变动与模型切换', () => {
    const base = {
        id: 1,
        categoryId: 'chat',
        sourceLabel: '主对话',
        model: 'gemini-4-argon',
        tools: [{ type: 'function', function: { name: 'submit_story', parameters: { properties: { text: { type: 'string' } } } } }],
        totalInputChars: 120,
        usage: { promptTokens: 1000, completionTokens: 200, cachedTokens: 800 },
        messages: [
            { index: 0, role: 'system', name: '', content: '你是叙事助手。\n保持文风细腻。', chars: 15 },
            { index: 1, role: 'user', name: '', content: '【当前状态】地点：旧港口\n时间：22:00', chars: 20 },
            { index: 2, role: 'assistant', name: '', content: '海风吹过灯塔下的石阶。', chars: 11 },
        ],
    };

    // 1. 100% 一致（重Roll）
    const identical = structuredClone(base);
    identical.id = 2;
    const cmpId = compareRequestInputs(base, identical);
    assert.equal(cmpId.verdict.code, 'identical');
    assert.equal(cmpId.effectiveCacheRatio, 100);
    assert.equal(cmpId.sharedPrefixCount, 3);

    // 2. 缓存友好（仅尾部追加新对话）
    const appended = structuredClone(base);
    appended.id = 3;
    appended.messages.push({ index: 3, role: 'user', name: '', content: '继续往前走。', chars: 6 });
    appended.totalInputChars = 126;
    const cmpApp = compareRequestInputs(base, appended);
    assert.equal(cmpApp.verdict.code, 'cache_friendly');
    assert.equal(cmpApp.effectiveCacheRatio, 100);
    assert.equal(cmpApp.sharedPrefixCount, 3);
    assert.equal(cmpApp.addedCount, 1);

    // 3. 中间动态注入变动导致缓存前缀失效
    const busted = structuredClone(base);
    busted.id = 4;
    busted.messages[1].content = '【当前状态】地点：旧港口\n时间：22:05';
    busted.messages.push({ index: 3, role: 'user', name: '', content: '继续往前走。', chars: 6 });
    const cmpBust = compareRequestInputs(base, busted);
    assert.equal(cmpBust.verdict.code, 'prefix_busted');
    assert.equal(cmpBust.firstDiff.index, 1);
    assert.equal(cmpBust.sharedPrefixCount, 1);
    assert.ok(cmpBust.effectiveCacheRatio > 0 && cmpBust.effectiveCacheRatio < 60);
    assert.ok(cmpBust.firstDiff.baseSnippet.includes('22:00'));
    assert.ok(cmpBust.firstDiff.currSnippet.includes('22:05'));

    // 4. tools 工具定义变动 -> 整段前缀缓存归零
    const toolsChanged = structuredClone(base);
    toolsChanged.id = 5;
    toolsChanged.tools.push({ type: 'function', function: { name: 'roll_dice' } });
    const cmpTools = compareRequestInputs(base, toolsChanged);
    assert.equal(cmpTools.verdict.code, 'tools_busted');
    assert.equal(cmpTools.effectiveCacheRatio, 0);
    assert.equal(cmpTools.messagePrefixRatio, 100);

    // 5. 模型切换
    const modelSwitched = structuredClone(base);
    modelSwitched.id = 6;
    modelSwitched.model = 'claude-opus-4';
    const cmpModel = compareRequestInputs(base, modelSwitched);
    assert.equal(cmpModel.verdict.code, 'model_changed');
    assert.equal(cmpModel.effectiveCacheRatio, 0);

    // 6. 自动挑选默认对比基准：跳过中间插入的记忆插件与异模型静默生成，精准选中同来源同模型上一条主对话
    const memRec = { id: 3.5, categoryId: 'memory', sourceLabel: '柏宝书', taskLabel: '柏宝书-记忆任务', model: 'deepseek-flash', messages: [{ index: 0, role: 'user', content: 'summarize', chars: 9 }] };
    const quietRec = { id: 3.8, categoryId: 'chat', sourceLabel: '主对话', taskLabel: '对话 / 静默生成', model: 'deepseek-flash', messages: [{ index: 0, role: 'user', content: 'quiet', chars: 5 }] };
    const picked = findDefaultCompareTarget([busted, quietRec, memRec, base], busted);
    assert.equal(picked.id, 1);
});

test('analytics v1.3.0: computeLineDiff、会话开销汇总与防剧透求助卡片', () => {
    const ld = computeLineDiff('A\nB\n旧时间 22:00\nC\nD', 'A\nB\n新时间 22:05\nC\nD');
    assert.equal(ld.removedLines, 1);
    assert.equal(ld.addedLines, 1);
    assert.ok(ld.hunks.some(h => h.type === 'del' && h.text === '旧时间 22:00'));
    assert.ok(ld.hunks.some(h => h.type === 'add' && h.text === '新时间 22:05'));

    assert.equal(hasVisibleMainOutput({ rawText: '<think>还在思考' }), false);
    assert.equal(hasVisibleMainOutput({ rawText: '<think>想完了</think>\n正文开始' }), true);
    assert.equal(hasVisibleMainOutput({ rawText: '', toolCalls: [{ id: 'tc1' }] }), true);

    const recA = {
        id: 10,
        status: 'success',
        httpStatus: 200,
        categoryId: 'chat',
        categoryLabel: '主对话',
        sourceLabel: '主对话',
        taskLabel: '主对话',
        model: 'gemini-4-argon',
        stream: true,
        transport: 'tavern-backend',
        durationMs: 12000,
        firstByteMs: 500,
        ttftMs: 1200,
        firstContentMs: 6200,
        sseChunkCount: 45,
        totalInputChars: 50000,
        rawReply: '这是一段私密剧情正文，绝不能出现在防剧透求助卡片里！'.repeat(10),
        reasoning: '思考内容',
        toolCalls: [],
        messages: [{ index: 0, role: 'user', content: '私密角色设定卡片内容', chars: 50000 }],
        usage: { promptTokens: 20000, completionTokens: 600, cachedTokens: 16000, cacheCreationTokens: 1000 },
        finishReason: 'stop',
    };
    const recB = {
        id: 11,
        status: 'error',
        httpStatus: 502,
        categoryId: 'memory',
        categoryLabel: '记忆/数据库',
        sourceLabel: '柏宝书',
        taskLabel: '柏宝书-记忆任务',
        model: 'deepseek-flash',
        stream: false,
        durationMs: 3000,
        totalInputChars: 12000,
        rawReply: '',
        reasoning: '',
        toolCalls: [],
        messages: [{ index: 0, role: 'user', content: 'mem', chars: 12000 }],
        errorMessage: 'HTTP 502 Bad Gateway',
    };

    const tm = computeTimingMetrics(recA);
    assert.equal(tm.thinkingMs, 5000);
    assert.equal(tm.cacheHitPct, 80);
    assert.ok(tm.tokensPerSec > 50);
    assert.ok(formatTimingBadge(recA).includes('首字 1.20s'));

    const summary = summarizeSessionRecords([recB, recA]);
    assert.equal(summary.totalCalls, 2);
    assert.equal(summary.successCount, 1);
    assert.equal(summary.errorCount, 1);
    assert.equal(summary.totalInputChars, 62000);
    assert.equal(summary.avgCacheHitPct, 80);
    assert.equal(summary.bySource[0].sourceLabel, '主对话');

    const card = buildDiagnosticCardMarkdown(recA);
    assert.ok(card.includes('诊断卡片'));
    assert.ok(card.includes('首字 TTFT 1.20s'));
    assert.ok(card.includes('Cache Hit 16,000 (80%)'));
    assert.ok(card.includes('Cache Write 1,000'));
    assert.equal(card.includes('私密剧情正文'), false, '求助卡片绝不能泄露回复正文');
    assert.equal(card.includes('私密角色设定'), false, '求助卡片绝不能泄露输入设定');
});

test('interceptor & proxy v1.3.0: 双端实时捕获 TTFT / 首正文耗时并对外提供共享 analytics.js', async () => {
    const enc = new TextEncoder();
    const makeDelayedSse = () => new ReadableStream({
        async start(ctrl) {
            await new Promise(r => setTimeout(r, 35));
            ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '思考一下' } }] })}\n\n`));
            await new Promise(r => setTimeout(r, 40));
            ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '正文出来了！' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 750 } } })}\n\n`));
            ctrl.enqueue(enc.encode('data: [DONE]\n\n'));
            ctrl.close();
        },
    });

    // 1. Extension interceptor capture
    const host = {
        fetch: async () => new Response(makeDelayedSse(), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    };
    const store = createTrafficStore({ maxRecords: 10 });
    store.install(host);

    const resp = await host.fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-argon', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    await resp.text();
    await new Promise(r => setTimeout(r, 40));

    const extRec = store.getRecords()[0];
    assert.equal(extRec.status, 'success');
    assert.ok(extRec.firstByteMs >= 20, `expected firstByteMs >= 20, got ${extRec.firstByteMs}`);
    assert.ok(extRec.ttftMs >= 20, `expected ttftMs >= 20, got ${extRec.ttftMs}`);
    assert.ok(extRec.firstContentMs > extRec.ttftMs, `expected firstContentMs (${extRec.firstContentMs}) > ttftMs (${extRec.ttftMs})`);
    assert.equal(extRec.usage.cachedTokens, 750);

    // 2. Standalone proxy server capture + /inspector/core/analytics.js route
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stti-v130-'));
    const proxy = createProxyServer({
        host: '127.0.0.1',
        port: 0,
        defaultUpstream: 'https://mock-upstream.example/v1',
        persist: false,
        logsDir: tmpDir,
        upstreamFetch: async () => new Response(makeDelayedSse(), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    });
    const addr = await proxy.start();
    try {
        // Verify shared analytics.js is served properly
        const modResp = await fetch(`http://127.0.0.1:${addr.port}/inspector/core/analytics.js`);
        assert.equal(modResp.status, 200);
        const modText = await modResp.text();
        assert.ok(modText.includes('compareRequestInputs'));

        // Verify streaming request through proxy captures TTFT & firstContentMs
        const pResp = await fetch(`http://127.0.0.1:${addr.port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer sk-test-v130-secret' },
            body: JSON.stringify({ model: 'gemini-4-argon', stream: true, messages: [{ role: 'user', content: 'hello proxy' }] }),
        });
        await pResp.text();

        const stResp = await fetch(`http://127.0.0.1:${addr.port}/inspector/api/state`);
        const stData = await stResp.json();
        const pRec = stData.records[0];
        assert.equal(pRec.status, 'success');
        assert.ok(pRec.ttftMs >= 20);
        assert.ok(pRec.firstContentMs > pRec.ttftMs);
        assert.equal(pRec.usage.cachedTokens, 750);
    } finally {
        await proxy.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
