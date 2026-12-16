/**
 * 剧情 / 导演 / 小手机 / 变量 / 多功能助手类插件识别器（Tier 1 现有已适配插件优先）
 */

export function detectStoryOraclePrompt(sample) {
    return (
        sample.includes('<FixedReply>') ||
        sample.includes('<fix_think>') ||
        sample.includes('<FixedSpan>') ||
        sample.includes('<StorySequence>') ||
        (sample.includes('<StoryPlan>') && /引导方案|当前故事|铺垫/.test(sample)) ||
        (sample.includes('<CharBrief>') && sample.includes('<CharDraft>'))
    );
}

export const plotRecognizers = [
    // 1. 小白X (LittleWhiteBox) — Tier 1
    {
        id: 'xiaobaix',
        priority: 30,
        match(env) {
            const { kind, sample, firstSystem, origin } = env;
            const isLwbAnchorPrompt =
                firstSystem.includes('你为一段角色扮演对话逐轮写场景卡片') ||
                (firstSystem.includes('{"anchors":[') && firstSystem.includes('<round>'));

            if (!(origin.isLwbOrigin && !origin.isMainChatHostFlow) && !isLwbAnchorPrompt) {
                return null;
            }

            const hint = origin.lwbStackHint || '';
            let taskLabel = '小白X-后台任务';
            if (kind === 'embedding') {
                taskLabel = '小白X-向量嵌入';
            } else if (kind === 'rerank') {
                taskLabel = '小白X-记忆重排';
            } else if (firstSystem.includes('你是一个测试助手。请只输出 OK')) {
                taskLabel = '小白X-锚点连通测试';
            } else if (isLwbAnchorPrompt || /atom-extraction|anchor/i.test(hint)) {
                taskLabel = '小白X-锚点提取';
            } else if (/novel-draw|\/draw\//i.test(hint)) {
                taskLabel = '小白X-生图/多模态';
            } else if (/tts-|\/tts\//i.test(hint)) {
                taskLabel = '小白X-语音合成';
            } else if (/story-outline|ena-planner/i.test(hint)) {
                taskLabel = '小白X-剧情大纲/规划';
            } else if (/story-summary/i.test(hint) || /剧情总结|记忆总结|事件总结|Story Analyst|Summary Specialist|arcUpdates|factUpdates|mindful_prelude/i.test(sample)) {
                taskLabel = '小白X-剧情总结';
            } else if (/assistant-|agent-core|xiaobai-os/i.test(hint)) {
                taskLabel = '小白X-助手/Agent';
            } else if (/scheduled-tasks/i.test(hint)) {
                taskLabel = '小白X-循环任务';
            }

            return {
                sourceId: 'xiaobaix',
                sourceLabel: '小白X',
                taskLabel,
                badgeClass: 'stti-badge-lwb',
            };
        },
    },

    // 2. 构画 (ST-SevenDaysCal) — Tier 1
    {
        id: 'sevendayscal',
        dirKey: 'sevendayscal',
        dirPattern: /sevendayscal|gouhua/i,
        priority: 45,
        match(env) {
            const { sample, firstSystem, origin, extHint } = env;
            const isSevenDaysCalPrompt =
                firstSystem.includes('你是一个客观的第三方叙事记录员') && sample.includes('时间锚点:');

            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'sevendayscal' && !isSevenDaysCalPrompt) return null;

            let taskLabel = '构画-剧情助手';
            if (isSevenDaysCalPrompt || /第三方叙事记录员|时间锚点:/.test(sample)) {
                taskLabel = '构画-记忆摘要';
            } else if (/大纲|outline/i.test(`${extHint}\n${sample}`)) {
                taskLabel = '构画-大纲推演';
            } else if (/小剧场|theater/i.test(`${extHint}\n${sample}`)) {
                taskLabel = '构画-小剧场';
            } else if (/日程|黄历|事件线|almanac|calendar|dashed/i.test(`${extHint}\n${sample}`)) {
                taskLabel = '构画-日程/事件线';
            } else if (/账本|ledger/i.test(`${extHint}\n${sample}`)) {
                taskLabel = '构画-状态记录';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: '构画',
                taskLabel,
                badgeClass: 'stti-badge-aux',
            };
        },
    },

    // 3. Amily2号助手 (ST-Amily2-Chat-Optimisation) — Tier 1
    {
        id: 'amily2',
        dirKey: 'amily2',
        dirPattern: /amily2/i,
        priority: 46,
        match(env) {
            const { kind, origin, extHint } = env;
            if (origin.knownTier2Key !== 'amily2' || origin.isMainChatHostFlow) return null;

            let taskLabel = 'Amily2-辅助任务';
            if (kind === 'embedding') {
                taskLabel = 'Amily2-向量嵌入';
            } else if (kind === 'rerank') {
                taskLabel = 'Amily2-记忆重排';
            } else if (/JqyhApi|PlotOpt/i.test(extHint)) {
                taskLabel = 'Amily2-剧情优化';
            } else if (/NccsApi|TableModule|table-/i.test(extHint)) {
                taskLabel = 'Amily2-表格管理';
            } else if (/Ngms_api|NeiGe|summarizer|progressive-memory|historiograph/i.test(extHint)) {
                taskLabel = 'Amily2-记忆总结';
            } else if (/SybdApi|SuperMemory|Hanlinyuan|rag-/i.test(extHint)) {
                taskLabel = 'Amily2-超级记忆/检索';
            } else if (/cwb_|CharacterWorldBook/i.test(extHint)) {
                taskLabel = 'Amily2-角色世界书';
            } else if (/auto-char-card/i.test(extHint)) {
                taskLabel = 'Amily2-角色卡生成';
            } else if (/ConcurrentApi/i.test(extHint)) {
                taskLabel = 'Amily2-并发任务';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: 'Amily2',
                taskLabel,
                badgeClass: 'stti-badge-aux',
            };
        },
    },

    // 4. 故事神谕 (Story Oracle) — Tier 1
    {
        id: 'story-oracle',
        dirKey: 'story-oracle',
        dirPattern: /story-oracle/i,
        priority: 47,
        match(env) {
            const { sample, origin, extHint, signals } = env;
            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'story-oracle' && !signals.isStoryOraclePrompt) return null;

            let taskLabel = '故事神谕-剧情问答';
            if (sample.includes('<FixedReply>') || sample.includes('<fix_think>') || sample.includes('<FixedSpan>') || /runFix|fixReply|applyFix|校正模式/i.test(`${extHint}\n${sample.slice(0, 600)}`)) {
                taskLabel = '故事神谕-校正';
            } else if (/soThr|theater|小剧场/i.test(`${extHint}\n${sample.slice(0, 600)}`)) {
                taskLabel = '故事神谕-小剧场';
            } else if (sample.includes('<StoryPlan>') || sample.includes('<StorySequence>')) {
                taskLabel = '故事神谕-剧情参谋';
            } else if (sample.includes('<CharBrief>') || sample.includes('<CharDraft>') || /锻造工序|角色工坊/i.test(sample)) {
                taskLabel = '故事神谕-角色工坊';
            } else if (/diagnose|诊断模式|MVU 变量修复助手|【自动诊断】/i.test(`${extHint}\n${sample}`)) {
                taskLabel = '故事神谕-状态诊断';
            } else if (/soScan|scanLore|世界书模式|世界书扫描/i.test(`${extHint}\n${sample.slice(0, 600)}`)) {
                taskLabel = '故事神谕-世界书';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: '故事神谕',
                taskLabel,
                badgeClass: 'stti-badge-aux',
            };
        },
    },

    // 5. 狐神抚预设内置脚本副任务（🦊玄狐・狐神撫）— Tier 1
    {
        id: 'fox-xuanhu',
        priority: 48,
        match(env) {
            const { kind, payload, sample, firstSystem, origin, sourceHint } = env;
            const genId = typeof payload?.generation_id === 'string' ? payload.generation_id : '';
            const isFoxIframeHint = /狐神|玄狐|xuanhu/i.test(sourceHint);
            const isFoxJudgePrompt = sample.includes('你是狐神抚，现在要执行【五狐裁决】') || sample.includes('【五狐分身】');
            const isFoxSummaryPrompt = firstSystem.includes('你是全文大总结模型。') || sample.includes('【大总结提示词');
            const isFoxBeatPrompt =
                sample.includes('你是用户画像深度分析师') ||
                sample.includes('你是用户偏好分析师') ||
                (sample.includes('用户对刚生成的AI回复不满意') && sample.includes('狐神抚'));
            const isFoxMemoryAnalyzePrompt =
                sample.includes('你是长期记忆库管理助手。你必须维护一个结构化长期记忆库。') ||
                sample.includes('【狐忆提取详细程度控制】') ||
                (sample.includes('【已有剧情摘要与本次目标】') && sample.includes('【已有长期记忆】'));
            const isFoxMemoryCompressPrompt =
                sample.includes('请立刻输出记忆压缩信息句（禁止寒暄、禁止标签、禁止解释）') ||
                (sample.includes('===== 召回记忆素材 =====') && sample.includes('===== 人设档案 ====='));
            const isFoxPushPrompt =
                sample.includes('你是剧情大纲润色、记忆召回与注意事项整理助手。') ||
                (sample.includes('===== 记忆数据 =====') && sample.includes('【记忆库召回内容】'));
            const isFoxParallelPrompt =
                sample.includes('【平行世界思考 · 核心规则】') ||
                sample.includes('【平行世界生成前思考】');
            const isFoxOutlinePrompt = sample.includes('【狐构跨模块补充资料');

            const isFoxAuxPrompt =
                !origin.isMainChatHostFlow && (
                    isFoxJudgePrompt ||
                    isFoxSummaryPrompt ||
                    isFoxBeatPrompt ||
                    isFoxMemoryAnalyzePrompt ||
                    isFoxMemoryCompressPrompt ||
                    isFoxPushPrompt ||
                    isFoxParallelPrompt ||
                    isFoxOutlinePrompt
                );

            if (!/^xuanhu_/i.test(genId) && !isFoxAuxPrompt && !(isFoxIframeHint && !origin.isMainChatHostFlow)) {
                return null;
            }

            let taskLabel = '狐神抚-副任务';
            if (kind === 'embedding') {
                taskLabel = '狐神抚-狐忆向量';
            } else if (kind === 'rerank') {
                taskLabel = '狐神抚-狐忆重排';
            } else if (/^xuanhu_fox_judge/i.test(genId) || isFoxJudgePrompt) {
                taskLabel = '狐神抚-五狐裁决';
            } else if (/^xuanhu_full_summary/i.test(genId) || isFoxSummaryPrompt) {
                taskLabel = '狐神抚-全文大总结';
            } else if (/^xuanhu_outline_generate/i.test(genId) || isFoxOutlinePrompt) {
                taskLabel = '狐神抚-狐构大纲';
            } else if (/^xuanhu_beat_mode/i.test(genId) || isFoxBeatPrompt) {
                taskLabel = '狐神抚-拷打/偏好分析';
            } else if (/^xuanhu_fox_memory_compress/i.test(genId) || isFoxMemoryCompressPrompt) {
                taskLabel = '狐神抚-狐忆压缩';
            } else if (/^xuanhu_fox_memory/i.test(genId) || isFoxMemoryAnalyzePrompt) {
                taskLabel = '狐神抚-狐忆分析';
            } else if (/^xuanhu_fox_push/i.test(genId) || isFoxPushPrompt) {
                taskLabel = '狐神抚-狐忆推进';
            } else if (/^xuanhu_husou_search/i.test(genId)) {
                taskLabel = '狐神抚-狐搜';
            } else if (/^xuanhu_parallel_world/i.test(genId) || isFoxParallelPrompt) {
                taskLabel = '狐神抚-平行世界';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: '狐神抚',
                taskLabel,
                badgeClass: 'stti-badge-aux',
            };
        },
    },

    // 6. MagVarUpdate (MVU 变量更新脚本；排在故事神谕之后避免吞掉故事神谕 MVU 自动诊断) — Tier 1
    {
        id: 'mag-var-update',
        priority: 51,
        match(env) {
            const { stack, origin } = env;
            const isMagVarUpdateStack = Array.isArray(stack) && stack.some(l => /MagVarUpdate/i.test(String(l)));
            if (!isMagVarUpdateStack || origin.isMainChatHostFlow) return null;

            return {
                sourceId: 'other-ext',
                sourceLabel: 'MVU 变量更新',
                taskLabel: 'MVU-变量更新',
                badgeClass: 'stti-badge-aux',
            };
        },
    },

    // =========================================================================
    // Tier 2 新增高人气小手机 / 导演类社区插件（Priority 67–69，严格排在现有 15 插件之后）
    // =========================================================================

    // 7. 柚月の手机 (yuzuki-phone) — Tier 2（支持 X-ST-Phone-Internal-API 头、init 标记与调用栈，全能分流至剧情/生图/语音）
    {
        id: 'yuzuki-phone',
        dirKey: 'yuzuki-phone',
        dirPattern: /yuzuki-phone/i,
        priority: 67,
        match(env) {
            const { kind, init, origin, extHint } = env;
            const hasInternalFlag = Boolean(init && typeof init === 'object' && init.stPhoneInternalApi === true);
            const hasInternalHeader = (() => {
                const headers = init?.headers;
                if (!headers) return false;
                if (typeof Headers !== 'undefined' && headers instanceof Headers) {
                    return headers.get('X-ST-Phone-Internal-API') === '1';
                }
                if (Array.isArray(headers)) {
                    return headers.some(([k, v]) => String(k || '').toLowerCase() === 'x-st-phone-internal-api' && String(v) === '1');
                }
                if (typeof headers === 'object') {
                    return Object.entries(headers).some(([k, v]) => String(k || '').toLowerCase() === 'x-st-phone-internal-api' && String(v) === '1');
                }
                return false;
            })();

            if (origin.isMainChatHostFlow && !hasInternalFlag && !hasInternalHeader) return null;
            if (origin.knownTier2Key !== 'yuzuki-phone' && !hasInternalFlag && !hasInternalHeader) return null;

            let taskLabel = '柚月手机-后台任务';
            let categoryId = 'plot';
            if (kind === 'audio' || /tts-manager/i.test(extHint)) {
                taskLabel = '柚月手机-语音合成';
                categoryId = 'media';
            } else if (kind === 'image' || /story-image|album/i.test(extHint)) {
                taskLabel = '柚月手机-相册/生图';
                categoryId = 'media';
            } else if (/diary/i.test(extHint)) {
                taskLabel = '柚月手机-日记生成';
            } else if (/calendar/i.test(extHint)) {
                taskLabel = '柚月手机-日历/日程';
            } else if (/wechat/i.test(extHint)) {
                taskLabel = '柚月手机-线上聊天';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: '柚月手机',
                taskLabel,
                badgeClass: 'stti-badge-aux',
                categoryId,
            };
        },
    },

    // 8. iPhonie (ST-iPhonie) — Tier 2（全能小手机，按子模块分流至剧情/记忆/生图/语音）
    {
        id: 'st-iphonie',
        dirKey: 'st-iphonie',
        dirPattern: /st-iphonie|iphonie/i,
        priority: 68,
        match(env) {
            const { kind, origin, extHint } = env;
            if (origin.isMainChatHostFlow || origin.knownTier2Key !== 'st-iphonie') return null;

            let taskLabel = 'iPhonie-小手机任务';
            let categoryId = 'plot';
            if (kind === 'audio' || /auto-voice|custom-voice|\/tts\//i.test(extHint)) {
                taskLabel = 'iPhonie-语音合成';
                categoryId = 'media';
            } else if (kind === 'image' || /backend-draw|draw-queue|core\/draw\.js|comfy-graph/i.test(extHint)) {
                taskLabel = 'iPhonie-文生图';
                categoryId = 'media';
            } else if (/call-summary/i.test(extHint)) {
                taskLabel = 'iPhonie-通话总结';
                categoryId = 'memory';
            } else if (/core\/call\.js|call-island/i.test(extHint)) {
                taskLabel = 'iPhonie-语音通话';
            } else if (/core\/assistant\.js/i.test(extHint)) {
                taskLabel = 'iPhonie-AI助手';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: 'iPhonie',
                taskLabel,
                badgeClass: 'stti-badge-aux',
                categoryId,
            };
        },
    },

    // 9. 初月导演 / 随机事件导演 (random-event-director) — Tier 2
    {
        id: 'random-event-director',
        dirKey: 'random-event-director',
        dirPattern: /random-event-director/i,
        priority: 69,
        match(env) {
            const { sample, origin, extHint } = env;
            const isDirectorPrompt = sample.includes('你是初月，一名以故事与事件为素材的导演。你并不亲自出演故事');
            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'random-event-director' && !isDirectorPrompt) return null;

            let taskLabel = '初月导演-剧情导演';
            if (/instant-events/i.test(extHint)) taskLabel = '初月导演-即时事件';
            else if (/major-events/i.test(extHint)) taskLabel = '初月导演-重大事件';
            else if (/discussion/i.test(extHint)) taskLabel = '初月导演-剧情讨论';

            return {
                sourceId: 'other-ext',
                sourceLabel: '初月导演',
                taskLabel,
                badgeClass: 'stti-badge-aux',
                categoryId: 'plot',
            };
        },
    },
];
