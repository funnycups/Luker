// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 工作台「历史设置备份与快照还原」核心引擎。
// 支持：
//   1. 手动一键备份当前工作台与各功能配置（每个扩展在 registerSettings 声明的 hooks.backup 决定备份哪些内容）；
//   2. 套用预制方案、导入预设包或执行「问问」修改前自动静默留档（按内容指纹去重）；
//   3. 跨页面刷新永久保留，随时一键原地无损还原（保留本地密钥与私有地址及对象引用不断裂，还原前自动生成保护点）；
//   4. 导出 / 导入标准备份 JSON 文件（物理剥离一切凭据、私有地址、单聊覆写、本地连接标识与原型链污染键，并执行白名单校验）。
// 本文件不知道任何扩展的设置键：各扩展的段落（section）由其 hooks.backup 导出、校验、还原。

import { i18n, i18nFormat } from '../i18n.js';
import { resolveText } from '../../../lens-shared/settings-schema/core.js';
import {
    hasPrototypePollution,
    isPlainObject,
    replacePlainObjectInPlace,
    safeRawClone,
    sanitizeClone,
} from '../../../lens-shared/model/settings-backup.js';
import { createPresetRefCollector, remapPresetRef, sanitizeFeaturePresetRef } from '../../../lens-shared/model/preset-refs.js';
import {
    SIMPLE_PRESET_BUNDLES,
    describeCustomCombo,
    matchSimplePresetBundle,
    persistAndNotify,
} from '../simple-presets.js';
import { setFunctionCalling } from './modules.js';
import { syncCardProfileAfterBackupRestore } from './simple-state.js';
import { defaultRegistry } from '../registry.js';
import {
    buildFeaturePresetsMapSync,
    hydrateFeaturePresetsFromContext,
    installBundledFeaturePresets,
    isApplicableFeaturePresetRef,
    validateFeaturePresetsMap,
} from '../presets/feature-preset-bundle.js';

export const BACKUP_STORAGE_KEY = 'workbench.configBackups.v1';
export const BACKUP_FILE_FORMAT = 'luker-workbench-backup';
export const BACKUP_SCHEMA_VERSION = 1;

const MAX_MANUAL_BACKUPS = 20;
const MAX_AUTO_BACKUPS = 12;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** 工作台中独立维护的自定义预设包存储键，不随设置快照互相覆盖。 */
const WORKBENCH_EXCLUDED_KEYS = new Set(['customPresetPacks', 'activeCustomPacks', 'customPacks']);
const WORKBENCH_SECTION = 'workbench';

const ALLOWED_PAYLOAD_TOP_KEYS = new Set(['extensions', 'bindings', 'chatCompletion', 'auxiliaryPreset', 'featurePresets']);

const VALID_UI_MODES = new Set(['simple', 'advanced']);
const VALID_ENTRY_MODES = new Set(['topbar', 'pill', 'menu']);

/** 已注册并声明了 hooks.backup 的扩展。 */
function backupDefs(registry = null) {
    return (registry || defaultRegistry).getSettingsDefs({ withHook: 'backup' });
}

function pickSections(def, extensions) {
    const out = {};
    for (const key of def.hooks.backup.sections) {
        if (isPlainObject(extensions?.[key])) out[key] = extensions[key];
    }
    return out;
}

/**
 * 校验并规范化快照载荷：限制顶层与扩展键白名单，校验关键枚举与基础类型。
 * `strict = true` 用于外部文件导入，遇到未知键或非法枚举直接抛错拒绝。
 */
