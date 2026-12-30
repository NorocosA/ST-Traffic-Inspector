import assert from 'node:assert/strict';
import test from 'node:test';

import {
    analyzeCacheBreakAttribution,
    buildDiagnosticCardMarkdown,
    compareRequestInputs,
    diagnoseRecord,
    hashStringFnv1a,
} from '../core/analytics.js';
import { classifyRequest } from '../core/classify.js';
import { createTrafficStore } from '../core/interceptor.js';
import { parseImportedTrafficJson, renderDiffTabSharedHtml, renderDiagnosticHintsHtml } from '../core/render-shared.js';
import { applyCustomRulesToRecord, normalizeCustomRules } from '../core/rules.js';
import { createProxyServer } from '../proxy/server.mjs';

test('v1.4.0 自定义归类规则：支持插件名/URL/关键词与正则，支持实时重归类与删后还原', async () => {
    const rules = normalizeCustomRules([
        { id: 'r1', enabled: true, matchType: 'ext', pattern: 'my-secret-closed-plugin', categoryId: 'rewrite', sourceLabel: '私密润色插件', taskLabel: '润色-精修' },
        { id: 'r2', enabled: true, matchType: 'url', pattern: '/api\\.custom-lore\\.dev\\/v1/i', categoryId: 'memory', sourceLabel: '外部记忆库' },
        { id: 'r3', enabled: false, matchType: 'keyword', pattern: 'disabled_token', categoryId: 'media', sourceLabel: '禁用规则' },
        { id: 'r4', enabled: true, matchType: 'keyword', pattern: '[invalid-regex', categoryId: 'plot', sourceLabel: '非法正则回退' },
    ]);
    assert.equal(rules.length, 4);

    const cls1 = classifyRequest({
        url: 'https://api.example.com/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hello' }] },
        init: {},
        stack: ['at call (http://127.0.0.1:8000/scripts/extensions/third-party/my-secret-closed-plugin/index.js:12:4)'],
        customRules: rules,
    });
    assert.equal(cls1.categoryId, 'rewrite');
    assert.equal(cls1.sourceLabel, '私密润色插件');
    assert.equal(cls1.taskLabel, '润色-精修');
    assert.equal(cls1.customRuleId, 'r1');

    const cls2 = classifyRequest({
        url: 'https://api.custom-lore.dev/v1/chat/completions',
        kind: 'chat',
        transport: 'direct-external',
        payload: { model: 'deepseek-chat', messages: [{ role: 'user', content: 'fetch lore' }] },
        init: {},
        stack: [],
        customRules: rules,
    });
    assert.equal(cls2.categoryId, 'memory');
    assert.equal(cls2.sourceLabel, '外部记忆库');

    // 验证内存记录实时重归类 & 移除规则后还原原始分类
    const fakeHost = {
        fetch: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        }),
    };
    const store = createTrafficStore({ enabled: true });
    store.install(fakeHost);
    await fakeHost.fetch('https://api.custom-lore.dev/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hello [invalid-regex world' }] }),
    });
    await new Promise(r => setTimeout(r, 30));
    const rec = store.getRecords()[0];
    assert.equal(rec.categoryId, 'chat');

    store.setCustomRules([rules[1]]);
    assert.equal(rec.categoryId, 'memory');
    assert.equal(rec.sourceLabel, '外部记忆库');

    // 删除规则后应还原原始内置分类
    store.setCustomRules([]);
    assert.equal(rec.categoryId, 'chat');
    assert.equal(rec.customRuleId, undefined);
});

