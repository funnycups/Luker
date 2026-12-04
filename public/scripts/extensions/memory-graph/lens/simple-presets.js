// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ============================================================================
// 记忆图 · 奶人版声明式预制方案（simple-presets.js）
// ============================================================================
//
// 给维护者与作者的扩展说明：
//   1. 往下方 `MEMORY_STRENGTH_PRESETS` 数组中追加或调整条目，即可在记忆图
//      奶人版「预制设置」页的「记忆强度预设」卡片网格中自动展示，无需改 UI。
//   2. 剧情题材预设直接复用 `lens/schema/templates.js` 中的 5 套内置模板 + 通用
//      默认 4 类模板（共 6 套），通过本文件的 `listMemoryGenrePresets` /
//      `detectMemoryGenrePreset` / `applyMemoryGenrePreset` 统一读写与即时落盘。
//   3. 每套强度预设字段说明：
//      - id     {string}       唯一标识（如 'light' / 'balanced' / 'fine'）
//      - title  {() => string} 卡片大白话标题
//      - badge  {() => string} 卡片右上角短角标（如「推荐」「低消耗」「高细节」）
//      - desc   {() => string} 一句话通俗说明
//      - values {object}       写入高级设置的 4 个核心节奏/防失忆字段：
//        * updateEvery               每几轮助手回复触发一次自动提取
//        * extractBatchTurns         每次提取批量读取几轮对话
//        * extractExcludeRecentTurns 跳过最新几轮不提取（奶人版统一为 0）
//        * llmVisibleRecentMessages  给主模型保留最近几条原始消息（0 = 全保留不隐藏）

import { i18n } from './i18n.js';
import { TEMPLATES } from './schema/templates.js';
import { parseTagList, formatTagList, invalidTokens } from './filter/tag-filter.js';

/**
 * 奶人版「记忆强度预设」声明式注册表（3 档）。
 * 均已保证无可见性空洞（不会隐藏尚未提取的楼层），且受防空图失忆守卫保护。
 */
export const MEMORY_STRENGTH_PRESETS = Object.freeze([
    Object.freeze({
        id: 'light',
        title: () => i18n('Light & economical'),
        badge: () => i18n('Low cost'),
        desc: () => i18n('Extract every 3 turns without hiding older messages — preserves full writing style and saves tokens.'),
        values: Object.freeze({
            updateEvery: 3,
            extractBatchTurns: 3,
            extractExcludeRecentTurns: 0,
            llmVisibleRecentMessages: 0,
        }),
    }),
    Object.freeze({
        id: 'balanced',
        title: () => i18n('Balanced · Default'),
        badge: () => i18n('Recommended'),
        desc: () => i18n('Extract every 2 turns with safe floor-hiding protection to balance recall quality and cost.'),
        values: Object.freeze({
            updateEvery: 2,
            extractBatchTurns: 2,
            extractExcludeRecentTurns: 0,
            llmVisibleRecentMessages: 5,
        }),
    }),
    Object.freeze({
        id: 'fine',
        title: () => i18n('Fine-grained'),
        badge: () => i18n('High detail'),
        desc: () => i18n('Extract every turn to follow details closely — great for mystery or plot-heavy stories.'),
        values: Object.freeze({
            updateEvery: 1,
            extractBatchTurns: 1,
            extractExcludeRecentTurns: 0,
            llmVisibleRecentMessages: 5,
        }),
    }),
]);

function normalizeStrengthValues(source = null) {
    const obj = source && typeof source === 'object' ? source : {};
    const updateEvery = Math.max(1, Math.floor(Number(obj.updateEvery) || 2));
    const extractBatchTurns = Math.max(1, Math.floor(Number(obj.extractBatchTurns) || 2));
    const excludeRaw = Number(obj.extractExcludeRecentTurns);
    const extractExcludeRecentTurns = Math.max(0, Math.floor(Number.isFinite(excludeRaw) ? excludeRaw : 0));
    const visibleMissing = obj.llmVisibleRecentMessages === '' || obj.llmVisibleRecentMessages === null || obj.llmVisibleRecentMessages === undefined;
    const visibleRaw = visibleMissing ? 5 : Number(obj.llmVisibleRecentMessages);
    const llmVisibleRecentMessages = Math.max(0, Math.floor(Number.isFinite(visibleRaw) ? visibleRaw : 5));
    return { updateEvery, extractBatchTurns, extractExcludeRecentTurns, llmVisibleRecentMessages };
}

