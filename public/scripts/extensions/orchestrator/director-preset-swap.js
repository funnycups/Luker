// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * 导演模式（Director）临时预设切换模块。
 *
 * 导演模式在 ST 拼装供抓取的 `prompt` 数组期间，需要一份不含用户自定义预设内容
 * （如破限词、越狱段、自定义 prompt_order 等）的纯净 Chat-Completion 预设。
 *
 * 本模块通过 `lib/builtin-virtual-presets.js` 将 `orchestrator:director-pure`
 * 注册为纯内存只读虚拟预设，不再向 `openai_settings[]`、`openai_setting_names`
 * 或 `#settings_preset_openai` DOM 下拉框注入任何选项。
 *
 * 切换与恢复采用按 `settingsToUpdate` 非连接字段精确记录/覆写/回滚策略：
 *   - 只触碰纯净预设实际覆盖的非连接字段，绝不删除或破坏 `bias_presets` 等仅存于
 *     `oai_settings` 的运行态字段；
 *   - 不修改 `#settings_preset_openai` DOM，不触发 `saveSettingsDebounced`，因此
 *     即使角色卡绑定了卡内预设，也不会丢失用户的实时编辑；
 *   - 切换前仍保留「全局预设存在未保存修改」时的用户确认守卫（保存/放弃/取消）。
 */

import { DIRECTOR_PURE_PRESET_NAME, DIRECTOR_PURE_PRESET_BODY } from './pure-preset-body.js';
import { i18n, i18nFormat } from './i18n.js';
import { decodeCardBoundOptionValue } from '../../lib/preset-ref-codec.js';
import { settingsToUpdate } from '../../lib/openai-preset-fields.js';
import {
    DIRECTOR_PURE_PRESET_ID,
    registerBuiltinVirtualPreset,
    getBuiltinVirtualPreset,
} from '../../lib/builtin-virtual-presets.js';

let pendingPresetSnapshot = null;
let virtualPresetRegistered = false;

/**
 * 幂等注册导演模式纯净虚拟预设。
 * 仅写入内存虚拟预设表，绝不污染 `openai_settings`、`openai_setting_names`
 * 及 `#settings_preset_openai` 下拉框，也不落盘。
 */
export function ensureDirectorPureSyntheticPreset(_ctx) {
    const presetId = DIRECTOR_PURE_PRESET_ID || DIRECTOR_PURE_PRESET_NAME;
    registerBuiltinVirtualPreset(presetId, DIRECTOR_PURE_PRESET_BODY);
    virtualPresetRegistered = true;
}

/**
 * 按 `settingsToUpdate` 非连接字段将纯净预设覆写到 `oaiSettings`，
 * 并逐键保存原始属性存在状态与原值，供 `restoreDirectorPresetSwap` 无损回滚。
 */
function applyPureBodyOverlay(oaiSettings, pureBody) {
    const savedEntries = [];
    const savedKeys = new Set();

    const recordAndSet = (key, nextValue) => {
        if (!savedKeys.has(key)) {
            savedKeys.add(key);
            savedEntries.push({
                key,
                hadOwn: Object.prototype.hasOwnProperty.call(oaiSettings, key),
                value: oaiSettings[key],
            });
        }
        oaiSettings[key] = nextValue;
    };

    for (const [presetKey, [, settingsKey, , isConnection]] of Object.entries(settingsToUpdate)) {
        if (isConnection) continue;
        if (presetKey === 'extensions') {
            recordAndSet('extensions', pureBody.extensions || {});
            continue;
        }
        if (Object.prototype.hasOwnProperty.call(pureBody, presetKey) && pureBody[presetKey] !== undefined) {
            recordAndSet(settingsKey, pureBody[presetKey]);
            if (presetKey !== settingsKey) {
                recordAndSet(presetKey, pureBody[presetKey]);
            }
        }
    }

    // 同步纯净预设体里的 reasoning_effort（若存在），确保不漏字段
    if (Object.prototype.hasOwnProperty.call(pureBody, 'reasoning_effort') && pureBody.reasoning_effort !== undefined) {
        recordAndSet('reasoning_effort', pureBody.reasoning_effort);
    }

    return savedEntries;
}

/**
 * 执行临时切换。因未保存修改确认弹窗为异步，本函数为 async；用户取消时抛错中止生成。
 * 若上一次切换残留未恢复（快照非空），先防御性恢复再执行本次切换。
 */
