/**
 * 可插拔 L1 插件识别器注册中心：
 * - 按大类拆分为独立文件（memory / plot / rewrite / media / probe）
 * - 按 priority 升序调度：Tier 1 现有已适配插件 (10..55) 恒高于后续新增社区插件 (60..79)
 */

import { mediaRecognizers, detectBaiBaiImagePrompt } from './media.js';
import { memoryRecognizers, ACU_INTERNAL_FETCH_SYMBOL } from './memory.js';
import { plotRecognizers, detectStoryOraclePrompt } from './plot.js';
import { probeRecognizers } from './probe.js';
import { rewriteRecognizers, detectAutoRewritePrompt, detectBaiBaiInkwellPrompt } from './rewrite.js';

export { ACU_INTERNAL_FETCH_SYMBOL };

export const ALL_RECOGNIZERS = Object.freeze(
    [
        ...memoryRecognizers,
        ...plotRecognizers,
        ...rewriteRecognizers,
        ...mediaRecognizers,
        ...probeRecognizers,
    ].sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100)),
);

const DIR_RULES = ALL_RECOGNIZERS.filter(r => r.dirKey && r.dirPattern);

/**
 * 将第三方扩展目录名归一化为已注册识别器的 dirKey。
 * @param {string} lowerName
 * @returns {string}
 */
export function identifyRegisteredExtDir(lowerName) {
    if (!lowerName) return '';
    for (const rule of DIR_RULES) {
        if (rule.dirPattern.test(lowerName)) {
            return rule.dirKey;
        }
    }
    return '';
}

/**
 * 预计算跨插件互避指纹（如避免 shujuku / 柏宝书误吞借用 Symbol 或破限头的其他插件）。
 */
export function buildCrossPluginSignals(sample, firstSystem) {
    return {
        isAutoRewritePrompt: detectAutoRewritePrompt(sample, firstSystem),
        isBaiBaiImagePrompt: detectBaiBaiImagePrompt(sample, firstSystem),
        isBaiBaiInkwellPrompt: detectBaiBaiInkwellPrompt(sample),
        isStoryOraclePrompt: detectStoryOraclePrompt(sample),
    };
}

/**
 * 按优先级依次运行所有已注册的 L1 识别器，首个命中即返回。
 * @param {Record<string, any>} env
 */
export function runRecognizers(env) {
    for (const rule of ALL_RECOGNIZERS) {
        const matched = rule.match(env);
        if (matched) return matched;
    }
    return null;
}