/**
 * 判断当前高级设置参数匹配哪一档「记忆强度预设」（未命中则返回 null）。
 * @param {object | null} advanced - 含 updateEvery 等 4 个字段的对象（兼容 view.advanced.values 或 extensionSettings.memory_graph）
 * @returns {string | null}
 */
export function matchMemoryStrengthPreset(advanced = null) {
    if (!advanced || typeof advanced !== 'object') return null;
    const cur = normalizeStrengthValues(advanced);
    for (const preset of MEMORY_STRENGTH_PRESETS) {
        const v = preset.values;
        if (
            cur.updateEvery === v.updateEvery
            && cur.extractBatchTurns === v.extractBatchTurns
            && cur.extractExcludeRecentTurns === v.extractExcludeRecentTurns
            && cur.llmVisibleRecentMessages === v.llmVisibleRecentMessages
        ) {
            return preset.id;
        }
    }
    return null;
}

/**
 * 奶人版一键应用记忆强度预设：立即落盘到全局设置，零草稿栏、零二次弹窗。
 * 若当前角色卡此前存在角色级高级覆盖，也会同步更新这 4 项节奏参数使其当场生效，
 * 同时完整保留该角色卡原本自定义的其他提示词/参数。
 *
 * @param {string} presetId
 * @param {{ source: object, advanced?: object | null, scopeInfo?: object | null }} options
 */
export async function applyMemoryStrengthPreset(presetId, { source, advanced = null, scopeInfo = null } = {}) {
    const preset = MEMORY_STRENGTH_PRESETS.find(item => item.id === presetId);
    if (!preset) {
        throw new Error(i18n('Unknown preset'));
    }
    if (typeof source?.settings?.saveAdvanced !== 'function') {
        throw new Error(i18n('Operation failed'));
    }
    const latest = !advanced || !scopeInfo ? source.settings.read?.() : null;
    const baseAdvanced = advanced || latest?.advanced?.values || {};
    const info = scopeInfo || latest?.advanced || null;
    const nextValues = {
        ...baseAdvanced,
        ...preset.values,
    };
    await source.settings.saveAdvanced(nextValues, 'global');
    if (info?.hasOverride && info?.hasAvatar && info?.avatar) {
        await source.settings.saveAdvanced(nextValues, 'character', info.avatar);
    }
    return { preset, values: nextValues };
}

/**
 * 返回奶人版「剧情题材预设」列表（通用默认 4 类 + 5 套内置题材模板，共 6 套）。
 */
export function listMemoryGenrePresets() {
    return [
        {
            id: 'default',
            name: i18n('General story (Default)'),
            note: i18n('Events, characters, locations, and plot threads — fits most roleplay.'),
        },
        ...TEMPLATES.map(tpl => ({
            id: tpl.id,
            name: tpl.name,
            note: tpl.note,
        })),
    ];
}

/**
 * 识别当前生效的剧情题材预设 ID（'default' | 模板 ID | 'custom'）。
 * @param {object} source
 */
export function detectMemoryGenrePreset(source) {
    if (typeof source?.schema?.detectTemplateId === 'function') {
        return source.schema.detectTemplateId();
    }
    return 'default';
}

/**
 * 奶人版一键应用剧情题材预设：直接落盘到全局并自动清理角色结构覆盖，零弹窗确认。
 * @param {string} templateId
 * @param {{ source: object }} options
 */
export async function applyMemoryGenrePreset(templateId, { source } = {}) {
    const choice = listMemoryGenrePresets().find(item => item.id === templateId);
    if (!choice) {
        throw new Error(i18n('Unknown template'));
    }
    if (typeof source?.schema?.applyTemplateDirect !== 'function') {
        throw new Error(i18n('Operation failed'));
    }
    await source.schema.applyTemplateDirect(choice.id);
    return choice;
}

