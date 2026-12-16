/**
 * 生图 / 语音 / 多模态类插件识别器（Tier 1 现有已适配插件优先）
 */

export function detectBaiBaiImagePrompt(sample, firstSystem) {
    return (
        sample.includes('为上方已完结的「目标正文」提取插画分镜') ||
        sample.includes('输出配套的视觉分镜') ||
        sample.includes('【输出前思考清单】') ||
        sample.includes('【角色固定外貌库】') ||
        sample.includes('[NovelAI 4.5/V5 Prompt Specification]') ||
        sample.includes('[COMPANION ILLUSTRATION') ||
        sample.includes('你是外貌 tag 转换器') ||
        sample.includes('你是严谨的漫画分镜师与生图提示词编写员') ||
        /【本次只重写第\s*\d+\s*张的提示词】/.test(sample) ||
        firstSystem.includes('你是 ComfyUI API 格式工作流的动态参数定位器') ||
        sample.includes('角色参考：柏宝书本次未提供') ||
        (sample.includes('提取插画分镜') && sample.includes('<thinking>'))
    );
}

export const mediaRecognizers = [
    // 1. 柏宝绘 (ST-BaiBai-Image) — Tier 1
    {
        id: 'baibai-image',
        dirKey: 'baibai-image',
        dirPattern: /st-baibai-image|baibai-image/i,
        priority: 40,
        match(env) {
            const { url, kind, sample, firstSystem, origin, extHint, signals } = env;
            if (origin.knownTier2Key !== 'baibai-image' && !signals.isBaiBaiImagePrompt) {
                return null;
            }

            let taskLabel = '柏宝绘-分镜/提示词';
            const isStoryboardAutoTag =
                sample.includes('视觉分镜') ||
                sample.includes('插画分镜') ||
                sample.includes('【输出前思考清单】');

            if (kind === 'image') {
                if (/encode-vibe/i.test(url)) {
                    taskLabel = '柏宝绘-Vibe编码';
                } else if (/comfy/i.test(url)) {
                    taskLabel = '柏宝绘-ComfyUI生图';
                } else if (/generate-image|novelai/i.test(url)) {
                    taskLabel = '柏宝绘-NovelAI生图';
                } else {
                    taskLabel = '柏宝绘-生图';
                }
            } else if (/回复[“"]ok[”"]两个字符即可/.test(sample)) {
                taskLabel = '柏宝绘-连通测试';
            } else if (firstSystem.includes('ComfyUI API 格式工作流的动态参数定位器') || /comfyWorkflowAssistant/i.test(extHint)) {
                taskLabel = '柏宝绘-工作流配置';
            } else if (/【本次只重写第\s*\d+\s*张的提示词】/.test(sample) || /requestSlotTag|slotPlan/i.test(extHint)) {
                taskLabel = '柏宝绘-提示词重写';
            } else if (!isStoryboardAutoTag && /charAnchors|外貌提取|外观提取|角色锚点|你是外貌\s*tag\s*转换器/i.test(`${extHint}\n${sample}`)) {
                taskLabel = '柏宝绘-角色外观提取';
            } else if (/漫画|MOSS\s*分镜|pages\[\]|你是严谨的漫画分镜师/i.test(sample)) {
                taskLabel = '柏宝绘-漫画分镜';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: '柏宝绘',
                taskLabel,
                badgeClass: 'stti-badge-aux',
            };
        },
    },

    // =========================================================================
    // Tier 2 新增高人气生图 / 语音 / 视听导演插件（Priority 70–73，严格排在现有 15 插件之后）
    // =========================================================================

    // 2. 月声 TTS (st-moonvoice-tts) — Tier 2
    {
        id: 'moonvoice-tts',
        dirKey: 'moonvoice-tts',
        dirPattern: /st-moonvoice-tts|moonvoice/i,
        priority: 70,
        match(env) {
            const { url, origin } = env;
            const isBreezeCloningUrl = /\/api\/v1\/breezetts2_cloning\/?$/i.test(url);
            if (origin.isMainChatHostFlow && !isBreezeCloningUrl) return null;
            if (origin.knownTier2Key !== 'moonvoice-tts' && !isBreezeCloningUrl) return null;

            const taskLabel = isBreezeCloningUrl
                ? '月声TTS-Breeze克隆合成'
                : '月声TTS-角色配音';

            return {
                sourceId: 'other-ext',
                sourceLabel: '月声TTS',
                taskLabel,
                badgeClass: 'stti-badge-aux',
                categoryId: 'media',
            };
        },
    },

    // 3. 魔女画匣 (witch-paintbox) — Tier 2
    {
        id: 'witch-paintbox',
        dirKey: 'witch-paintbox',
        dirPattern: /witch-paintbox/i,
        priority: 71,
        match(env) {
            const { kind, sample, firstSystem, origin } = env;
            const isWitchPrompt = firstSystem.includes('You are a structured storyboard extraction worker.');
            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'witch-paintbox' && !isWitchPrompt) return null;

            let taskLabel = '魔女画匣-插画任务';
            if (kind === 'image') taskLabel = '魔女画匣-生图请求';
            else if (isWitchPrompt || /【插入点\s*P\d+】/.test(sample)) taskLabel = '魔女画匣-分镜提取';

            return {
                sourceId: 'other-ext',
                sourceLabel: '魔女画匣',
                taskLabel,
                badgeClass: 'stti-badge-aux',
                categoryId: 'media',
            };
        },
    },

    // 4. 智库 / NAI神插件 (zhiku-tavern-helper) — Tier 2
    {
        id: 'zhiku',
        dirKey: 'zhiku',
        dirPattern: /zhiku-tavern-helper|zhiku/i,
        priority: 72,
        match(env) {
            const { url, kind, sample, firstSystem, origin, extHint } = env;
            const isZhikuPrompt =
                sample.includes('你是漫画分镜导演，负责改写单页漫画的分镜规划和图片提示词。') ||
                sample.includes('你是漫画分镜导演，把小说 / 角色扮演的正文改编成日式漫画页') ||
                sample.includes('你是智库的摘要排版师：把酒馆聊天里的一段戏做成一张配图的文字卡。') ||
                firstSystem.includes('你是漫画分镜老师。图上是一页分镜做得很出色的漫画或插画');
            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'zhiku' && !isZhikuPrompt) return null;

            let taskLabel = '智库-生图辅助';
            if (kind === 'image') {
                if (/encode-vibe/i.test(url)) taskLabel = '智库-Vibe编码';
                else if (/comfy/i.test(url)) taskLabel = '智库-ComfyUI生图';
                else if (/generate-image|novelai/i.test(url)) taskLabel = '智库-NAI生图';
                else taskLabel = '智库-生图请求';
            } else if (sample.includes('你是智库的摘要排版师') || /excerpt/i.test(extHint)) {
                taskLabel = '智库-摘要图文卡';
            } else if (/漫画分镜|漫画编剧/.test(sample) || /comic/i.test(extHint)) {
                taskLabel = '智库-漫画分镜';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: '智库',
                taskLabel,
                badgeClass: 'stti-badge-aux',
                categoryId: 'media',
            };
        },
    },

    // 5. SceneWeave (视听导演 / 多角色有声剧 / 漫画分镜) — Tier 2
    {
        id: 'sceneweave',
        dirKey: 'sceneweave',
        dirPattern: /sceneweave/i,
        priority: 73,
        match(env) {
            const { kind, sample, firstSystem, origin, extHint } = env;
            const isSceneWeavePrompt =
                firstSystem.includes('你是 SceneWeave 视觉连续性审核员。') ||
                firstSystem.includes('你是专业有声剧与视觉小说语音导演。') ||
                firstSystem.includes('你是专业漫画分镜导演，负责把一段包含对话与动作过程的长文本拆解为 1 页');
            if (origin.isMainChatHostFlow) return null;
            if (origin.knownTier2Key !== 'sceneweave' && !isSceneWeavePrompt) return null;

            let taskLabel = 'SceneWeave-视听导演';
            if (kind === 'audio' || /backends\/tts/i.test(extHint)) {
                taskLabel = 'SceneWeave-语音合成';
            } else if (kind === 'image' || /backends\/(comfyui|nai|imageMedia)/i.test(extHint)) {
                taskLabel = 'SceneWeave-生图请求';
            } else if (firstSystem.includes('视觉连续性审核员') || /critique/i.test(extHint)) {
                taskLabel = 'SceneWeave-视觉审核';
            } else if (firstSystem.includes('语音导演') || /voiceScript/i.test(extHint)) {
                taskLabel = 'SceneWeave-有声剧脚本';
            } else if (firstSystem.includes('漫画分镜导演') || /comicPlan|storyboard/i.test(extHint)) {
                taskLabel = 'SceneWeave-漫画分镜';
            }

            return {
                sourceId: 'other-ext',
                sourceLabel: 'SceneWeave',
                taskLabel,
                badgeClass: 'stti-badge-aux',
                categoryId: 'media',
            };
        },
    },
];
