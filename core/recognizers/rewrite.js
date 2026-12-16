/**
 * 改写 / 润色 / 审校 / 清洗类插件识别器（Tier 1 现有已适配插件优先）
 */

export function detectBaiBaiInkwellPrompt(sample) {
    return (
        sample.includes('<rewrite_reasoning_protocol>') ||
        sample.includes('你是小说与角色扮演文本改写助手。你必须按用户标注返回段落级替换补丁') ||
        sample.includes('请根据标注生成当前楼层的段落替换补丁。')
    );
}

export function detectAutoRewritePrompt(sample, firstSystem) {
    return (
        firstSystem.includes('你是一位严苛但极具洞察力的小说主审编辑') ||
        firstSystem.includes('你是一位冷酷、毒舌、极度挑剔的资深文学盲审评委') ||
        firstSystem.includes('你是一位严苛的文字核查总编') ||
        sample.includes('[重写阶段最高优先级覆盖指令]') ||
        sample.includes('[双模型重写阶段指令]') ||
        sample.includes('对【待审初稿】逐项诊断并产出具体的审稿修改单') ||
        sample.includes('请担任毒舌去AI味审校编辑')
    );
}

export const rewriteRecognizers = [
    // 1. 柏宝砚 (ST-BaiBai-Inkwell) — Tier 1
    {
        id: 'baibai-inkwell',
        dirKey: 'baibai-inkwell',
        dirPattern: /st-baibai-inkwell|baibai-inkwell/i,
        priority: 41,
        match(env) {
            const { sample, origin, signals } = env;
            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'baibai-inkwell' && !signals.isBaiBaiInkwellPrompt) return null;

            const taskLabel = /回复[“"]ok[”"]两个字符即可/.test(sample)
                ? '柏宝砚-连通测试'
                : '柏宝砚-段落改写';

            return {
                sourceId: 'other-ext',
                sourceLabel: '柏宝砚',
                taskLabel,
                badgeClass: 'stti-badge-aux',
            };
        },
    },

    // 2. 墨韵校样 / 正文重写·审校工作台 (SillyTavern-Auto-Rewrite-Studio) — Tier 1
    {
        id: 'auto-rewrite-studio',
        dirKey: 'auto-rewrite-studio',
        dirPattern: /auto-rewrite-studio/i,
        priority: 42,
        match(env) {
            const { sample, firstSystem, origin, extHint, signals } = env;
            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'auto-rewrite-studio' && !signals.isAutoRewritePrompt) return null;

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
        },
    },

    // 3. 卢克之光 (副 API 前置清洗 / 去清水化 / 战术破甲 / 词表扫描 / 连通测试) — Tier 1
    {
        id: 'luker-light',
        priority: 49,
        match(env) {
            const { kind, init, stack, sample, origin, sourceHint } = env;
            const isLukerSubApiInit = Boolean(init && typeof init === 'object' && init.__ar6SubApi);
            const isLukerSubApiStack = Array.isArray(stack) && stack.some(l =>
                /\b(subApiRawFetch|subApiCallOnce|subApiSendViaStProxy|subApiSendRequestSingle|subApiRunPool)\b/.test(String(l)),
            );
            const isLukerSubApiPrompt =
                sample.includes('[AR6_SUB_INTERNAL]') ||
                sample.includes('[AR6_WH_SCANNER_V1]');
            const isLukerIframeHint = /卢克之光|luker/i.test(sourceHint);

            if (
                !isLukerSubApiInit &&
                !isLukerSubApiStack &&
                !isLukerSubApiPrompt &&
                !(isLukerIframeHint && !origin.isMainChatHostFlow)
            ) {
                return null;
            }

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
        },
    },
];
