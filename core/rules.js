/**
 * 用户自定义归类规则引擎（零外部依赖，扩展端 / 反代端 / 离线查看器共用）
 *
 * 规则结构：
 * {
 *   id: string,
 *   enabled: boolean,
 *   matchType: 'ext' | 'url' | 'keyword', // 插件目录/来源名 | 请求 URL/域名 | 输入/任务/模型关键词
 *   pattern: string,                      // 支持普通子串（不区分大小写）或 /regex/flags 语法
 *   categoryId: 'chat' | 'memory' | 'plot' | 'rewrite' | 'media' | 'vector' | 'probe',
 *   sourceLabel?: string,                 // 可选覆盖来源名称
 *   taskLabel?: string,                   // 可选覆盖任务标签
 * }
 */

export const CUSTOM_RULES_STORAGE_KEY = 'stti_custom_rules_v1';

export const VALID_CATEGORY_MAP = Object.freeze({
    chat: { id: 'chat', label: '主对话', badgeClass: 'stti-badge-main' },
    memory: { id: 'memory', label: '记忆/数据库', badgeClass: 'stti-badge-baibai' },
    plot: { id: 'plot', label: '剧情/变量', badgeClass: 'stti-badge-xiaobaix' },
    rewrite: { id: 'rewrite', label: '改写/润色', badgeClass: 'stti-badge-aux' },
    media: { id: 'media', label: '生图/语音', badgeClass: 'stti-badge-aux' },
    vector: { id: 'vector', label: '向量/重排', badgeClass: 'stti-badge-aux' },
    probe: { id: 'probe', label: '探针/其他', badgeClass: 'stti-badge-aux' },
});

const VALID_MATCH_TYPES = new Set(['ext', 'url', 'keyword']);

/**
 * 清洗并规范化自定义规则数组，过滤非法条目。
 * @param {unknown} rawList
 * @returns {Array<{ id: string, enabled: boolean, matchType: 'ext' | 'url' | 'keyword', pattern: string, categoryId: string, sourceLabel: string, taskLabel: string }>}
 */
export function normalizeCustomRules(rawList) {
    if (!Array.isArray(rawList)) return [];
    const out = [];
    const seenIds = new Set();
    for (let i = 0; i < rawList.length; i++) {
        const item = rawList[i];
        if (!item || typeof item !== 'object') continue;
        const pattern = String(item.pattern ?? '').trim();
        if (!pattern) continue;
        const matchType = VALID_MATCH_TYPES.has(item.matchType) ? item.matchType : 'keyword';
        const categoryId = item.categoryId && item.categoryId in VALID_CATEGORY_MAP ? item.categoryId : 'probe';
        let id = String(item.id || '').trim() || `rule_${i + 1}_${Date.now().toString(36)}`;
        while (seenIds.has(id)) id = `${id}_${i}`;
        seenIds.add(id);
        out.push({
            id,
            enabled: item.enabled !== false,
            matchType,
            pattern: pattern.slice(0, 200),
            categoryId,
            sourceLabel: String(item.sourceLabel ?? '').trim().slice(0, 48),
            taskLabel: String(item.taskLabel ?? '').trim().slice(0, 64),
        });
    }
    return out;
}

/**
 * 安全匹配规则模式：支持 `/regex/i` 正则语法（带异常兜底），否则不区分大小写子串匹配。
 * @param {string} pattern
 * @param {string} haystack
 * @returns {boolean}
 */
export function testRulePattern(pattern, haystack) {
    const p = String(pattern || '').trim();
    const text = String(haystack || '');
    if (!p || !text) return false;
    const regexMatch = p.match(/^\/(.+)\/([gimsuy]*)$/);
    if (regexMatch) {
        try {
            const flags = regexMatch[2].includes('i') ? regexMatch[2] : `${regexMatch[2]}i`;
            const re = new RegExp(regexMatch[1], flags.replace(/g/g, ''));
            return re.test(text);
        } catch {
            // 非法正则自动回退为子串匹配
        }
    }
    return text.toLowerCase().includes(p.toLowerCase());
}

/**
 * 从单条分类上下文或已捕获记录中抽取不同 matchType 对应的匹配目标文本。
 * @param {{ url?: string, thirdPartyExt?: string, stack?: string[], sourceLabel?: string, taskLabel?: string, model?: string, sample?: string, messages?: Array<any> }} target
 * @param {'ext' | 'url' | 'keyword'} matchType
 * @returns {string}
 */