function validateAndNormalizePayload(rawPayload, { strict = false, stripLocalBindings = false, registry = null } = {}) {
    if (!isPlainObject(rawPayload) || hasPrototypePollution(rawPayload)) {
        throw new Error(i18n('Invalid backup data'));
    }
    if (strict) {
        for (const topKey of Object.keys(rawPayload)) {
            if (!ALLOWED_PAYLOAD_TOP_KEYS.has(topKey)) {
                throw new Error(i18n('Invalid backup data'));
            }
        }
    }
    if (!isPlainObject(rawPayload.extensions)) {
        throw new Error(i18n('Invalid backup data'));
    }
    if (strict) {
        for (const extVal of Object.values(rawPayload.extensions)) {
            if (!isPlainObject(extVal)) throw new Error(i18n('Invalid backup data'));
        }
    }

    const cloneOpts = { stripLocalBindings };
    const cleanExt = {};

    for (const def of backupDefs(registry)) {
        const raw = pickSections(def, rawPayload.extensions);
        const sanitized = {};
        for (const [key, value] of Object.entries(raw)) sanitized[key] = sanitizeClone(value, 0, cloneOpts) || {};
        let cleaned;
        try {
            cleaned = def.hooks.backup.normalize(sanitized, { strict, stripLocalBindings }) || {};
        } catch (err) {
            if (strict) throw new Error(i18n('Invalid backup data'));
            console.warn(`[workbench] ${def.id}: backup normalize failed`, err);
            continue;
        }
        for (const key of def.hooks.backup.sections) {
            if (isPlainObject(cleaned[key])) cleanExt[key] = cleaned[key];
        }
    }

    if (rawPayload.extensions.workbench !== undefined) {
        const wbSrc = rawPayload.extensions.workbench;
        if (!isPlainObject(wbSrc)) {
            if (strict) throw new Error(i18n('Invalid backup data'));
        } else {
            const wb = sanitizeClone(wbSrc, 0, cloneOpts) || {};
            for (const exKey of WORKBENCH_EXCLUDED_KEYS) {
                delete wb[exKey];
            }
            if (stripLocalBindings) {
                if (isPlainObject(wb.ai)) {
                    const cleanAiPresets = {};
                    for (const [slotKey, slotVal] of Object.entries(wb.ai)) {
                        if (!isPlainObject(slotVal)) continue;
                        const presetRef = sanitizeFeaturePresetRef(slotVal.preset);
                        if (presetRef) cleanAiPresets[slotKey] = { preset: presetRef };
                    }
                    if (Object.keys(cleanAiPresets).length > 0) {
                        wb.ai = cleanAiPresets;
                    } else {
                        delete wb.ai;
                    }
                } else {
                    delete wb.ai;
                }
            }
            if (wb.uiMode !== undefined && !VALID_UI_MODES.has(wb.uiMode)) {
                if (strict) throw new Error(i18n('Invalid backup data'));
                delete wb.uiMode;
            }
            if (wb.entryMode !== undefined && !VALID_ENTRY_MODES.has(wb.entryMode)) {
                if (strict) throw new Error(i18n('Invalid backup data'));
                delete wb.entryMode;
            }
            cleanExt.workbench = wb;
        }
    }

    const out = { extensions: cleanExt };

    if (!stripLocalBindings && rawPayload.bindings !== undefined) {
        if (!isPlainObject(rawPayload.bindings)) {
            if (strict) throw new Error(i18n('Invalid backup data'));
        } else {
            const b = rawPayload.bindings;
            for (const bKey of ['selectedProfile', 'auxiliaryProfile', 'auxiliaryPreset']) {
                if (b[bKey] !== undefined && (typeof b[bKey] !== 'string' || b[bKey].length > 200)) {
                    if (strict) throw new Error(i18n('Invalid backup data'));
                }
            }
            out.bindings = {
                selectedProfile: typeof b.selectedProfile === 'string' ? b.selectedProfile.slice(0, 200) : '',
                auxiliaryProfile: typeof b.auxiliaryProfile === 'string' ? b.auxiliaryProfile.slice(0, 200) : '',
                auxiliaryPreset: typeof b.auxiliaryPreset === 'string' ? b.auxiliaryPreset.slice(0, 200) : '',
            };
        }
    }

    if (rawPayload.auxiliaryPreset !== undefined) {
        const auxPre = sanitizeFeaturePresetRef(rawPayload.auxiliaryPreset);
        if (auxPre) out.auxiliaryPreset = auxPre;
    }

    if (rawPayload.featurePresets !== undefined && rawPayload.featurePresets !== null) {
        const fpCheck = validateFeaturePresetsMap(rawPayload.featurePresets);
        if (!fpCheck.ok) {
            if (strict) throw new Error(i18n('Invalid backup data'));
        } else if (fpCheck.count > 0) {
            out.featurePresets = fpCheck.map;
        }
    }

    if (rawPayload.chatCompletion !== undefined) {
        if (!isPlainObject(rawPayload.chatCompletion)) {
            if (strict) throw new Error(i18n('Invalid backup data'));
            out.chatCompletion = { function_calling: false };
        } else {
            const cc = rawPayload.chatCompletion;
            if (cc.function_calling !== undefined && typeof cc.function_calling !== 'boolean') {
                if (strict) throw new Error(i18n('Invalid backup data'));
            }
            out.chatCompletion = {
                function_calling: Boolean(cc.function_calling),
            };
        }
    } else {
        out.chatCompletion = { function_calling: false };
    }

    return out;
}