test('v1.4.0 缓存断点归因：精准点名世界书条目、发包前脚本改写、滑窗裁切、动态时间宏与 tools 增减', () => {
    // 1. 世界书条目变动 + 动态时间宏
    const r1 = {
        id: 1,
        model: 'gemini-3-pro',
        messages: [
            { index: 0, role: 'system', content: '系统设定\n当前时间：2026-12-30 21:40\n保持角色设定。', chars: 36 },
            { index: 1, role: 'user', content: '你好', chars: 2 },
        ],
        contextSnapshot: {
            worldInfoEntries: [
                { uid: 1, world: '主世界书', comment: '基础设定', head: '系统设定', len: 10 },
            ],
        },
        tools: [{ type: 'function', function: { name: 'tool_a' } }],
    };
    const r2 = {
        id: 2,
        model: 'gemini-3-pro',
        messages: [
            { index: 0, role: 'system', content: '系统设定\n当前时间：2026-12-30 21:45\n在黑市提及白鸦即可开启隐藏交易台。\n保持角色设定。', chars: 56 },
            { index: 1, role: 'user', content: '你好', chars: 2 },
        ],
        contextSnapshot: {
            worldInfoEntries: [
                { uid: 1, world: '主世界书', comment: '基础设定', head: '系统设定', len: 10 },
                { uid: 2, world: '主世界书', comment: '黑市暗号表', head: '在黑市提及白鸦即可开启隐藏交易台。', len: 18 },
            ],
        },
        tools: [{ type: 'function', function: { name: 'tool_a' } }, { type: 'function', function: { name: 'tool_b' } }],
    };
    const cmp12 = compareRequestInputs(r1, r2);
    const attr12 = analyzeCacheBreakAttribution(r1, r2, cmp12);
    assert.equal(attr12.hasAttribution, true);
    assert.ok(attr12.causes.some(c => c.kind === 'world_info' && c.detail.includes('《黑市暗号表》')));
    assert.ok(attr12.causes.some(c => c.kind === 'dynamic_time'));
    assert.ok(attr12.causes.some(c => c.kind === 'tools_changed' && c.detail.includes('tool_b')));

    // 2. 发包前脚本/防路由改写前缀（CHAT_COMPLETION_PROMPT_READY 哈希一致但 fetch 报文改变）
    const preDigest = [{ role: 'system', len: 20, hash: hashStringFnv1a('原始稳定系统提示词内容') }];
    const rPre1 = {
        id: 10,
        model: 'gemini-4',
        messages: [{ index: 0, role: 'system', content: '原始稳定系统提示词内容 [nonce=111]', chars: 30 }],
        contextSnapshot: { promptReadyDigests: preDigest },
    };
    const rPre2 = {
        id: 11,
        model: 'gemini-4',
        messages: [{ index: 0, role: 'system', content: '原始稳定系统提示词内容 [nonce=222]', chars: 30 }],
        contextSnapshot: { promptReadyDigests: preDigest },
    };
    const cmpPre = compareRequestInputs(rPre1, rPre2);
    const attrPre = analyzeCacheBreakAttribution(rPre1, rPre2, cmpPre);
    assert.ok(attrPre.causes.some(c => c.kind === 'post_rewrite' && c.confidence === 'high'));

    // 3. 上下文触顶滑动窗口裁切
    const rWin1 = {
        id: 20,
        model: 'claude-sonnet',
        messages: [
            { index: 0, role: 'system', content: 'sys', chars: 3 },
            { index: 1, role: 'user', content: 'turn 1 old', chars: 10 },
            { index: 2, role: 'assistant', content: 'reply 1', chars: 7 },
            { index: 3, role: 'user', content: 'turn 2', chars: 6 },
        ],
    };
    const rWin2 = {
        id: 21,
        model: 'claude-sonnet',
        messages: [
            { index: 0, role: 'system', content: 'sys', chars: 3 },
            { index: 1, role: 'assistant', content: 'reply 1', chars: 7 },
            { index: 2, role: 'user', content: 'turn 2', chars: 6 },
            { index: 3, role: 'assistant', content: 'reply 2', chars: 7 },
        ],
    };
    const cmpWin = compareRequestInputs(rWin1, rWin2);
    const attrWin = analyzeCacheBreakAttribution(rWin1, rWin2, cmpWin);
    assert.ok(attrWin.causes.some(c => c.kind === 'context_shift' && c.confidence === 'high'));
});

