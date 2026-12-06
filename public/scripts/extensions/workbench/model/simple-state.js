// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 奶人版账号级状态（全部存于工作台自己的 extension_settings.workbench_simple）：
//   1. 按角色卡记住方案：每张卡一份各功能档位快照（由各扩展 quickTiers.capture 提供），切卡时自动切换；
//   2. 设置向导是否已完成；
//   3. 全新账号首次加载默认套用「长剧情防遗忘」。
//
// 新账号判定分两步：
//   - 取样（activate 钩子里同步执行）：工作台 loading_order 为 0，最先激活，此时任何扩展都还没写默认值。
//     这里只拷贝一份启动时的 extension_settings 快照，不解读其他扩展的键；
//   - 判定（APP_READY）：工作台自己的键、禁用扩展列表、核心的连接配置与全局正则，
//     再加上每个已注册扩展的 hooks.wasConfiguredAtStartup(readStartup)（由扩展自己读自己的启动快照）。
//
// 与 extension_settings.workbench 分开存放：workbench 由 app.saveSettings 整体覆写，放在一起会被旧快照冲掉；
// 也不进入设置快照备份，还原旧备份不会抹掉卡片绑定。

import { i18n } from '../i18n.js';
import {
    applyCaptureIfChanged,
    captureModules,
    isModuleCapture,
} from './modules.js';
import { applySimplePresetBundle, persistAndNotify } from '../simple-presets.js';
import { defaultRegistry } from '../registry.js';

export const SIMPLE_STATE_KEY = 'workbench_simple';
export const DEFAULT_BUNDLE_ID = 'long-story-memory';
const GLOBAL_OWNER = 'global';
let sessionProbe = null;

/** 工作台自己的设置键：任何一个在启动时已存在就不是新账号。 */
export const WORKBENCH_OWN_KEYS = Object.freeze(['workbench', 'luker_workbench', SIMPLE_STATE_KEY]);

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

/** 快照有效：必须是当前「功能:字段」格式；旧格式视为无快照，下次切换时重新记录。 */
function validCapture(entry) {
    return isPlainObject(entry?.capture) && isModuleCapture(entry.capture) ? entry.capture : null;
}

export function isCardBound(ctx, avatar = currentCardAvatar(ctx)) {
    if (!avatar) return false;
    const profiles = readSimpleState(ctx).cardProfiles;
    return isPlainObject(profiles) && isPlainObject(profiles[avatar]);
}

function activeOwner(ctx) {
    const owner = readSimpleState(ctx).activeOwner;
    return typeof owner === 'string' && owner ? owner : GLOBAL_OWNER;
}

function captureProfile(ctx, registry, owner = 'global', previous = null) {
    return captureModules(ctx, { owner, previous, registry });
}

function sameCapture(a, b) {
    return JSON.stringify(a || null) === JSON.stringify(b || null);
}

/** 把当前生效的设置记到当前归属方（全局或某张已绑定的卡）。只有内容变化才写盘。 */
function stashLiveIntoOwner(ctx, st, owner, registry) {
    if (owner === GLOBAL_OWNER) {
        const live = captureProfile(ctx, registry, 'global', validCapture(st.globalProfile));
        if (!sameCapture(st.globalProfile?.capture, live)) {
            st.globalProfile = { capture: live, savedAt: Date.now() };
            return true;
        }
        return false;
    }
    if (isPlainObject(st.cardProfiles?.[owner])) {
        const live = captureProfile(ctx, registry, 'card', validCapture(st.cardProfiles[owner]));
        if (!sameCapture(st.cardProfiles[owner].capture, live)) {
            st.cardProfiles[owner] = { ...st.cardProfiles[owner], capture: live, savedAt: Date.now() };
            return true;
        }
    }
    return false;
}