function stableSortKeys(value) {
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(stableSortKeys);
    const out = {};
    for (const key of Object.keys(value).sort()) {
        if (value[key] !== undefined) {
            out[key] = stableSortKeys(value[key]);
        }
    }
    return out;
}

function hashText(text) {
    let h = 0x811c9dc5;
    const s = String(text ?? '');
    for (let i = 0; i < s.length; i++) {
        h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
    }
    return (h >>> 0).toString(36);
}

/** 计算配置快照的内容指纹，用于去重与判断「当前一致」。 */
export function computeSnapshotFingerprint(payload) {
    if (!isPlainObject(payload)) return '';
    return hashText(JSON.stringify(stableSortKeys(payload)));
}

function connectionState(ctx) {
    try {
        return ctx?.getExtensionApi?.('connection-manager')?.getState?.() || null;
    } catch {
        return null;
    }
}

/** 从宿主上下文提取安全、与还原严格对称的配置快照载荷。 */
export function captureConfigPayload(ctx, registry = null) {
    const ext = ctx?.extensionSettings && typeof ctx.extensionSettings === 'object'
        ? ctx.extensionSettings
        : {};
    const chatCfg = ctx?.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object'
        ? ctx.chatCompletionSettings
        : {};

    const extensions = {};
    for (const def of backupDefs(registry)) {
        let sections = {};
        try {
            sections = def.hooks.backup.export(def.store) || {};
        } catch (err) {
            console.warn(`[workbench] ${def.id}: backup export failed`, err);
            continue;
        }
        for (const key of def.hooks.backup.sections) {
            if (isPlainObject(sections[key])) extensions[key] = sanitizeClone(sections[key]) || {};
        }
    }

    if (isPlainObject(ext.workbench)) {
        const wb = sanitizeClone(ext.workbench) || {};
        for (const exKey of WORKBENCH_EXCLUDED_KEYS) {
            delete wb[exKey];
        }
        if (wb.uiMode !== undefined && !VALID_UI_MODES.has(wb.uiMode)) {
            delete wb.uiMode;
        }
        if (wb.entryMode !== undefined && !VALID_ENTRY_MODES.has(wb.entryMode)) {
            delete wb.entryMode;
        }
        extensions[WORKBENCH_SECTION] = wb;
    }

    const cm = connectionState(ctx) || {};
    const bindings = {
        selectedProfile: String(cm.selectedProfileId || ''),
        auxiliaryProfile: String(cm.auxiliaryProfile || ''),
        auxiliaryPreset: String(cm.auxiliaryPreset || ''),
    };

    const chatCompletion = {
        function_calling: Boolean(chatCfg.function_calling),
    };

    return {
        extensions,
        bindings,
        chatCompletion,
    };
}

/**
 * 从备份载荷生成摘要标签（离线：只看载荷，不碰当前设置）。
 * 每个扩展用 hooks.backup.summary(sections) 说明这份数据里自己是否开启。
 */
export function buildSnapshotSummaryTags(payload, registry = null) {
    if (!isPlainObject(payload)) return [];
    const ext = isPlainObject(payload.extensions) ? payload.extensions : {};
    const tags = [];
    for (const def of backupDefs(registry)) {
        if (typeof def.hooks.backup.summary !== 'function') continue;
        try {
            const res = def.hooks.backup.summary(pickSections(def, ext));
            if (res?.enabled) tags.push(resolveText(res.label) || resolveText(def.quickTiers?.label || def.title));
        } catch { /* ignore faulty summary */ }
    }
    if (!tags.length) tags.push(i18n('Pure Chat'));
    const auxName = String(payload.bindings?.auxiliaryProfile || '').trim();
    if (auxName) tags.push(i18nFormat('Helper: ${0}', auxName));
    const fpCount = isPlainObject(payload.featurePresets) ? Object.keys(payload.featurePresets).length : 0;
    if (fpCount > 0) tags.push(i18nFormat('${0} feature preset(s) bundled', fpCount));
    return [...new Set(tags)].slice(0, 5);
}

/** 当前生效设置对应的方案标签（用于备份时记录「这份备份是什么方案」）。 */
function liveBundleLabel(ctx, registry = null) {
    const bundleId = matchSimplePresetBundle(ctx, registry);
    const hit = bundleId ? SIMPLE_PRESET_BUNDLES.find(b => b.id === bundleId) : null;
    if (hit) return hit.title();
    return describeCustomCombo(ctx, registry) || i18n('Custom setup');
}