export async function applyDirectorPresetSwap(ctx) {
    if (pendingPresetSnapshot !== null) {
        restoreDirectorPresetSwap(ctx);
    }

    const oaiSettings = ctx?.chatCompletionSettings;
    if (!oaiSettings || typeof oaiSettings !== 'object') {
        throw new Error('[orchestrator] cannot apply preset swap: openai context missing');
    }

    const presetId = DIRECTOR_PURE_PRESET_ID || DIRECTOR_PURE_PRESET_NAME;
    const pureBody = virtualPresetRegistered ? getBuiltinVirtualPreset(presetId) : null;
    if (!pureBody) {
        throw new Error('[orchestrator] synthetic preset not registered; call ensureDirectorPureSyntheticPreset at init');
    }

    const activeName = oaiSettings.preset_settings_openai;

    // 读取当前下拉框原始值以区分全局预设与角色卡绑定预设（角色卡绑定由宿主自动同步，跳过未保存确认弹窗）
    let ghostSelectValue = '';
    let origin = 'global';
    try {
        if (typeof document !== 'undefined') {
            ghostSelectValue = String(document.getElementById('settings_preset_openai')?.value ?? '');
            if (decodeCardBoundOptionValue(ghostSelectValue)) {
                origin = 'character';
            }
        }
    } catch (_) { /* 无 DOM 环境兜底为 global */ }

    let discardUnsaved = false;
    if (origin === 'global'
        && typeof ctx?.openai?.hasUnsavedChanges === 'function'
        && ctx.openai.hasUnsavedChanges(activeName)) {
        const result = await ctx.callGenericPopup(
            i18nFormat('Director will switch to a synthetic preset for prompt composition. The active preset "${0}" has unsaved changes.', activeName),
            ctx.POPUP_TYPE.CONFIRM,
            '',
            {
                okButton: i18n('Save and continue'),
                cancelButton: i18n('Discard and continue'),
                customButtons: [{
                    text: i18n('Cancel director run'),
                    result: ctx.POPUP_RESULT.CANCELLED,
                    appendAtEnd: true,
                }],
            },
        );
        if (result === ctx.POPUP_RESULT.CANCELLED || result === null) {
            try {
                if (typeof toastr !== 'undefined') {
                    toastr.error(i18n('Director cancelled: resolve unsaved preset changes first.'));
                }
            } catch (_) { /* toastr 不可用时静默忽略 */ }
            throw new Error('[orchestrator] director cancelled (unsaved preset changes)');
        }
        if (result === ctx.POPUP_RESULT.AFFIRMATIVE) {
            await ctx.openai.savePreset(activeName, oaiSettings, false);
        } else {
            // 用户选择「放弃修改并继续」：待恢复阶段重载磁盘上的干净预设体
            discardUnsaved = true;
        }
    }

    const savedEntries = applyPureBodyOverlay(oaiSettings, pureBody);
    pendingPresetSnapshot = {
        activeName,
        ghostSelectValue,
        origin,
        discardUnsaved,
        oaiSettings,
        savedEntries,
    };
}

/**
 * 无损恢复导演模式切换前的 `oai_settings`。
 * 幂等设计：无挂起快照时直接返回，可安全挂载在多个兜底事件上。
 */
export function restoreDirectorPresetSwap(ctx) {
    if (pendingPresetSnapshot === null) return;
    const {
        activeName,
        discardUnsaved,
        oaiSettings: capturedSettings,
        savedEntries,
    } = pendingPresetSnapshot;
    pendingPresetSnapshot = null;

    const targetSettings = ctx?.chatCompletionSettings || capturedSettings;
    if (targetSettings && typeof targetSettings === 'object' && Array.isArray(savedEntries)) {
        for (let i = savedEntries.length - 1; i >= 0; i -= 1) {
            const { key, hadOwn, value } = savedEntries[i];
            if (hadOwn) {
                targetSettings[key] = value;
            } else {
                delete targetSettings[key];
            }
        }
    }

    // 仅当用户在切换前明确选择「放弃未保存修改」时，再通过 applyByName 重载全局干净副本
    if (discardUnsaved && activeName && typeof ctx?.openai?.applyByName === 'function') {
        ctx.openai.applyByName(activeName, { forceChange: true });
    }
}

// 仅供单元测试在用例间重置模块状态
export function __resetDirectorPresetSwapForTests() {
    pendingPresetSnapshot = null;
    virtualPresetRegistered = false;
}

export function __getPendingDirectorPresetSnapshotForTests() {
    return pendingPresetSnapshot;
}