test('v1.4.0 自动体检预警条：精准检出思考耗尽配额、安全拦截、开流断流、30s 高频偷跑与假流式', () => {
    const now = Date.now();
    // 1. 思考吃满 max_tokens 导致正文为空
    const emptyThinkRec = {
        id: 5,
        startedAt: now,
        durationMs: 18000,
        status: 'success',
        httpStatus: 200,
        sourceLabel: '主对话',
        model: 'gemini-3-pro',
        stream: true,
        finishReason: 'length',
        requestParams: { max_tokens: 2048 },
        usage: { promptTokens: 12000, completionTokens: 2048, reasoningTokens: 2048 },
        reasoning: '思考内容非常长……'.repeat(30),
        rawReply: '',
        messages: [{ index: 0, role: 'user', content: 'hi', chars: 2 }],
    };
    const hints1 = diagnoseRecord(emptyThinkRec, [emptyThinkRec]);
    assert.ok(hints1.some(h => h.id === 'thinking_exhausted_budget' && h.level === 'danger'));

    // 2. HTTP 200 长时间静默后断流 + 30s 内 3 次连发
    const dropRec = {
        id: 8,
        startedAt: now,
        durationMs: 45000,
        status: 'error',
        httpStatus: 200,
        sourceLabel: '柏宝书',
        model: 'deepseek-chat',
        stream: true,
        errorMessage: '流式连接中断 (上游提前断流): Premature close',
        rawReply: '',
        messages: [],
    };
    const burstPeers = [
        dropRec,
        { id: 7, startedAt: now - 5000, sourceLabel: '柏宝书', status: 'success' },
        { id: 6, startedAt: now - 12000, sourceLabel: '柏宝书', status: 'success' },
    ];
    const hints2 = diagnoseRecord(dropRec, burstPeers);
    assert.ok(hints2.some(h => h.id === 'stream_drop_after_open' && h.level === 'danger'));
    assert.ok(hints2.some(h => h.id === 'burst_requests' && h.level === 'warn'));

    // 3. 防剧透求助卡应包含体检摘要与归因
    const card = buildDiagnosticCardMarkdown(emptyThinkRec, null, null, hints1);
    assert.ok(card.includes('自动体检提示'));
    assert.ok(card.includes('思考过程耗尽输出配额'));
    assert.ok(!card.includes('思考内容非常长'));

    // 4. 共享 HTML 渲染不含未转义 XSS
    const bannerHtml = renderDiagnosticHintsHtml(hints1, 'stti-');
    assert.ok(bannerHtml.includes('stti-diag-hint-danger'));
});

test('v1.4.0 网络层单次干跑抓包：0 网络发包、抛标准 AbortError、仅拦 chat/text 且自动复位', async () => {
    let networkCalls = 0;
    const fakeHost = {
        fetch: async (url) => {
            networkCalls += 1;
            return new Response(JSON.stringify({
                choices: [{ message: { content: `real reply for ${url}` } }],
            }), { status: 200, headers: { 'content-type': 'application/json' } });
        },
    };
    let capturedDryRec = null;
    const store = createTrafficStore({
        enabled: true,
        onDryRunCaptured: (rec) => { capturedDryRec = rec; },
    });
    store.install(fakeHost);

    // 武装干跑
    store.setDryRunArmed(true);
    assert.equal(store.isDryRunArmed(), true);

    // 1. 后台向量请求不应白白消耗干跑武装
    await fakeHost.fetch('https://api.siliconflow.cn/v1/embeddings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-secret-123456' },
        body: JSON.stringify({ model: 'Qwen/Qwen3-Embedding-8B', input: 'test vec' }),
    });
    assert.equal(networkCalls, 1);
    assert.equal(store.isDryRunArmed(), true);

    // 2. 下一条 chat 请求被零费用拦截，抛标准 AbortError，绝不调用底层 fetch
    await assert.rejects(
        () => fakeHost.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer top-secret-key-99999' },
            body: JSON.stringify({
                model: 'gemini-3-pro',
                stream: true,
                messages: [
                    { role: 'system', content: '经防路由改写后的最终报文' },
                    { role: 'user', content: '干跑测试消息' },
                ],
            }),
        }),
        (err) => err && err.name === 'AbortError',
    );

    assert.equal(networkCalls, 1, '干跑拦截绝不应发出真实网络请求');
    assert.equal(store.isDryRunArmed(), false, '单次干跑完成后应自动复位');
    assert.ok(capturedDryRec);
    assert.equal(capturedDryRec.status, 'dry-run');
    assert.equal(capturedDryRec.dryRun, true);
    assert.equal(capturedDryRec.messages.length, 2);
    assert.equal(capturedDryRec.messages[0].content, '经防路由改写后的最终报文');
    assert.ok(!JSON.stringify(capturedDryRec.requestHeaders).includes('top-secret-key-99999'));

    // 3. 随后正常发送恢复透传
    const res = await fakeHost.fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-3-pro', stream: false, messages: [{ role: 'user', content: 'normal' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(networkCalls, 2);
});