function formatDefaultBackupTitle(label, kind = 'manual') {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const summaryLabel = label || i18n('Custom setup');
    return kind === 'auto'
        ? i18nFormat('Auto backup · ${0}', summaryLabel)
        : `${stamp} · ${summaryLabel}`;
}

function formatExportFilename(title = '', now = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const slug = String(title || '')
        .trim()
        .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 24);
    return slug ? `luker-backup-${stamp}-${slug}.json` : `luker-backup-${stamp}.json`;
}

function remapBackupPayloadPresetRefsInPlace(snapExt, nameMap, registry = null) {
    if (!isPlainObject(snapExt) || !isPlainObject(nameMap) || Object.keys(nameMap).length === 0) return;
    const remap = (name) => remapPresetRef(name, nameMap);
    for (const def of backupDefs(registry)) {
        if (typeof def.hooks.backup.remapPresetRefs !== 'function') continue;
        try {
            def.hooks.backup.remapPresetRefs(pickSections(def, snapExt), remap);
        } catch (err) {
            console.warn(`[workbench] ${def.id}: remapPresetRefs failed`, err);
        }
    }
    if (isPlainObject(snapExt.workbench?.ai)) {
        for (const slotVal of Object.values(snapExt.workbench.ai)) {
            if (isPlainObject(slotVal) && typeof slotVal.preset === 'string' && slotVal.preset.trim()) {
                slotVal.preset = remap(slotVal.preset);
            }
        }
    }
}

/** 从备份载荷采集所有引用的自定义 OpenAI 功能预设名（各扩展 hooks.backup.presetRefs + 工作台与辅助模型自己的）。 */
export function collectBackupPresetRefs(payload, registry = null) {
    if (!isPlainObject(payload)) return [];
    const ext = isPlainObject(payload.extensions) ? payload.extensions : {};
    const list = [];
    const add = createPresetRefCollector(list);
    add(payload.auxiliaryPreset);
    add(payload.bindings?.auxiliaryPreset);
    for (const def of backupDefs(registry)) {
        if (typeof def.hooks.backup.presetRefs !== 'function') continue;
        try {
            for (const name of def.hooks.backup.presetRefs(pickSections(def, ext)) || []) add(name);
        } catch { /* ignore */ }
    }
    if (isPlainObject(ext.workbench?.ai)) {
        for (const slotVal of Object.values(ext.workbench.ai)) {
            if (isPlainObject(slotVal)) add(slotVal.preset);
        }
    }
    return list;
}

/**
 * 将配置快照安全原地写回宿主上下文，保留本机敏感字段与扩展对象引用，同步原生控件并触发全局刷新。
 */