/** 备份还原后同步当前归属方与全局快照，防止切卡或取消记住时把刚还原的配置弹回旧全局。 */
export function syncCardProfileAfterBackupRestore(ctx, registry = null) {
    const st0 = readSimpleState(ctx);
    const hasAnyBinding = isPlainObject(st0.cardProfiles) && Object.keys(st0.cardProfiles).length > 0;
    const owner = activeOwner(ctx);
    if (!hasAnyBinding && owner === GLOBAL_OWNER && !isPlainObject(st0.globalProfile)) return false;
    const st = ensureSimpleState(ctx);
    if (!st) return false;
    const live = captureProfile(ctx, registry);
    const now = Date.now();
    st.globalProfile = { capture: live, savedAt: now };
    if (owner !== GLOBAL_OWNER && isPlainObject(st.cardProfiles[owner])) {
        st.cardProfiles[owner] = { ...st.cardProfiles[owner], capture: live, savedAt: now };
    }
    saveState(ctx);
    return true;
}

async function applyStoredCapture(ctx, capture, registry) {
    const written = await applyCaptureIfChanged(ctx, capture, registry);
    if (written > 0) persistAndNotify(ctx, registry);
    return written;
}

/** 为当前角色卡记住当前方案（当前生效设置即成为这张卡的配置）。 */
export function bindCurrentCard(ctx, registry = null) {
    const avatar = currentCardAvatar(ctx);
    const st = ensureSimpleState(ctx);
    if (!avatar || !st) return false;
    const owner = activeOwner(ctx);
    if (owner === GLOBAL_OWNER && !validCapture(st.globalProfile)) {
        // 首次绑定时留存一份全局基线；若已有全局快照则不拿刚为这张卡调好的配置覆写全局
        stashLiveIntoOwner(ctx, st, GLOBAL_OWNER, registry);
    }
    st.cardProfiles[avatar] = {
        name: currentCardName(ctx),
        capture: captureProfile(ctx, registry, 'card'),
        savedAt: Date.now(),
    };
    st.activeOwner = avatar;
    saveState(ctx);
    (registry || defaultRegistry).notify?.();
    return true;
}

/** 取消当前卡的记忆，并切回全局配置。 */
export async function unbindCurrentCard(ctx, registry = null) {
    const avatar = currentCardAvatar(ctx);
    const st = ensureSimpleState(ctx);
    if (!avatar || !st || !isPlainObject(st.cardProfiles[avatar])) return false;
    delete st.cardProfiles[avatar];
    st.activeOwner = GLOBAL_OWNER;
    const globalCapture = validCapture(st.globalProfile);
    if (globalCapture) await applyStoredCapture(ctx, globalCapture, registry);
    saveState(ctx);
    (registry || defaultRegistry).notify?.();
    return true;
}

/**
 * 角色卡切换时调用：先把当前设置存回原归属方，再切到新卡记住的配置（未绑定则用全局配置）。
 * 只经由各扩展声明的 capture / restore 读写，绝不触碰编排的单聊覆写或按卡预设绑定。
 * @returns {Promise<{ switched: false } | { switched: true, to: 'card' | 'global', name: string }>}
 */
