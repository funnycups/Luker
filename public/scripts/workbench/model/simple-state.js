// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 奶人版账号级状态（零跨插件导入，全部存于 Luker 持久化的 extension_settings.workbench_simple）：
//   1. 按角色卡记住方案：每张卡一份 4 模块设置快照，切卡时自动切换；未绑定的卡使用全局配置；
//   2. 设置向导是否已完成；
//   3. 全新账号首次加载默认套用「长剧情防遗忘」（判定严格：加载时这些设置键一个都不存在才算新账号）。
//
// 与 extension_settings.workbench 分开存放：workbench 由 app.saveSettings 整体覆写，放在一起会被旧快照冲掉；
// 也不进入设置快照备份（config-backups 只认白名单键），还原旧备份不会抹掉卡片绑定。

import { i18n } from '../i18n.js';
import { applySimplePresetBundle, isSdActive, persistAndNotify } from '../simple-presets.js';
import {
    ALL_MODULE_SETTING_PATHS,
    applySettingCapture,
    captureSettingPaths,
    syncModuleDomControls,
} from './setting-paths.js';

export const SIMPLE_STATE_KEY = 'workbench_simple';
export const DEFAULT_BUNDLE_ID = 'long-story-memory';
const GLOBAL_OWNER = 'global';
let sessionProbe = null;

/** 卡片快照只含奶人版会切换的开关与档位；不含自定义记忆结构（它有自己的按卡覆写机制）。 */
export const CARD_PROFILE_PATHS = Object.freeze(ALL_MODULE_SETTING_PATHS.filter(p => p !== 'ext:memory_graph.nodeTypeSchema'));

/**
 * 判定「全新账号」时检查的设置键：工作台自身 + 记忆图 / 联网搜索 / 编排 + 记忆标签过滤。
 * 任何一个在加载时已存在就不是新账号。画图的 `sd` 键随 Luker 默认 settings.json 一起下发（新账号也有），
 * 不能作为判据；而上面这些内置扩展只要加载过一次就会把默认值写盘，因此判定足够严格。
 */
export const FRESH_ACCOUNT_PROBE_KEYS = Object.freeze([
    'workbench',
    'luker_workbench',
    SIMPLE_STATE_KEY,
    'memory_graph',
    'memory_lens',
    'search_tools',
    'orchestrator',
]);