export async function applyConfigPayload(ctx, payload, { registry = null } = {}) {
    if (!ctx || typeof ctx !== 'object' || !isPlainObject(payload)) {
        throw new Error(i18n('Invalid backup data'));
    }
    const normalized = validateAndNormalizePayload(payload, { strict: false, registry });

    // 先将随包附带的 Luker 功能预设安全写入 OpenAI 预设库（严格 select: false 绝不切主聊天预设，撞名自动避让）
    const presetInstall = await installBundledFeaturePresets(ctx, normalized.featurePresets);
    const nameMap = presetInstall.nameMap;

    if (!ctx.extensionSettings || typeof ctx.extensionSettings !== 'object') {
        ctx.extensionSettings = {};
    }
    const ext = ctx.extensionSettings;
    const snapExt = normalized.extensions;
    remapBackupPayloadPresetRefsInPlace(snapExt, nameMap, registry);
    const isExternalSharePayload = !isPlainObject(normalized.bindings);

    for (const def of backupDefs(registry)) {
        const sections = pickSections(def, snapExt);
        try {
            await def.hooks.backup.import(def.store, sections, {
                preserveLocalBindings: isExternalSharePayload,
                isApplicablePresetRef: (name) => isApplicableFeaturePresetRef(ctx, name),
            });
        } catch (err) {
            console.warn(`[workbench] ${def.id}: backup import failed`, err);
            throw new Error(i18nFormat('Could not restore "${0}": ${1}', resolveText(def.title), String(err?.message || err)));
        }
    }

    if (isPlainObject(snapExt.workbench)) {
        const preservedPacks = ext.workbench?.customPresetPacks;
        const preservedActive = ext.workbench?.activeCustomPacks;
        const preservedLegacy = ext.workbench?.customPacks;
        const preservedAi = (isExternalSharePayload || snapExt.workbench.ai === undefined) && isPlainObject(ext.workbench?.ai)
            ? safeRawClone(ext.workbench.ai)
            : null;
        const wbTarget = isPlainObject(ext.workbench) ? ext.workbench : {};
        replacePlainObjectInPlace(wbTarget, sanitizeClone(snapExt.workbench) || {});
        if (Array.isArray(preservedPacks)) wbTarget.customPresetPacks = preservedPacks;
        if (isPlainObject(preservedActive)) wbTarget.activeCustomPacks = preservedActive;
        if (Array.isArray(preservedLegacy)) wbTarget.customPacks = preservedLegacy;
        if (preservedAi) {
            // 外部导入合并功能预设名时，绝不覆盖本机已绑定的 connection 连接名
            if (isExternalSharePayload && isPlainObject(snapExt.workbench.ai)) {
                for (const [slotKey, slotVal] of Object.entries(snapExt.workbench.ai)) {
                    if (!isPlainObject(slotVal)) continue;
                    const presetRef = sanitizeFeaturePresetRef(slotVal.preset);
                    if (presetRef && isApplicableFeaturePresetRef(ctx, presetRef)) {
                        preservedAi[slotKey] = isPlainObject(preservedAi[slotKey]) ? preservedAi[slotKey] : {};
                        preservedAi[slotKey].preset = presetRef;
                    }
                }
            }
            wbTarget.ai = preservedAi;
        }
        ext.workbench = wbTarget;

        const reg = registry || defaultRegistry;
        if (VALID_UI_MODES.has(ext.workbench.uiMode)) {
            reg.setUiMode?.(ext.workbench.uiMode, ctx);
        }
        if (VALID_ENTRY_MODES.has(ext.workbench.entryMode)) {
            reg.setEntryMode?.(ext.workbench.entryMode, ctx);
        }
    }

    // 仅在目标 API 连接真实存在于当前 profiles 列表（或为空串执行解绑）时恢复指派，绝不写入悬空引用
    const cmApi = ctx.getExtensionApi?.('connection-manager');
    if (isPlainObject(normalized.bindings) && cmApi) {
        const state = cmApi.getState?.() || {};
        const profiles = Array.isArray(state.profiles) ? state.profiles : [];
        const hasId = (id) => !id || profiles.some(p => String(p?.id || '') === id);
        const hasName = (name) => !name || profiles.some(p => String(p?.name || '') === name);
        const auxProfile = String(normalized.bindings.auxiliaryProfile || '');
        const auxPreset = String(normalized.bindings.auxiliaryPreset || '');
        if (hasName(auxProfile) && typeof cmApi.setAuxiliaryConfig === 'function') {
            await cmApi.setAuxiliaryConfig({ profileName: auxProfile, presetName: auxPreset });
        }
        const mainId = String(normalized.bindings.selectedProfile || '');
        if (hasId(mainId) && typeof cmApi.selectMainProfile === 'function') {
            await cmApi.selectMainProfile(mainId);
        }
    } else if (normalized.auxiliaryPreset && cmApi) {
        const mappedAuxPreset = remapPresetRef(normalized.auxiliaryPreset, nameMap);
        if (isApplicableFeaturePresetRef(ctx, mappedAuxPreset) && typeof cmApi.setAuxiliaryConfig === 'function') {
            await cmApi.setAuxiliaryConfig({ presetName: mappedAuxPreset });
        }
    }

    if (isPlainObject(normalized.chatCompletion) && typeof normalized.chatCompletion.function_calling === 'boolean') {
        setFunctionCalling(ctx, normalized.chatCompletion.function_calling);
    }

    // 与按角色卡记住方案保持一致，避免切卡或取消记住时把刚还原的快照弹回旧全局
    syncCardProfileAfterBackupRestore(ctx, registry);
    persistAndNotify(ctx, registry);
}

/**
 * 裁剪手动/自动备份上限；若提供 `pinnedId`（如正在被还原的第 12 条最旧自动备份），
 * 确保其不会被刚插入的「还原前留档」挤出列表。
 */