export async function syncCardProfileOnSwitch(ctx, registry = null) {
    const st0 = readSimpleState(ctx);
    const hasAnyBinding = isPlainObject(st0.cardProfiles) && Object.keys(st0.cardProfiles).length > 0;
    const owner = activeOwner(ctx);
    if (!hasAnyBinding && owner === GLOBAL_OWNER) return { switched: false };

    const st = ensureSimpleState(ctx);
    if (!st) return { switched: false };
    const avatar = currentCardAvatar(ctx);
    const target = avatar && isPlainObject(st.cardProfiles[avatar]) ? avatar : GLOBAL_OWNER;
    if (target === owner) return { switched: false };

    stashLiveIntoOwner(ctx, st, owner, registry);
    const capture = target === GLOBAL_OWNER ? validCapture(st.globalProfile) : validCapture(st.cardProfiles[target]);
    st.activeOwner = target;
    if (capture) {
        await applyStoredCapture(ctx, capture, registry);
    } else if (target !== GLOBAL_OWNER) {
        // 旧格式或缺失的卡片快照：以当前生效设置重新记录，保持绑定
        st.cardProfiles[target] = { ...st.cardProfiles[target], capture: captureProfile(ctx, registry, 'card'), savedAt: Date.now() };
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

function cloneJson(value) {
    try {
        return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    } catch {
        return undefined;
    }
}

/**
 * 第一步：启动取样。必须在任何扩展写入默认值之前同步调用（工作台 activate 钩子的第一行）。
 * 只做拷贝，不解读其他扩展的键。设置尚未水合（settingsReady === false）时直接判定为老账号。
 * @returns {{ ready: boolean, fresh: boolean | null, presentKeys: string[], snapshot: object | null }}
 */
export function probeFreshAccount(extensionSettings, { remember = false, settingsReady = true } = {}) {
    let probe;
    if (settingsReady === false || !isPlainObject(extensionSettings)) {
        probe = { ready: false, fresh: false, presentKeys: [settingsReady === false ? 'settings-not-ready' : 'no-settings'], snapshot: null };
    } else {
        const presentKeys = WORKBENCH_OWN_KEYS.filter(k => extensionSettings[k] !== undefined && extensionSettings[k] !== null);
        if (Array.isArray(extensionSettings.disabledExtensions) && extensionSettings.disabledExtensions.length > 0) {
            presentKeys.push('disabledExtensions');
        }
        probe = {
            ready: true,
            fresh: presentKeys.length === 0 ? null : false,
            presentKeys,
            snapshot: cloneJson(extensionSettings) || {},
        };
    }
    if (remember) sessionProbe = probe;
    return probe;
}

/** 本次页面加载取样得到的结果（未取样时为 null）。 */
export function getSessionFreshProbe() {
    return sessionProbe;
}

/**
 * 第二步：判定。在 APP_READY 时调用，此时各扩展已注册声明。
 * 扩展通过 `hooks.wasConfiguredAtStartup(readStartup)` 读取自己键在启动时的值（深拷贝）。
 * @returns {{ fresh: boolean, presentKeys: string[] }}
 */
export function evaluateFreshAccount(probe, ctx, registry = null) {
    if (!probe || probe.ready !== true) return { fresh: false, presentKeys: probe?.presentKeys || ['not-sampled'] };
    const presentKeys = [...probe.presentKeys];
    const snapshot = probe.snapshot || {};
    const readStartup = (key) => cloneJson(snapshot[String(key)]);
    for (const def of (registry || defaultRegistry).getSettingsDefs({ withHook: 'wasConfiguredAtStartup' })) {
        try {
            if (def.hooks.wasConfiguredAtStartup(readStartup)) presentKeys.push(def.id);
        } catch (err) {
            console.warn(`[workbench] ${def.id}: wasConfiguredAtStartup failed`, err);
            presentKeys.push(def.id);
        }
    }
    try {
        if ((ctx?.connectionProfiles?.list?.() || []).length > 0) presentKeys.push('connection-profiles');
    } catch { /* ignore */ }
    try {
        const types = ctx?.regex?.SCRIPT_TYPES;
        const globalScripts = ctx?.regex?.getScriptsByType?.(types?.GLOBAL ?? 0) || [];
        if (globalScripts.length > 0) presentKeys.push('regex');
    } catch { /* ignore */ }
    return { fresh: presentKeys.length === 0, presentKeys };
}

/**
 * 全新账号首次加载时套用默认方案。已有任何设置的账号一律不动。
 * @returns {Promise<boolean>} 是否套用了默认方案
 */
export async function seedDefaultBundleIfFresh(ctx, probe, registry = null) {
    if (!probe || probe.ready !== true) return false;
    if (!ctx?.extensionSettings) return false;
    const verdict = evaluateFreshAccount(probe, ctx, registry);
    probe.fresh = verdict.fresh;
    probe.presentKeys = verdict.presentKeys;
    if (!verdict.fresh) return false;
    const st0 = readSimpleState(ctx);
    if (st0.seeded) return false;
    const applied = await applySimplePresetBundle(DEFAULT_BUNDLE_ID, ctx, registry);
    const st = ensureSimpleState(ctx);
    st.seeded = { bundleId: applied ? DEFAULT_BUNDLE_ID : '', at: Date.now() };
    saveState(ctx);
    if (applied) {
        console.info(`[workbench] ${i18n('New account: applied the recommended setup')}`);
    }
    return Boolean(applied);
}