function isPlainObject(v) {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function readSimpleState(ctx) {
    const raw = ctx?.extensionSettings?.[SIMPLE_STATE_KEY];
    return isPlainObject(raw) ? raw : {};
}

function ensureSimpleState(ctx) {
    if (!ctx?.extensionSettings || typeof ctx.extensionSettings !== 'object') return null;
    if (!isPlainObject(ctx.extensionSettings[SIMPLE_STATE_KEY])) {
        ctx.extensionSettings[SIMPLE_STATE_KEY] = {};
    }
    const st = ctx.extensionSettings[SIMPLE_STATE_KEY];
    if (!isPlainObject(st.cardProfiles)) st.cardProfiles = {};
    return st;
}

function saveState(ctx) {
    ctx?.saveSettingsDebounced?.();
}

// ---------------------------------------------------------------------------
// 1. 按角色卡记住方案
// ---------------------------------------------------------------------------

/** 当前单人角色卡的头像文件名（群聊或未选卡返回空串）。 */
export function currentCardAvatar(ctx) {
    if (!ctx || ctx.groupId) return '';
    const ch = Array.isArray(ctx.characters) ? ctx.characters[ctx.characterId] : null;
    return String(ch?.avatar || '').trim();
}

export function currentCardName(ctx) {
    if (!ctx || ctx.groupId) return '';
    const ch = Array.isArray(ctx.characters) ? ctx.characters[ctx.characterId] : null;
    return String(ch?.name || '').trim();
}

export function isCardBound(ctx, avatar = currentCardAvatar(ctx)) {
    if (!avatar) return false;
    const profiles = readSimpleState(ctx).cardProfiles;
    return isPlainObject(profiles) && isPlainObject(profiles[avatar]?.capture);
}

function activeOwner(ctx) {
    const owner = readSimpleState(ctx).activeOwner;
    return typeof owner === 'string' && owner ? owner : GLOBAL_OWNER;
}

function captureProfile(ctx) {
    return captureSettingPaths(ctx, CARD_PROFILE_PATHS);
}

function sameCapture(a, b) {
    return JSON.stringify(a || null) === JSON.stringify(b || null);
}

function currentCardHasOwnOrchMode(ctx) {
    const avatar = currentCardAvatar(ctx);
    if (!avatar) return false;
    try {
        const orchApi = ctx?.getExtensionApi?.('orchestrator');
        if (typeof orchApi?.getCharacterSavedExecutionModeByAvatar === 'function') {
            return Boolean(orchApi.getCharacterSavedExecutionModeByAvatar(avatar));
        }
    } catch { /* ignore */ }
    const ch = Array.isArray(ctx?.characters) ? ctx.characters[ctx.characterId] : null;
    const chOrch = ch?.data?.extensions?.orchestrator;
    return Boolean(chOrch && typeof chOrch === 'object' && chOrch.executionMode);
}

/** 把当前生效的设置记到当前归属方（全局或某张已绑定的卡）。只有内容变化才写盘。 */
function stashLiveIntoOwner(ctx, st, owner) {
    const live = captureProfile(ctx);
    if (owner === GLOBAL_OWNER) {
        // 未绑定但自带编排模式的角色卡会临时覆写全局 executionMode：回存全局时保留原全局 executionMode 防污染其他卡
        if (currentCardHasOwnOrchMode(ctx) && st.globalProfile?.capture?.['ext:orchestrator.executionMode']) {
            live['ext:orchestrator.executionMode'] = st.globalProfile.capture['ext:orchestrator.executionMode'];
        }
        if (!sameCapture(st.globalProfile?.capture, live)) {
            st.globalProfile = { capture: live, savedAt: Date.now() };
            return true;
        }
        return false;
    }
    if (isPlainObject(st.cardProfiles?.[owner]) && !sameCapture(st.cardProfiles[owner].capture, live)) {
        st.cardProfiles[owner] = { ...st.cardProfiles[owner], capture: live, savedAt: Date.now() };
        return true;
    }
    return false;
}

/** 备份还原后同步当前归属方与全局快照，防止切卡或取消记住时把刚还原的配置弹回旧全局。 */
export function syncCardProfileAfterBackupRestore(ctx) {
    const st0 = readSimpleState(ctx);
    const hasAnyBinding = isPlainObject(st0.cardProfiles) && Object.keys(st0.cardProfiles).length > 0;
    const owner = activeOwner(ctx);
    if (!hasAnyBinding && owner === GLOBAL_OWNER && !isPlainObject(st0.globalProfile)) return false;
    const st = ensureSimpleState(ctx);
    if (!st) return false;
    const live = captureProfile(ctx);
    const now = Date.now();
    st.globalProfile = { capture: live, savedAt: now };
    if (owner !== GLOBAL_OWNER && isPlainObject(st.cardProfiles[owner])) {
        st.cardProfiles[owner] = { ...st.cardProfiles[owner], capture: live, savedAt: now };
    }
    saveState(ctx);
    return true;
}

function applyCapture(ctx, capture, registry) {
    const written = applySettingCapture(ctx, capture);
    if (written > 0) {
        syncModuleDomControls(ctx);
        persistAndNotify(ctx, registry, { emitOrchChanged: true });
    }
    return written;
}

/** 为当前角色卡记住当前方案（当前生效设置即成为这张卡的配置）。 */
export function bindCurrentCard(ctx, registry = null) {
    const avatar = currentCardAvatar(ctx);
    const st = ensureSimpleState(ctx);
    if (!avatar || !st) return false;
    const owner = activeOwner(ctx);
    if (owner === GLOBAL_OWNER && !isPlainObject(st.globalProfile?.capture)) {
        // 首次绑定时留存一份全局基线；若已有全局快照则不拿刚为这张卡调好的配置覆写全局
        stashLiveIntoOwner(ctx, st, GLOBAL_OWNER);
    }
    st.cardProfiles[avatar] = {
        name: currentCardName(ctx),
        capture: captureProfile(ctx),
        savedAt: Date.now(),
    };
    st.activeOwner = avatar;
    saveState(ctx);
    registry?.notify?.();
    return true;
}

/** 取消当前卡的记忆，并切回全局配置。 */
export function unbindCurrentCard(ctx, registry = null) {
    const avatar = currentCardAvatar(ctx);
    const st = ensureSimpleState(ctx);
    if (!avatar || !st || !isPlainObject(st.cardProfiles[avatar])) return false;
    delete st.cardProfiles[avatar];
    st.activeOwner = GLOBAL_OWNER;
    if (isPlainObject(st.globalProfile?.capture)) {
        applyCapture(ctx, st.globalProfile.capture, registry);
    }
    saveState(ctx);
    registry?.notify?.();
    return true;
}

/**
 * 角色卡切换时调用：先把当前设置存回原归属方，再切到新卡记住的配置（未绑定则用全局配置）。
 * 只写奶人版登记过的路径，绝不触碰编排的 chatOverrides 或按卡预设绑定。
 * @returns {{ switched: false } | { switched: true, to: 'card' | 'global', name: string }}
 */
export function syncCardProfileOnSwitch(ctx, registry = null) {
    const st0 = readSimpleState(ctx);
    const hasAnyBinding = isPlainObject(st0.cardProfiles) && Object.keys(st0.cardProfiles).length > 0;
    const owner = activeOwner(ctx);
    if (!hasAnyBinding && owner === GLOBAL_OWNER) return { switched: false };

    const st = ensureSimpleState(ctx);
    if (!st) return { switched: false };
    const avatar = currentCardAvatar(ctx);
    const target = avatar && isPlainObject(st.cardProfiles[avatar]?.capture) ? avatar : GLOBAL_OWNER;
    if (target === owner) return { switched: false };

    stashLiveIntoOwner(ctx, st, owner);
    const capture = target === GLOBAL_OWNER ? st.globalProfile?.capture : st.cardProfiles[target].capture;
    st.activeOwner = target;
    if (isPlainObject(capture)) {
        applyCapture(ctx, capture, registry);
    }
    saveState(ctx);
    return {
        switched: true,
        to: target === GLOBAL_OWNER ? 'global' : 'card',
        name: target === GLOBAL_OWNER ? '' : String(st.cardProfiles[target]?.name || currentCardName(ctx)),
    };
}

// ---------------------------------------------------------------------------
// 2. 设置向导
// ---------------------------------------------------------------------------

export function isWizardDone(ctx) {
    return readSimpleState(ctx).wizardDone === true;
}

export function markWizardDone(ctx) {
    const st = ensureSimpleState(ctx);
    if (!st || st.wizardDone === true) return false;
    st.wizardDone = true;
    saveState(ctx);
    return true;
}

// ---------------------------------------------------------------------------
// 3. 新账号默认方案
// ---------------------------------------------------------------------------

/**
 * 在扩展初始化（写入各自默认值）之前调用：记录加载时有哪些老账号设置特征已存在。
 * 只要设置尚未水合（`settingsReady === false`）、7 个核心键任一存在、或已有非空连接/禁用扩展/已激活画图/已有正则，均判定为老账号绝不覆盖。
 * @returns {{ fresh: boolean, presentKeys: string[] }}
 */
export function probeFreshAccount(extensionSettings, { remember = false, settingsReady = true } = {}) {
    if (settingsReady === false) {
        const probe = { fresh: false, presentKeys: ['settings-not-ready'] };
        if (remember) sessionProbe = probe;
        return probe;
    }
    const ext = isPlainObject(extensionSettings) ? extensionSettings : null;
    const presentKeys = ext
        ? FRESH_ACCOUNT_PROBE_KEYS.filter(k => Object.hasOwn(ext, k) && ext[k] !== undefined && ext[k] !== null)
        : [];
    if (ext) {
        const cm = ext.connectionManager;
        if (isPlainObject(cm) && (
            (Array.isArray(cm.profiles) && cm.profiles.length > 0)
            || Boolean(String(cm.selectedProfile || '').trim())
            || Boolean(String(cm.auxiliaryProfile || '').trim())
        )) {
            presentKeys.push('connectionManager');
        }
        if (Array.isArray(ext.disabledExtensions) && ext.disabledExtensions.length > 0) {
            presentKeys.push('disabledExtensions');
        }
        if (
            isSdActive(ext)
            || ext.sd?.illustration?.initialized === true
            || (Array.isArray(ext.sd?.generationPresets?.presets) && ext.sd.generationPresets.presets.length > 0)
        ) {
            presentKeys.push('sd');
        }
        if (Array.isArray(ext.regex) && ext.regex.length > 0) {
            presentKeys.push('regex');
        }
    }
    const probe = { fresh: Boolean(ext) && presentKeys.length === 0, presentKeys };
    if (remember) sessionProbe = probe;
    return probe;
}

/** 本次页面加载取样得到的新账号判定（未取样时为 null）。 */
export function getSessionFreshProbe() {
    return sessionProbe;
}

/**
 * 全新账号首次加载时套用默认方案。已有任何设置的账号一律不动。
 * @returns {boolean} 是否套用了默认方案
 */
export function seedDefaultBundleIfFresh(ctx, probe, registry = null) {
    if (!probe || probe.fresh !== true) return false;
    if (!ctx?.extensionSettings) return false;
    const disabled = ctx.extensionSettings.disabledExtensions;
    if (Array.isArray(disabled) && disabled.includes('memory-graph')) return false;
    const st0 = readSimpleState(ctx);
    if (st0.seeded) return false;
    const applied = applySimplePresetBundle(DEFAULT_BUNDLE_ID, ctx, registry);
    const st = ensureSimpleState(ctx);
    st.seeded = { bundleId: applied ? DEFAULT_BUNDLE_ID : '', at: Date.now() };
    saveState(ctx);
    if (applied) {
        console.info(`[workbench] ${i18n('New account: applied the recommended setup')}`);
    }
    return Boolean(applied);
}