function pruneBackupList(entries, pinnedId = '') {
    const manuals = [];
    const autos = [];
    let pinnedEntry = null;
    for (const item of entries) {
        if (!item || !isPlainObject(item.payload)) continue;
        if (pinnedId && item.id === pinnedId) {
            pinnedEntry = item;
        }
        if (item.kind === 'auto') {
            if (autos.length < MAX_AUTO_BACKUPS) autos.push(item);
        } else if (manuals.length < MAX_MANUAL_BACKUPS) {
            manuals.push(item);
        }
    }
    if (pinnedEntry) {
        if (pinnedEntry.kind === 'auto' && !autos.some(e => e.id === pinnedEntry.id)) {
            if (autos.length >= MAX_AUTO_BACKUPS && autos.length > 0) {
                autos[autos.length - 1] = pinnedEntry;
            } else {
                autos.push(pinnedEntry);
            }
        } else if (pinnedEntry.kind !== 'auto' && !manuals.some(e => e.id === pinnedEntry.id)) {
            if (manuals.length >= MAX_MANUAL_BACKUPS && manuals.length > 0) {
                manuals[manuals.length - 1] = pinnedEntry;
            } else {
                manuals.push(pinnedEntry);
            }
        }
    }
    return [...manuals, ...autos].sort((a, b) => Number(b.at || 0) - Number(a.at || 0));
}

function isQuotaExceededError(err) {
    if (!err) return false;
    if (err.code === 22 || err.code === 1014) return true;
    const combined = `${err.name || ''} ${err.message || ''}`;
    return /QuotaExceeded|NS_ERROR_DOM_QUOTA_REACHED|quota/i.test(combined);
}

/** 校验导入的外部备份 JSON 文本（严格白名单与枚举校验）。 */
export function parseBackupJson(rawText, registry = null) {
    const str = typeof rawText === 'string' ? rawText.trim() : '';
    if (!str) {
        throw new Error(i18n('Backup file is empty'));
    }
    if (str.length > MAX_FILE_BYTES) {
        throw new Error(i18n('Backup file exceeds maximum size limit'));
    }
    let parsed;
    try {
        parsed = JSON.parse(str);
    } catch {
        throw new Error(i18n('Backup file is not valid JSON'));
    }
    if (!isPlainObject(parsed) || hasPrototypePollution(parsed)) {
        throw new Error(i18n('Invalid backup data'));
    }
    if (parsed.format !== BACKUP_FILE_FORMAT || Number(parsed.schemaVersion) !== BACKUP_SCHEMA_VERSION) {
        throw new Error(i18n('Unsupported backup file format'));
    }
    const cleanPayload = validateAndNormalizePayload(parsed.payload, { strict: true, registry });
    return {
        title: String(parsed.title || '').trim().slice(0, 60) || formatDefaultBackupTitle(buildSnapshotSummaryTags(cleanPayload, registry)[0], 'manual'),
        note: String(parsed.note || '').trim().slice(0, 120),
        at: Number.isFinite(Number(parsed.exportedAt)) ? Number(parsed.exportedAt) : Date.now(),
        payload: cleanPayload,
    };
}

/**
 * 创建绑定到当前账号本地存储的历史设置备份管理器。
 */