function buildMatchHaystack(target, matchType) {
    if (!target || typeof target !== 'object') return '';
    if (matchType === 'url') {
        return String(target.url || '');
    }
    if (matchType === 'ext') {
        const stackStr = Array.isArray(target.stack)
            ? target.stack.join('\n')
            : (Array.isArray(target.callerStack) ? target.callerStack.join('\n') : '');
        return [
            target.thirdPartyExt || '',
            target.sourceLabel || '',
            target.taskLabel || '',
            target.sourceHint || '',
            stackStr,
        ].filter(Boolean).join('\n');
    }
    // keyword: 检查模型、来源、任务、URL 以及前几条消息样本
    let msgSample = String(target.sample || '');
    if (!msgSample && Array.isArray(target.messages) && target.messages.length > 0) {
        const head = target.messages.slice(0, 4).map(m => String(m?.content || '').slice(0, 1500));
        if (target.messages.length > 4) {
            head.push(String(target.messages[target.messages.length - 1]?.content || '').slice(0, 1500));
        }
        msgSample = head.join('\n');
    }
    return [
        target.model || '',
        target.sourceLabel || '',
        target.taskLabel || '',
        target.url || '',
        msgSample,
    ].filter(Boolean).join('\n');
}

/**
 * 在请求分类阶段或已有记录上匹配第一条启用的用户自定义规则。
 * @param {Array<any>} rules
 * @param {Record<string, any>} target
 */
export function matchCustomRule(rules, target) {
    if (!Array.isArray(rules) || rules.length === 0 || !target) return null;
    for (const rule of rules) {
        if (!rule || rule.enabled === false || !rule.pattern) continue;
        const hay = buildMatchHaystack(target, rule.matchType || 'keyword');
        if (!testRulePattern(rule.pattern, hay)) continue;
        const catInfo = VALID_CATEGORY_MAP[rule.categoryId] || VALID_CATEGORY_MAP.probe;
        const sourceLabel = rule.sourceLabel || target.sourceLabel || rule.pattern.slice(0, 24);
        const taskLabel = rule.taskLabel || (rule.sourceLabel ? `${rule.sourceLabel}` : (target.taskLabel || sourceLabel));
        return {
            ruleId: rule.id,
            categoryId: catInfo.id,
            categoryLabel: catInfo.label,
            badgeClass: catInfo.badgeClass,
            sourceId: catInfo.id === 'chat' ? 'main' : 'custom-rule',
            sourceLabel,
            taskLabel,
        };
    }
    return null;
}

/**
 * 对内存中或导入回放的记录列表批量应用自定义规则（返回新分类补丁；未命中时如有原始备份则恢复原始分类）。
 * @param {any} rec
 * @param {Array<any>} rules
 * @returns {boolean} 是否发生了变化
 */
export function applyCustomRulesToRecord(rec, rules) {
    if (!rec || typeof rec !== 'object') return false;
    if (!rec._baseClassification) {
        rec._baseClassification = {
            sourceId: rec.sourceId || 'other-ext',
            sourceLabel: rec.sourceLabel || '未知',
            taskLabel: rec.taskLabel || '请求',
            categoryId: rec.categoryId || 'probe',
            categoryLabel: rec.categoryLabel || '探针/其他',
            badgeClass: rec.badgeClass || 'stti-badge-aux',
        };
    }

    const base = rec._baseClassification;
    const hit = matchCustomRule(rules, {
        ...rec,
        sourceLabel: base.sourceLabel,
        taskLabel: base.taskLabel,
    });

    const next = hit
        ? {
            sourceId: hit.sourceId,
            sourceLabel: hit.sourceLabel,
            taskLabel: hit.taskLabel,
            categoryId: hit.categoryId,
            categoryLabel: hit.categoryLabel,
            badgeClass: hit.badgeClass,
            customRuleId: hit.ruleId,
        }
        : {
            ...base,
            customRuleId: undefined,
        };

    const changed =
        rec.categoryId !== next.categoryId ||
        rec.sourceLabel !== next.sourceLabel ||
        rec.taskLabel !== next.taskLabel ||
        rec.customRuleId !== next.customRuleId;

    Object.assign(rec, next);
    return changed;
}

/**
 * 从 localStorage 安全读取用户自定义规则（用于反代前端与静态离线查看器）。
 * @param {string} [storageKey]
 */
export function loadLocalCustomRules(storageKey = CUSTOM_RULES_STORAGE_KEY) {
    try {
        if (typeof localStorage === 'undefined') return [];
        const raw = localStorage.getItem(storageKey);
        if (!raw) return [];
        return normalizeCustomRules(JSON.parse(raw));
    } catch {
        return [];
    }
}

/**
 * 保存自定义规则到 localStorage。
 * @param {Array<any>} rules
 * @param {string} [storageKey]
 */
export function saveLocalCustomRules(rules, storageKey = CUSTOM_RULES_STORAGE_KEY) {
    const normalized = normalizeCustomRules(rules);
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem(storageKey, JSON.stringify(normalized));
        }
    } catch {
        // 忽略隐私模式或配额异常
    }
    return normalized;
}