// ============================================================================
// 记忆图 · 奶人版「标签过滤」声明式预制方案与快捷屏蔽标签
// ============================================================================

/**
 * 奶人版「标签过滤」声明式预制（3 档）。
 * 维护者/作者可直接追加新条目，即自动显示在奶人版基础设置的标签过滤预设网格中。
 */
export const MEMORY_FILTER_PRESETS = Object.freeze([
    Object.freeze({
        id: 'think-only',
        title: () => i18n('Remove thinking only'),
        badge: () => i18n('Recommended'),
        desc: () => i18n('Ignore <think> and <thinking> blocks while keeping the full story intact.'),
        enabled: true,
        black: 'think, thinking',
        white: '',
        mirrorPrompt: true,
    }),
    Object.freeze({
        id: 'think-and-ui',
        title: () => i18n('Thinking + status bars'),
        badge: () => i18n('Popular'),
        desc: () => i18n('Also ignore collapsible boxes, HTML comments, status bars, and Memory blocks.'),
        enabled: true,
        black: 'think, thinking, details, summary, !--, statusbar, Memory',
        white: '',
        mirrorPrompt: true,
    }),
    Object.freeze({
        id: 'off',
        title: () => i18n('No filtering'),
        badge: () => i18n('Raw text'),
        desc: () => i18n('Pause tag cleanup and let Memory Graph read AI replies as-is.'),
        enabled: false,
        black: null,
        white: null,
        mirrorPrompt: null,
    }),
]);

/**
 * 奶人版「一键点选屏蔽」常见标签胶囊（大白话展示，内部映射到标准 tag-filter 语法）。
 */
export const SIMPLE_FILTER_CHIPS = Object.freeze([
    Object.freeze({ id: 'think', label: () => i18n('Thinking (think)'), tags: Object.freeze(['think', 'thinking']) }),
    Object.freeze({ id: 'details', label: () => i18n('Collapse (details)'), tags: Object.freeze(['details']) }),
    Object.freeze({ id: 'summary', label: () => i18n('Summary (summary)'), tags: Object.freeze(['summary']) }),
    Object.freeze({ id: 'comment', label: () => i18n('Comments (!--)'), tags: Object.freeze(['!--']) }),
    Object.freeze({ id: 'statusbar', label: () => i18n('Status bar (statusbar)'), tags: Object.freeze(['statusbar']) }),
    Object.freeze({ id: 'memory', label: () => i18n('Memory block (Memory)'), tags: Object.freeze(['Memory']) }),
]);

const tagKey = (tag) => `${tag.kind}:${tag.name.toLowerCase()}`;

const CHIP_TAG_KEY_SET = new Set(
    SIMPLE_FILTER_CHIPS.flatMap(chip => parseTagList(chip.tags.join(', ')).map(tagKey)),
);

function cloneFilterState(raw) {
    const base = raw && typeof raw === 'object' ? JSON.parse(JSON.stringify(raw)) : {};
    const presets = Array.isArray(base.presets) && base.presets.length
        ? base.presets.filter(p => p && p.id)
        : [{ id: 'default', name: i18n('Default profile'), black: 'think, thinking', white: '' }];
    if (!presets.length) {
        presets.push({ id: 'default', name: i18n('Default profile'), black: 'think, thinking', white: '' });
    }
    const active = presets.some(p => p.id === base.active) ? base.active : presets[0].id;
    return {
        enabled: base.enabled !== false,
        active,
        presets,
        mirrorPrompt: base.mirrorPrompt !== false,
    };
}

/** 取出当前激活的标签过滤配置项（不存在时安全兜底第一项）。 */
export function getActiveFilterPreset(state) {
    const safe = cloneFilterState(state);
    return safe.presets.find(p => p.id === safe.active) || safe.presets[0];
}

/**
 * 识别当前标签过滤状态命中哪一档奶人预制（'think-only' | 'think-and-ui' | 'off' | null）。
 * @param {object | null} state
 */