export function createConfigBackupStore(storage = null, {
    getContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null,
    registry = null,
} = {}) {
    const listeners = new Set();
    let entries = [];
    let restoring = false;

    const loadFromStorage = () => {
        const raw = storage?.getItem?.(BACKUP_STORAGE_KEY);
        if (!raw) return;
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && !hasPrototypePollution(parsed)) {
                const validItems = [];
                for (const item of parsed) {
                    if (!isPlainObject(item) || !isPlainObject(item.payload)) continue;
                    try {
                        const cleanPayload = validateAndNormalizePayload(item.payload, { strict: false, registry });
                        validItems.push({
                            ...item,
                            kind: item.kind === 'auto' ? 'auto' : 'manual',
                            title: String(item.title || '').slice(0, 60),
                            note: String(item.note || '').slice(0, 120),
                            payload: cleanPayload,
                            fingerprint: computeSnapshotFingerprint(cleanPayload),
                        });
                    } catch { /* skip malformed historical entry */ }
                }
                entries = pruneBackupList(validItems);
            }
        } catch (err) {
            console.warn('[workbench/config-backups] failed to parse stored backups:', err);
        }
    };
    loadFromStorage();

    const notify = () => {
        for (const fn of [...listeners]) {
            try { fn(); } catch (err) { console.error('[workbench/config-backups] listener error:', err); }
        }
    };

    const commitEntries = (candidateEntries, { pinnedId = '', protectNewId = '', throwOnStorageError = false } = {}) => {
        const prevEntries = entries;
        let working = pruneBackupList(candidateEntries, pinnedId);

        if (typeof storage?.setItem === 'function') {
            let saved = false;
            let lastErr = null;
            while (!saved) {
                try {
                    storage.setItem(BACKUP_STORAGE_KEY, JSON.stringify(working));
                    saved = true;
                } catch (err) {
                    lastErr = err;
                    if (!isQuotaExceededError(err)) break;
                    // 配额超限时优先淘汰最旧的非锁定自动备份重试写盘
                    let evictIdx = -1;
                    for (let i = working.length - 1; i >= 0; i--) {
                        const candidate = working[i];
                        if (
                            candidate.kind === 'auto'
                            && candidate.id !== pinnedId
                            && candidate.id !== protectNewId
                        ) {
                            evictIdx = i;
                            break;
                        }
                    }
                    if (evictIdx === -1) break;
                    working = working.filter((_, idx) => idx !== evictIdx);
                }
            }
            if (!saved) {
                entries = prevEntries;
                console.warn('[workbench/config-backups] failed to save backups:', lastErr);
                if (throwOnStorageError) {
                    throw new Error(i18n('Browser storage is full — delete old backups and try again'));
                }
                return false;
            }
        }

        entries = working;
        notify();
        return true;
    };

    function currentFingerprint(ctx = getContext()) {
        if (!ctx) return '';
        return computeSnapshotFingerprint(captureConfigPayload(ctx, registry));
    }

    function createBackup({
        title = '',
        note = '',
        kind = 'manual',
        reason = '',
        pinnedId = '',
        throwOnStorageError = kind !== 'auto',
    } = {}, ctx = getContext()) {
        if (!ctx) throw new Error(i18n('Luker context is unavailable'));
        const payload = captureConfigPayload(ctx, registry);
        const fingerprint = computeSnapshotFingerprint(payload);
        const cleanKind = kind === 'auto' ? 'auto' : 'manual';
        const bundleLabel = liveBundleLabel(ctx, registry);
        const resolvedTitle = String(title || '').trim().slice(0, 60) || formatDefaultBackupTitle(bundleLabel, cleanKind);
        const resolvedNote = String(note || reason || '').trim().slice(0, 120);
        const entry = {
            id: `bk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            kind: cleanKind,
            title: resolvedTitle,
            note: resolvedNote,
            at: Date.now(),
            fingerprint,
            bundleLabel,
            payload,
        };
        const ok = commitEntries([entry, ...entries], {
            pinnedId,
            protectNewId: entry.id,
            throwOnStorageError,
        });
        return ok ? entry : null;
    }

    /**
     * 在套用预设或自动修改前静默创建保护快照。
     * 若当前指纹与最新一条备份完全一致，则直接复用不重复刷屏。
     */
    function ensureAutoBackup({ reason = '' } = {}, ctx = getContext()) {
        if (!ctx) return null;
        const payload = captureConfigPayload(ctx, registry);
        const fp = computeSnapshotFingerprint(payload);
        if (!fp) return null;
        if (entries.length > 0 && entries[0].fingerprint === fp) {
            return entries[0];
        }
        return createBackup({ kind: 'auto', reason, throwOnStorageError: false }, ctx);
    }

    async function restore(id, ctx = getContext()) {
        if (restoring) {
            throw new Error(i18n('Another backup restore is already in progress'));
        }
        const target = entries.find(e => e.id === id);
        if (!target) throw new Error(i18n('Backup entry not found'));
        if (!ctx) throw new Error(i18n('Luker context is unavailable'));

        restoring = true;
        try {
            // 若当前配置尚未存在于任何备份中，先自动留存保护点，同时锁定 target.id 防止被上限淘汰挤出
            const curFp = currentFingerprint(ctx);
            if (curFp && curFp !== target.fingerprint && !entries.some(e => e.fingerprint === curFp)) {
                createBackup({
                    kind: 'auto',
                    title: i18n('Auto backup · Before restore'),
                    reason: i18nFormat('Saved automatically before restoring "${0}"', target.title),
                    pinnedId: target.id,
                    throwOnStorageError: false,
                }, ctx);
            }

            await applyConfigPayload(ctx, target.payload, { registry });

            // 若还原的是不含本机连接绑定的外部导入分享包，还原后对齐当前本机快照指纹以保持「当前一致」状态准确
            if (!isPlainObject(target.payload.bindings)) {
                const syncedPayload = captureConfigPayload(ctx, registry);
                const syncedFp = computeSnapshotFingerprint(syncedPayload);
                entries = entries.map(e => (e.id === target.id
                    ? { ...e, payload: syncedPayload, fingerprint: syncedFp }
                    : e));
                commitEntries(entries, { pinnedId: target.id, throwOnStorageError: false });
            } else {
                notify();
            }
            return entries.find(e => e.id === target.id) || target;
        } finally {
            restoring = false;
        }
    }

    function remove(id) {
        const next = entries.filter(e => e.id !== id);
        if (next.length !== entries.length) {
            commitEntries(next, { throwOnStorageError: false });
            return true;
        }
        return false;
    }

    /**
     * 导出标准备份 JSON（同步版）。默认 `redactBindings = true` 面向外部分享，剥离所有本机 API 连接名称与 Profile ID，
     * 同时自动附带后台功能实际引用的自定义 OpenAI 预设（已清洗连接与密钥字段，绝不带主聊天预设）。
     */
    function exportJson(id, { redactBindings = true, preloadedFeaturePresets = null } = {}, ctx = getContext()) {
        const target = entries.find(e => e.id === id);
        if (!target) throw new Error(i18n('Backup entry not found'));
        const stripBindings = redactBindings !== false;
        const exportedPayload = validateAndNormalizePayload(target.payload, {
            strict: false,
            registry,
            stripLocalBindings: stripBindings,
        });
        if (stripBindings) {
            const auxPresetRef = sanitizeFeaturePresetRef(
                target.payload?.bindings?.auxiliaryPreset || target.payload?.auxiliaryPreset,
            );
            if (auxPresetRef) {
                exportedPayload.auxiliaryPreset = auxPresetRef;
            }
        }
        const refNames = collectBackupPresetRefs(exportedPayload, registry);
        const existingBundled = isPlainObject(target.payload?.featurePresets) ? target.payload.featurePresets : null;
        const mergedPreloaded = existingBundled || preloadedFeaturePresets
            ? { ...(existingBundled || {}), ...(isPlainObject(preloadedFeaturePresets) ? preloadedFeaturePresets : {}) }
            : null;
        const bundledPresets = buildFeaturePresetsMapSync(ctx, refNames, mergedPreloaded);
        if (Object.keys(bundledPresets).length > 0) {
            exportedPayload.featurePresets = bundledPresets;
        }
        const doc = {
            format: BACKUP_FILE_FORMAT,
            schemaVersion: BACKUP_SCHEMA_VERSION,
            title: target.title,
            note: target.note || '',
            exportedAt: Date.now(),
            payload: exportedPayload,
        };
        return {
            entry: target,
            filename: formatExportFilename(target.title),
            json: `${JSON.stringify(doc, null, 2)}\n`,
        };
    }

    /**
     * 异步导出标准备份 JSON：先按需水合所有被引用的自定义 OpenAI 功能预设（避开 Luker 2.9+ 未水合空壳），再执行导出。
     */
    async function exportJsonAsync(id, { redactBindings = true } = {}, ctx = getContext()) {
        const target = entries.find(e => e.id === id);
        if (!target) throw new Error(i18n('Backup entry not found'));
        const refNames = collectBackupPresetRefs(target.payload, registry);
        const preloadedFeaturePresets = refNames.length > 0 && ctx
            ? await hydrateFeaturePresetsFromContext(ctx, refNames)
            : null;
        return exportJson(id, { redactBindings, preloadedFeaturePresets }, ctx);
    }

    async function importJson(rawText, { applyImmediately = false } = {}, ctx = getContext()) {
        const parsed = parseBackupJson(rawText, registry);
        const fingerprint = computeSnapshotFingerprint(parsed.payload);
        const entry = {
            id: `bk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            kind: 'manual',
            title: parsed.title,
            note: parsed.note || i18n('Imported from backup file'),
            at: Date.now(),
            fingerprint,
            payload: parsed.payload,
        };
        commitEntries([entry, ...entries], {
            protectNewId: entry.id,
            throwOnStorageError: true,
        });
        if (applyImmediately && ctx) {
            return await restore(entry.id, ctx);
        }
        return entry;
    }

    function list() {
        const curFp = currentFingerprint();
        return entries.map(e => ({
            id: e.id,
            kind: e.kind,
            title: e.title,
            note: e.note || '',
            at: e.at,
            fingerprint: e.fingerprint,
            isCurrent: Boolean(curFp && e.fingerprint === curFp),
            tags: [...new Set([...(e.bundleLabel ? [e.bundleLabel] : []), ...buildSnapshotSummaryTags(e.payload, registry)])].slice(0, 5),
        }));
    }

    return {
        list,
        count: () => entries.length,
        currentFingerprint,
        createManual: (opts = {}, ctx = getContext()) => createBackup({ ...opts, kind: 'manual', throwOnStorageError: true }, ctx),
        ensureAutoBackup,
        restore,
        remove,
        exportJson,
        exportJsonAsync,
        importJson,
        subscribe(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
    };
}
