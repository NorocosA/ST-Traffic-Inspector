/**
 * 探针 / 缓存检测 / 连通性测试类识别器（Tier 1 现有已适配插件优先）
 */

export const probeRecognizers = [
    // 1. GG缓存探针 (GG跳蛋缓存等脚本通过隐藏 about:blank iframe 发的 [[PG_CACHE_CTRL:probe=1,...]]) — Tier 1
    {
        id: 'gg-cache-probe',
        priority: 50,
        match(env) {
            const { sample } = env;
            if (!/\[\[PG_CACHE_CTRL:[^\]]*\bprobe=1\b/i.test(sample)) {
                return null;
            }
            return {
                sourceId: 'other-ext',
                sourceLabel: 'GG缓存',
                taskLabel: 'GG缓存-探针',
                badgeClass: 'stti-badge-aux',
            };
        },
    },
];