export function matchMemoryFilterPreset(state) {
    const safe = cloneFilterState(state);
    if (!safe.enabled) return 'off';
    const cur = safe.presets.find(p => p.id === safe.active) || safe.presets[0];
    if (parseTagList(cur?.white || '').length > 0) return null;
    const curKeys = new Set(parseTagList(cur?.black || '').map(tagKey));
    for (const preset of MEMORY_FILTER_PRESETS) {
        if (!preset.enabled || preset.black == null) continue;
        const targetKeys = new Set(parseTagList(preset.black).map(tagKey));
        if (curKeys.size !== targetKeys.size) continue;
        let same = true;
        for (const k of targetKeys) {
            if (!curKeys.has(k)) { same = false; break; }
        }
        if (same) return preset.id;
    }
    return null;
}

/**
 * 奶人版一键应用标签过滤预制：返回新的完整 filterState（选「不过滤」保留原有规则不丢失）。
 * @param {string} presetId
 * @param {object | null} state
 */
export function applyMemoryFilterPreset(presetId, state) {
    const preset = MEMORY_FILTER_PRESETS.find(item => item.id === presetId);
    if (!preset) throw new Error(i18n('Unknown preset'));
    const next = cloneFilterState(state);
    if (!preset.enabled) {
        next.enabled = false;
        return next;
    }
    const cur = next.presets.find(p => p.id === next.active) || next.presets[0];
    next.enabled = true;
    next.mirrorPrompt = preset.mirrorPrompt !== false;
    cur.black = preset.black || '';
    cur.white = preset.white || '';
    return next;
}

/** 判断某个常用屏蔽标签胶囊当前是否处于勾选状态。 */
export function isSimpleFilterChipActive(blackText, chip) {
    const curKeys = new Set(parseTagList(blackText).map(tagKey));
    const chipTags = parseTagList((chip?.tags || []).join(', '));
    return chipTags.some(t => curKeys.has(tagKey(t)));
}

/** 切换某个常用屏蔽标签胶囊的勾选状态并返回新的完整 filterState。 */
export function toggleSimpleFilterChip(state, chipId) {
    const chip = SIMPLE_FILTER_CHIPS.find(c => c.id === chipId);
    if (!chip) return cloneFilterState(state);
    const next = cloneFilterState(state);
    const cur = next.presets.find(p => p.id === next.active) || next.presets[0];
    const currentTags = parseTagList(cur.black || '');
    const chipTags = parseTagList(chip.tags.join(', '));
    const chipKeySet = new Set(chipTags.map(tagKey));
    const active = chipTags.some(t => currentTags.some(ct => tagKey(ct) === tagKey(t)));
    const nextTags = active
        ? currentTags.filter(t => !chipKeySet.has(tagKey(t)))
        : [...currentTags, ...chipTags.filter(t => !currentTags.some(ct => tagKey(ct) === tagKey(t)))];
    cur.black = formatTagList(nextTags);
    next.enabled = true;
    return next;
}

/** 提取黑名单中不属于 6 个常用胶囊的额外自定义标签字符串（供极简单行输入框回显）。 */
export function extractExtraFilterTags(blackText) {
    const extras = parseTagList(blackText).filter(t => !CHIP_TAG_KEY_SET.has(tagKey(t)));
    return formatTagList(extras);
}

/** 将用户输入的额外忽略标签与当前已勾选的常用胶囊合并，返回新状态与非法 token 列表。 */
export function setSimpleFilterExtraTags(state, extraText) {
    const next = cloneFilterState(state);
    const cur = next.presets.find(p => p.id === next.active) || next.presets[0];
    const invalid = invalidTokens(extraText);
    const chipKept = parseTagList(cur.black || '').filter(t => CHIP_TAG_KEY_SET.has(tagKey(t)));
    const extraTags = parseTagList(extraText);
    const seen = new Set(chipKept.map(tagKey));
    const merged = [...chipKept];
    for (const tag of extraTags) {
        const k = tagKey(tag);
        if (seen.has(k)) continue;
        seen.add(k);
        merged.push(tag);
    }
    cur.black = formatTagList(merged);
    return { nextState: next, invalid };
}
