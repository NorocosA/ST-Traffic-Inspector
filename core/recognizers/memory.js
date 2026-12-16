/**
 * 记忆 / 数据库 / 百科类插件识别器（Tier 1 现有已适配插件优先于后续新增插件）
 */

export const ACU_INTERNAL_FETCH_SYMBOL = Symbol.for('acu.internal-generation-fetch');

export const memoryRecognizers = [
    // 1. 龙血玄黄·数据库 (AlbusKen/shujuku) — Tier 1 最高优先
    {
        id: 'shujuku',
        priority: 10,
        match(env) {
            const { kind, payload, init, sample, origin, toolNames, signals } = env;
            const isAcuSymbol = Boolean(init && typeof init === 'object' && init[ACU_INTERNAL_FETCH_SYMBOL]);
            const hasTurnTools = toolNames.some(name => /^turn_\d+/i.test(name));

            // 部分第三方插件（如墨韵校样、故事神谕）也会借用 Symbol.for('acu.internal-generation-fetch')
            // 以避开 shujuku 零层拦截，因此仅在非其他已知插件时才归为龙血数据库。
            const isTrustedAcuSymbol =
                isAcuSymbol &&
                !origin.knownTier2Key &&
                !origin.thirdPartyExt &&
                !origin.isBaiBaiOrigin &&
                !origin.isLwbOrigin &&
                !signals.isAutoRewritePrompt &&
                !signals.isBaiBaiImagePrompt &&
                !signals.isBaiBaiInkwellPrompt &&
                !signals.isStoryOraclePrompt;

            const isAcuCrossfireProxy =
                (kind === 'rerank' && typeof payload?.instruction === 'string' && /纪要条目|交火/.test(payload.instruction)) ||
                /交火模式纪要索引召回/.test(sample);

            if (!isTrustedAcuSymbol && !hasTurnTools && !origin.isAcuOrigin && !isAcuCrossfireProxy) {
                return null;
            }

            let taskLabel = '数据库请求';
            if (kind === 'embedding') taskLabel = '数据库-向量嵌入';
            else if (kind === 'rerank') taskLabel = '数据库-重排';
            else if (/交火模式纪要索引召回|交火关键词/.test(sample)) taskLabel = '数据库-交火关键词';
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
        },
    },

    // 2. 柏宝书 (ST-BaiBai-Book) — Tier 1
    {
        id: 'baibai-book',
        priority: 20,
        match(env) {
            const { kind, sample, firstSystem, lastSystem, hasBaiBaiMainInjection, origin, signals } = env;
            const isBaiBaiSiblingCandidate =
                origin.knownTier2Key === 'baibai-image' ||
                signals.isBaiBaiImagePrompt ||
                origin.knownTier2Key === 'baibai-inkwell' ||
                signals.isBaiBaiInkwellPrompt;

            const isBaiBaiTaskPrompt =
                !isBaiBaiSiblingCandidate && (
                    firstSystem.includes('<nvwa_standalone_core>') ||
                    (!hasBaiBaiMainInjection && (
                        sample.includes('你是严谨的剧情记忆整理员') ||
                        (lastSystem.includes('【输出前核查】') && lastSystem.includes('【检查记录与最终结果输出协议】')) ||
                        (sample.includes('INTENT:') && sample.includes('Q1:') && /检索|query|重写/i.test(sample))
                    ))
                );

            if (!origin.isBaiBaiOrigin && !isBaiBaiTaskPrompt) {
                return null;
            }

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
        },
    },

    // 3. 记忆增强表格 (st-memory-enhancement) — Tier 1
    {
        id: 'memory-enhancement',
        dirKey: 'memory-enhancement',
        dirPattern: /st-memory-enhancement|memory-enhancement/i,
        priority: 43,
        match(env) {
            const { sample, firstSystem, origin, extHint } = env;
            const isMemoryTablePrompt =
                firstSystem.includes('现在你是一个专业的表格整理助手') ||
                (sample.includes('<整理规则>') && sample.includes('<当前表格>') && sample.includes('<新的表格>'));

            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'memory-enhancement' && !isMemoryTablePrompt) return null;

            let taskLabel = '记忆表格-填表更新';
            if (isMemoryTablePrompt || /重整理|重新生成完整表格|rebuild/i.test(`${extHint}\n${sample}`)) {
                taskLabel = '记忆表格-重建/整理';
            } else if (/总结|摘要|summary/i.test(sample)) {
                taskLabel = '记忆表格-总结';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: '记忆表格',
                taskLabel,
                badgeClass: 'stti-badge-aux',
            };
        },
    },

    // 4. Horae - 时光记忆 (SillyTavern-Horae) — Tier 1
    {
        id: 'horae',
        dirKey: 'horae',
        dirPattern: /horae/i,
        priority: 44,
        match(env) {
            const { kind, sample, origin, extHint } = env;
            const isHoraePrompt =
                sample.includes('禁止输出 agenda/costume/location/atmosphere/characters') ||
                (sample.includes('<horaesummary>') && /总结|摘要|压缩|summary/i.test(sample));

            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'horae' && !isHoraePrompt) return null;

            let taskLabel = 'Horae-时光任务';
            if (kind === 'embedding') {
                taskLabel = 'Horae-向量嵌入';
            } else if (kind === 'rerank') {
                taskLabel = 'Horae-记忆重排';
            } else if (/queryRewrite|查询重写/i.test(`${extHint}\n${sample}`)) {
                taskLabel = 'Horae-Query重写';
            } else if (sample.includes('禁止输出 agenda/costume/location/atmosphere/characters') || /scanHistory/i.test(extHint)) {
                taskLabel = 'Horae-历史扫描';
            } else if (/compressSelectedTimelineEvents/i.test(extHint) || /事件压缩|时光压缩|合并以下事件/.test(sample)) {
                taskLabel = 'Horae-时光压缩';
            } else if (/analyzeMessageWithAI/i.test(extHint)) {
                taskLabel = 'Horae-消息分析';
            } else if (sample.includes('<horaesummary>') || /总结|摘要|summary/i.test(sample)) {
                taskLabel = 'Horae-记忆总结';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: 'Horae',
                taskLabel,
                badgeClass: 'stti-badge-aux',
            };
        },
    },

    // =========================================================================
    // Tier 2 新增高人气记忆 / 百科类社区插件（Priority 60–66，严格排在现有 15 插件之后）
    // =========================================================================

    // 5. 鱼忆 (fish-memory) — Tier 2
    {
        id: 'fish-memory',
        dirKey: 'fish-memory',
        dirPattern: /fish-memory|yuyi/i,
        priority: 60,
        match(env) {
            const { kind, sample, origin, extHint } = env;
            const isFishPrompt =
                sample.includes('你是“鱼忆”的 AIRP（AI 角色扮演）记忆助手') ||
                sample.includes('你是鱼忆辅助任务的预设适配检查员') ||
                sample.includes('你是在补写归档记录，不是在决定要不要接受它们');
            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'fish-memory' && !isFishPrompt) return null;

            let taskLabel = '鱼忆-记忆归档';
            if (kind === 'embedding') taskLabel = '鱼忆-向量嵌入';
            else if (kind === 'rerank') taskLabel = '鱼忆-记忆重排';
            else if (sample.includes('预设适配检查员') || /preset-application|preset-preferences/i.test(extHint)) {
                taskLabel = '鱼忆-预设适配检查';
            } else if (/prescan/i.test(extHint)) {
                taskLabel = '鱼忆-预扫描/初筛';
            } else if (/compact-plan/i.test(extHint) || /压缩|合并/.test(sample.slice(0, 500))) {
                taskLabel = '鱼忆-记忆压缩';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: '鱼忆',
                taskLabel,
                badgeClass: 'stti-badge-aux',
                categoryId: 'memory',
            };
        },
    },

    // 6. LoreCodex (st-tree-lore) — Tier 2
    {
        id: 'lorecodex',
        dirKey: 'lorecodex',
        dirPattern: /lorecodex|st-tree-lore/i,
        priority: 61,
        match(env) {
            const { kind, sample, firstSystem, origin, extHint } = env;
            const isLoreCodexPrompt =
                firstSystem.includes('你是世界书门控评估器。仅输出合法 JSON') ||
                firstSystem.includes('你是角色扮演世界书 Skill 化索引生成器') ||
                /文本目录索引员。请为下面这段完整场景生成检索索引/.test(sample) ||
                /文本资料库总编。请根据以下/.test(sample);
            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'lorecodex' && !isLoreCodexPrompt) return null;

            let taskLabel = 'LoreCodex-典籍检索';
            if (kind === 'embedding') taskLabel = 'LoreCodex-向量嵌入';
            else if (kind === 'rerank') taskLabel = 'LoreCodex-记忆重排';
            else if (firstSystem.includes('世界书门控评估器') || /retrieval_engine/i.test(extHint)) {
                taskLabel = 'LoreCodex-世界书门控';
            } else if (firstSystem.includes('Skill 化索引生成器') || /skill_builder/i.test(extHint)) {
                taskLabel = 'LoreCodex-Skill索引构建';
            } else if (/目录索引员|资料库总编/.test(sample) || /llm_upgrader/i.test(extHint)) {
                taskLabel = 'LoreCodex-目录索引';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: 'LoreCodex',
                taskLabel,
                badgeClass: 'stti-badge-aux',
                categoryId: 'memory',
            };
        },
    },

    // 7. 千千结 (ST-MyriadKnots) — Tier 2
    {
        id: 'myriad-knots',
        dirKey: 'myriad-knots',
        dirPattern: /st-myriadknots|myriadknots|qianqianjie/i,
        priority: 62,
        match(env) {
            const { kind, origin, extHint } = env;
            if (origin.isMainChatHostFlow || origin.knownTier2Key !== 'myriad-knots') return null;

            let taskLabel = '千千结-记忆整理';
            let categoryId = 'memory';
            if (kind === 'embedding') taskLabel = '千千结-向量嵌入';
            else if (kind === 'rerank') taskLabel = '千千结-记忆重排';
            else if (kind === 'image' || /avatar-generation/i.test(extHint)) {
                taskLabel = '千千结-角色头像生图';
                categoryId = 'media';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: '千千结',
                taskLabel,
                badgeClass: 'stti-badge-aux',
                categoryId,
            };
        },
    },

    // 8. 哈罗记忆库 (st-epistemic-graph-rag) — Tier 2
    {
        id: 'haro-graph-rag',
        dirKey: 'haro-graph-rag',
        dirPattern: /epistemic-graph-rag|haro/i,
        priority: 63,
        match(env) {
            const { kind, sample, firstSystem, origin, extHint } = env;
            const isHaroPrompt =
                (firstSystem.includes('你是一个严格忠实于原文事实的记忆整理助手。') && /<ta_graph_delta>|<ta_consolidate_task>/.test(sample)) ||
                sample.includes('<ta_consolidate_task>');
            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'haro-graph-rag' && !isHaroPrompt) return null;

            let taskLabel = '哈罗记忆库-图谱记忆';
            if (kind === 'embedding') taskLabel = '哈罗记忆库-向量嵌入';
            else if (kind === 'rerank') taskLabel = '哈罗记忆库-记忆重排';
            else if (/backfill/i.test(extHint)) taskLabel = '哈罗记忆库-历史回溯';
            else if (/episode_consolidator/i.test(extHint) || sample.includes('<ta_consolidate_task>')) {
                taskLabel = '哈罗记忆库-片段合并';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: '哈罗记忆库',
                taskLabel,
                badgeClass: 'stti-badge-aux',
                categoryId: 'memory',
            };
        },
    },

    // 9. 世界引擎·知情边界 (world-engine) — Tier 2
    {
        id: 'world-engine',
        dirKey: 'world-engine',
        dirPattern: /world-engine/i,
        priority: 64,
        match(env) {
            const { sample, firstSystem, origin, extHint } = env;
            const isWorldEnginePrompt =
                firstSystem.includes('你是剧情记忆与知情边界归档助手。请阅读以下历史剧情，并严格输出一个 <ep_delta> JSON 块') ||
                sample.includes('你是剧情记忆与知情边界归档助手。');
            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'world-engine' && !isWorldEnginePrompt) return null;

            let taskLabel = '世界引擎-知情边界';
            let categoryId = 'memory';
            if (/backfill/i.test(extHint) || isWorldEnginePrompt) {
                taskLabel = '世界引擎-历史回溯';
            } else if (/arcs|llmFill/i.test(extHint)) {
                taskLabel = '世界引擎-暗线推演';
                categoryId = 'plot';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: '世界引擎',
                taskLabel,
                badgeClass: 'stti-badge-aux',
                categoryId,
            };
        },
    },

    // 10. ST-WikiCore (st-wikicore) — Tier 2
    {
        id: 'st-wikicore',
        dirKey: 'st-wikicore',
        dirPattern: /st-wikicore|wikicore/i,
        priority: 65,
        match(env) {
            const { kind, sample, firstSystem, origin, extHint } = env;
            const isWikiCorePrompt =
                sample.includes('你是 WikiCore 的 Wiki 维护助手') ||
                firstSystem.includes('你是长篇虚构剧本手稿的非生成式结构化档案编目引擎。') ||
                firstSystem.includes('你是长篇角色扮演记忆库的极速检索路由器。');
            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'st-wikicore' && !isWikiCorePrompt) return null;

            let taskLabel = 'WikiCore-档案编目';
            if (kind === 'embedding') taskLabel = 'WikiCore-向量嵌入';
            else if (firstSystem.includes('极速检索路由器') || /decision-router/i.test(extHint)) {
                taskLabel = 'WikiCore-检索路由';
            } else if (sample.includes('Wiki 维护助手') || /wiki-agent/i.test(extHint)) {
                taskLabel = 'WikiCore-Wiki维护';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: 'ST-WikiCore',
                taskLabel,
                badgeClass: 'stti-badge-aux',
                categoryId: 'memory',
            };
        },
    },

    // 11. ChronoWeave (chronoweave) — Tier 2
    {
        id: 'chronoweave',
        dirKey: 'chronoweave',
        dirPattern: /chronoweave/i,
        priority: 66,
        match(env) {
            const { kind, sample, firstSystem, origin, extHint } = env;
            const isChronoPrompt =
                firstSystem.includes('你是章节弧记忆压缩器，将输入图谱作为只读事实档案处理') ||
                firstSystem.includes('你是图谱记忆检索规划器，将正文与名录作为只读分析材料处理') ||
                firstSystem.includes('你是远期记忆召回裁判，将正文与记忆清单作为只读分析材料处理');
            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'chronoweave' && !isChronoPrompt) return null;

            let taskLabel = 'ChronoWeave-网状记忆';
            if (kind === 'embedding') taskLabel = 'ChronoWeave-向量嵌入';
            else if (kind === 'rerank') taskLabel = 'ChronoWeave-记忆重排';
            else if (firstSystem.includes('章节弧记忆压缩器') || /chapterCompactor/i.test(extHint)) {
                taskLabel = 'ChronoWeave-章节压缩';
            } else if (firstSystem.includes('图谱记忆检索规划器') || /queryPlanner/i.test(extHint)) {
                taskLabel = 'ChronoWeave-检索规划';
            } else if (firstSystem.includes('远期记忆召回裁判') || /recallDecider/i.test(extHint)) {
                taskLabel = 'ChronoWeave-召回裁判';
            } else if (/continuityAuditor/i.test(extHint)) {
                taskLabel = 'ChronoWeave-连续性审计';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: 'ChronoWeave',
                taskLabel,
                badgeClass: 'stti-badge-aux',
                categoryId: 'memory',
            };
        },
    },
];