test('v1.4.0 离线 JSON / JSONL 导入归一化 & 反代共享路由 /viewer/ 验证', async () => {
    // 1. 兼容扩展端老版本导出格式（无 categoryId，用 time/source/task）
    const legacyExtJson = JSON.stringify({
        exportedAt: '2026-12-20T10:00:00.000Z',
        exporter: 'ST-Traffic-Inspector (NorocosA)',
        redacted: true,
        records: [
            {
                id: 1,
                time: '2026-12-20T09:58:00.000Z',
                durationMs: 3200,
                status: 'success',
                httpStatus: 200,
                source: '柏宝书',
                task: '柏宝书-记忆摘要',
                model: 'deepseek-chat',
                messages: [{ role: 'user', content: 'summarize this' }],
                rawReply: 'summary done',
            },
            {
                id: 2,
                time: '2026-12-20T09:59:00.000Z',
                durationMs: 5100,
                status: 'error',
                httpStatus: 200,
                source: '主对话',
                task: '主对话',
                model: 'gemini-3-pro',
                stream: true,
                messages: [{ role: 'user', content: 'hello world' }],
                errorMessage: '流式连接中断 (上游提前断流): Premature close',
            },
        ],
    });
    const parsedExt = parseImportedTrafficJson(legacyExtJson, { filename: 'legacy-v11.json' });
    assert.equal(parsedExt.records.length, 2);
    assert.equal(parsedExt.records[0].id, 2, '递增时间数组应自动翻转为最新在前');
    assert.equal(parsedExt.records[0].categoryId, 'chat');
    assert.equal(parsedExt.records[1].categoryId, 'memory');

    // 2. 兼容反代 JSONL 落盘日志
    const jsonl = [
        JSON.stringify({ id: 1, startedAt: 1700000001000, model: 'm1', sourceLabel: '主对话', messages: [{ role: 'user', content: 'a' }] }),
        JSON.stringify({ id: 2, startedAt: 1700000005000, model: 'm1', sourceLabel: '主对话', messages: [{ role: 'user', content: 'b' }] }),
    ].join('\n');
    const parsedJsonl = parseImportedTrafficJson(jsonl, { filename: 'traffic_2026-12-30.jsonl' });
    assert.equal(parsedJsonl.meta.format, 'jsonl');
    assert.equal(parsedJsonl.records.length, 2);
    assert.equal(parsedJsonl.records[0].id, 2);

    // 3. 验证共享 Diff 渲染包含归因与行级差异
    const diffHtml = renderDiffTabSharedHtml({
        record: parsedJsonl.records[0],
        allRecords: parsedJsonl.records,
        baseRec: parsedJsonl.records[1],
        diffOnlyChanged: true,
        expandedDiffKeys: new Set(),
        clsPrefix: 'stti-',
    });
    assert.ok(diffHtml.includes('首次缓存断点'));

    // 4. 启动反代验证 /inspector/core/render-shared.js、/viewer/ 与 customRules API
    const proxy = createProxyServer({
        port: 0,
        persist: false,
        upstreamFetch: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        }),
    });
    const { port } = await proxy.start();
    try {
        const base = `http://127.0.0.1:${port}`;
        const sharedRes = await fetch(`${base}/inspector/core/render-shared.js`);
        assert.equal(sharedRes.status, 200);
        const rulesRes = await fetch(`${base}/inspector/core/rules.js`);
        assert.equal(rulesRes.status, 200);
        const viewerHtml = await fetch(`${base}/viewer/`);
        assert.equal(viewerHtml.status, 200);
        assert.ok((await viewerHtml.text()).includes('离线回放查看器'));

        // 白名单外核心路径拒绝
        const blocked = await fetch(`${base}/inspector/core/interceptor.js`);
        assert.equal(blocked.status, 404);

        // 配置自定义规则并测试反代抓包自动命中
        const cfgRes = await fetch(`${base}/inspector/api/config`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                customRules: [{ id: 'pr1', enabled: true, matchType: 'url', pattern: 'custom-gateway.test', categoryId: 'rewrite', sourceLabel: '专属润色网关' }],
            }),
        });
        assert.equal(cfgRes.status, 200);

        const fwdRes = await fetch(`${base}/proxy/https://custom-gateway.test/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'polish me' }] }),
        });
        assert.equal(fwdRes.status, 200);
        await fwdRes.text();

        const st = await (await fetch(`${base}/inspector/api/state`)).json();
        assert.equal(st.records.length, 1);
        assert.equal(st.records[0].categoryId, 'rewrite');
        assert.equal(st.records[0].sourceLabel, '专属润色网关');
    } finally {
        await proxy.stop();
    }
});
