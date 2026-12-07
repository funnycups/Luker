// SPDX-License-Identifier: AGPL-3.0-or-later

import { t } from '../i18n.js';
import { getContext } from '../st-context.js';
import { getPolicyOverview, toggleTargetBackup } from './api.js';

export const TIMELINE_EXTENSION_KEY = 'timeline_backup';
export const TIMELINE_BINDING_SLOT_ID = 'timeline-backup-policy';

/** @type {Set<string>} 已在本次会话内完成按卡自动同步的 avatar 集合 */
const syncedCardAvatars = new Set();

/**
 * 读取角色卡内嵌的按卡时间线备份配置。
 * @param {object|null|undefined} character 角色对象
 * @returns {{ enabled: boolean } | null} 配置对象或 null
 */
export function readCardTimelineSetting(character) {
    const raw = character?.data?.extensions?.[TIMELINE_EXTENSION_KEY];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    if (typeof raw.enabled !== 'boolean') {
        return null;
    }
    return { enabled: raw.enabled };
}

/**
 * 判断卡面配置值是否有效存在。
 * @param {unknown} value 读取到的值
 * @returns {boolean} 是否为有效配置
 */
export function hasCardTimelineSetting(value) {
    return Boolean(value && typeof value === 'object' && typeof value.enabled === 'boolean');
}

/**
 * 生成卡面替换冲突弹窗使用的单行摘要。
 * @param {{ enabled?: boolean } | null} value 配置对象
 * @returns {string} 本地化摘要文本
 */
export function summarizeCardTimelineSetting(value) {
    return value?.enabled
        ? t`Timeline backup enabled`
        : t`Timeline backup disabled`;
}

/**
 * 将时间线按卡配置写入角色卡的 `data.extensions.timeline_backup`，保留同级键。
 * @param {object} context SillyTavern/Luker 上下文
 * @param {number} characterId 角色索引
 * @param {{ enabled: boolean }} value 配置值
 * @returns {Promise<boolean>} 是否写入成功
 */
async function persistCardTimelineExtension(context, characterId, value) {
    if (typeof context?.writeExtensionField !== 'function') {
        return false;
    }
    const existing = context.characters?.[characterId]?.data?.extensions?.[TIMELINE_EXTENSION_KEY];
    const nextValue = (existing && typeof existing === 'object' && !Array.isArray(existing))
        ? { ...existing, enabled: Boolean(value?.enabled) }
        : { enabled: Boolean(value?.enabled) };
    const saved = await context.writeExtensionField(characterId, TIMELINE_EXTENSION_KEY, nextValue);
    return saved !== false;
}

/**
 * 向 Luker 换卡面保留系统注册时间线配置槽，避免 Replace Character 丢失开关。
 * @param {object} context SillyTavern/Luker 上下文
 */
export function registerTimelineCardBindingSlot(context) {
    if (typeof context?.registerCardBindingSlot !== 'function') {
        return;
    }
    context.registerCardBindingSlot({
        id: TIMELINE_BINDING_SLOT_ID,
        label: () => t`Timeline Backup (per-card policy)`,
        read: readCardTimelineSetting,
        isPresent: hasCardTimelineSetting,
        summarize: summarizeCardTimelineSetting,
        write: async (characterId, preserved) => {
            const ok = await persistCardTimelineExtension(context, characterId, preserved);
            if (!ok) {
                throw new Error('Failed to save timeline backup card binding');
            }
            const character = context.characters?.[characterId];
            if (character?.avatar) {
                await toggleTargetBackup({
                    isGroup: false,
                    avatarUrl: character.avatar,
                    chName: character.name || character.avatar,
                    ...(character.chat ? { chatName: character.chat } : {}),
                }, {
                    enabled: Boolean(preserved?.enabled),
                    captureInitial: false,
                }).catch((err) => {
                    console.warn('[chat-timeline] Failed syncing preserved card policy to server:', err);
                });
            }
        },
    });
}

/**
 * 切换指定角色卡或群组的时间线备份开关：
 * - 单聊：双写 `character.data.extensions.timeline_backup`（随卡导出）+ 服务端 `charOverrides`
 * - 群聊：直接写入服务端 `groupOverrides`
 *
 * @param {object} target 目标对象
 * @param {boolean} enabled 是否启用
 * @param {{ clearHistory?: boolean, captureInitial?: boolean }} [options={}]
 * @returns {Promise<any>} 服务端返回 `{ policy, status }`
 */
export async function setTargetTimelineBackupEnabled(target, enabled, { clearHistory = false, captureInitial = true } = {}) {
    const ctx = getContext();
    const boolEnabled = Boolean(enabled);

    if (!target?.isGroup && ctx) {
        let chid = target?.characterId;
        if ((chid === undefined || !ctx.characters?.[chid]) && target?.avatarUrl && Array.isArray(ctx.characters)) {
            chid = ctx.characters.findIndex(c => c?.avatar === target.avatarUrl);
        }
        if (typeof chid === 'number' && chid >= 0 && ctx.characters?.[chid]) {
            const wrote = await persistCardTimelineExtension(ctx, chid, { enabled: boolEnabled });
            if (!wrote) {
                console.warn('[chat-timeline] writeExtensionField returned false while saving timeline_backup');
            }
            if (target?.avatarUrl) {
                syncedCardAvatars.add(String(target.avatarUrl));
            }
        }
    }

    return await toggleTargetBackup(target, {
        enabled: boolEnabled,
        clearHistory,
        captureInitial,
    });
}

/**
 * 切换或加载角色卡时，若卡内携带 `data.extensions.timeline_backup.enabled`
 * 且服务端尚未为该卡建立显式覆盖项（如刚导入的卡），自动同步到服务端策略。
 *
 * @param {object|null} [target] 当前目标
 * @returns {Promise<void>}
 */
export async function syncCardTimelinePolicyOnLoad(target) {
    if (!target || target.isGroup || !target.avatarUrl) {
        return;
    }
    const avatarKey = String(target.avatarUrl);
    if (syncedCardAvatars.has(avatarKey)) {
        return;
    }

    const ctx = getContext();
    const chid = target.characterId ?? ctx?.characters?.findIndex?.(c => c?.avatar === target.avatarUrl);
    const character = typeof chid === 'number' && chid >= 0 ? ctx?.characters?.[chid] : null;
    const cardSetting = readCardTimelineSetting(character);
    if (!cardSetting) {
        syncedCardAvatars.add(avatarKey);
        return;
    }

    try {
        const overview = await getPolicyOverview();
        const overrides = overview?.policy?.charOverrides || {};
        const charDir = avatarKey.replace(/\.png$/i, '');
        const hasServerOverride = Object.hasOwn(overrides, charDir) || Object.hasOwn(overrides, avatarKey);
        if (!hasServerOverride && cardSetting.enabled) {
            await toggleTargetBackup(target, {
                enabled: true,
                captureInitial: Boolean(target.chatName),
            });
        }
        syncedCardAvatars.add(avatarKey);
    } catch (err) {
        console.debug('[chat-timeline] Skipped card policy sync:', err?.message || err);
    }
}
