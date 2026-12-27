import { promises as fsPromises } from 'node:fs';
import writeFileAtomic from 'write-file-atomic';

import { RESERVED_LEDGER_PREFIX } from '../../turn-ledger.js';
import { getSettings, loadOrInitializeSettings, saveSettings } from '../../../settings/service.js';
import { getNamedDocRepo } from '../../../storage/index.js';
import { isGitMetadataSegment, resolvePathWithinParent } from '../../../util.js';
import {
    readBoundPresetSnapshot,
    readCharacterCardSnapshot,
    writeBoundPresetDirect,
    writeCharLoreDirect,
    writeCharacterCardDirect,
} from './character-mount.js';
import {
    readGlobalPresetSnapshot,
    writeGlobalPresetDirect,
} from './preset-mount.js';
import {
    cachedVfsRead,
    cloneJson,
    encodeResourceSeg,
    formatJson,
    isPlainObject,
    makeDirStat,
    makeDirent,
    makeFileStat,
    normalizeVfsOwner,
    parseJsonWrite,
    recordVfsMutation,
    stripJsonSuffix,
    vfsError,
    withVfsPersistentWrite,
} from '../path-utils.js';

const GLOBAL_STATE_BUCKET = 'globalStates';
const QUICK_REPLIES_BUCKET = 'quickReplies';
const MOVING_UI_BUCKET = 'movingUI';

const GENERATION_TOP_LEVEL_KEYS = Object.freeze([
    'amount_gen',
    'max_context',
    'swipes',
    'textgenerationwebui_settings',
    'kai_settings',
    'nai_settings',
    'horde_settings',
]);

function readWorldInfoScalarSlice(settings) {
    const raw = isPlainObject(settings.world_info_settings) ? settings.world_info_settings : {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
        if (k === 'world_info') continue;
        out[k] = cloneJson(v);
    }
    return out;
}

function readTagsSlice(settings) {
    return {
        tags: Array.isArray(settings.tags) ? cloneJson(settings.tags) : [],
        tag_map: isPlainObject(settings.tag_map) ? cloneJson(settings.tag_map) : {},
    };
}

function readPersonaSlice(settings) {
    const pu = isPlainObject(settings.power_user) ? settings.power_user : {};
    return {
        user_avatar: typeof settings.user_avatar === 'string' ? settings.user_avatar : '',
        personas: isPlainObject(pu.personas) ? cloneJson(pu.personas) : {},
        persona_descriptions: isPlainObject(pu.persona_descriptions) ? cloneJson(pu.persona_descriptions) : {},
        default_persona: pu.default_persona ?? null,
    };
}

function readGenerationSlice(settings) {
    const out = {};
    for (const key of GENERATION_TOP_LEVEL_KEYS) {
        if (Object.prototype.hasOwnProperty.call(settings, key)) {
            out[key] = cloneJson(settings[key]);
        }
    }
    return out;
}

function isReservedLedgerNamespace(ns) {
    return typeof ns === 'string' && ns.startsWith(RESERVED_LEDGER_PREFIX);
}

function jsonEqual(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

async function readSettingsDoc(owner) {
    return (await getSettings(owner)) || {};
}

function readConnectionsSlice(settings) {
    return {
        main_api: settings.main_api ?? 'openai',
        connectionManager: isPlainObject(settings.extension_settings?.connectionManager)
            ? cloneJson(settings.extension_settings.connectionManager)
            : {},
        workbench: isPlainObject(settings.extension_settings?.workbench)
            ? cloneJson(settings.extension_settings.workbench)
            : {},
    };
}

function readRegexAllowlist(settings) {
    return {
        character_allowed_regex: Array.isArray(settings.extension_settings?.character_allowed_regex)
            ? cloneJson(settings.extension_settings.character_allowed_regex)
            : [],
        preset_allowed_regex: isPlainObject(settings.extension_settings?.preset_allowed_regex)
            ? cloneJson(settings.extension_settings.preset_allowed_regex)
            : {},
    };
}

function readGlobalVariablesSlice(settings) {
    const raw = settings?.extension_settings?.variables?.global;
    return isPlainObject(raw) ? cloneJson(raw) : {};
}

export function readGlobalWorldSelectSlice(settings) {
    const modern = settings?.world_info_settings?.world_info?.globalSelect;
    if (Array.isArray(modern)) {
        return cloneJson(modern);
    }
    const legacy = settings?.world_info?.globalSelect;
    return Array.isArray(legacy) ? cloneJson(legacy) : [];
}

async function updateSettingsSection(ctx, { resourceId, path, label, domain, target, readSlice, applySlice, nextValue, skipLedger = false, skipGate = false }) {
    await ctx.beforeSettingsWrite?.();
    const prevSettings = await readSettingsDoc(ctx.owner);
    const beforeSnapshot = { existed: true, kind: 'json', value: cloneJson(readSlice(prevSettings)) };

    await withVfsPersistentWrite(ctx.owner, async () => {
        const live = cloneJson((await loadOrInitializeSettings(ctx.owner, { syncGate: false })) || {});
        applySlice(live, cloneJson(nextValue));
        await saveSettings(ctx.owner, live, { syncGate: false });
    }, { skipGate });

    const nextSettings = await readSettingsDoc(ctx.owner);
    const afterSnapshot = { existed: true, kind: 'json', value: cloneJson(readSlice(nextSettings)) };
    await recordVfsMutation(ctx, {
        resourceId,
        path,
        label,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: { domain, target, action: 'write' },
        skipLedger,
    });
}

// ────────────────────────── Settings Direct Helpers (used by mount & revert) ──────────────────────────

export async function readSettingsSliceSnapshot(owner, sliceName) {
    const settings = await readSettingsDoc(owner);
    switch (sliceName) {
        case 'power_user':
            return { existed: true, kind: 'json', value: cloneJson(settings.power_user || {}) };
        case 'chat_completion':
            return { existed: true, kind: 'json', value: cloneJson(settings.oai_settings || {}) };
        case 'connections':
            return { existed: true, kind: 'json', value: readConnectionsSlice(settings) };
        case 'main_api':
            return { existed: true, kind: 'json', value: { main_api: settings.main_api ?? 'openai' } };
        case 'global_variables':
            return { existed: true, kind: 'json', value: readGlobalVariablesSlice(settings) };
        case 'regex_allowlist':
            return { existed: true, kind: 'json', value: readRegexAllowlist(settings) };
        case 'regex_global':
            return { existed: true, kind: 'json', value: cloneJson(Array.isArray(settings.extension_settings?.regex) ? settings.extension_settings.regex : []) };
        case 'world_info_global_select':
            return { existed: true, kind: 'json', value: readGlobalWorldSelectSlice(settings) };
        case 'world_info':
            return { existed: true, kind: 'json', value: readWorldInfoScalarSlice(settings) };
        case 'tags':
            return { existed: true, kind: 'json', value: readTagsSlice(settings) };
        case 'persona':
            return { existed: true, kind: 'json', value: readPersonaSlice(settings) };
        case 'user_avatar':
            return { existed: true, kind: 'json', value: { user_avatar: typeof settings.user_avatar === 'string' ? settings.user_avatar : '' } };
        case 'generation':
            return { existed: true, kind: 'json', value: readGenerationSlice(settings) };
        default:
            return { existed: false, kind: 'json', value: null };
    }
}

async function writePersonaDecomposed(ctx, nextValue, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(nextValue)) {
        throw vfsError('EINVAL', 'persona.json must be a JSON object');
    }
    await ctx.beforeSettingsWrite?.();
    const prevSettings = await readSettingsDoc(ctx.owner);
    const prevUserAvatar = typeof prevSettings.user_avatar === 'string' ? prevSettings.user_avatar : '';
    const prevPowerUser = isPlainObject(prevSettings.power_user) ? cloneJson(prevSettings.power_user) : {};

    await withVfsPersistentWrite(ctx.owner, async () => {
        const live = cloneJson((await loadOrInitializeSettings(ctx.owner, { syncGate: false })) || {});
        if (typeof nextValue.user_avatar === 'string') {
            live.user_avatar = nextValue.user_avatar;
        }
        if (!isPlainObject(live.power_user)) live.power_user = {};
        if (isPlainObject(nextValue.personas)) {
            live.power_user.personas = cloneJson(nextValue.personas);
        }
        if (isPlainObject(nextValue.persona_descriptions)) {
            live.power_user.persona_descriptions = cloneJson(nextValue.persona_descriptions);
        }
        if (Object.prototype.hasOwnProperty.call(nextValue, 'default_persona')) {
            live.power_user.default_persona = nextValue.default_persona ?? null;
        }
        await saveSettings(ctx.owner, live, { syncGate: false });
    }, { skipGate });

    const afterSettings = await readSettingsDoc(ctx.owner);
    const afterUserAvatar = typeof afterSettings.user_avatar === 'string' ? afterSettings.user_avatar : '';
    const afterPowerUser = isPlainObject(afterSettings.power_user) ? cloneJson(afterSettings.power_user) : {};

    if (afterUserAvatar !== prevUserAvatar) {
        await recordVfsMutation(ctx, {
            resourceId: 'settings:user_avatar',
            path: '/settings/persona.json',
            label: 'Active User Persona Avatar',
            kind: 'json',
            beforeSnapshot: { existed: true, kind: 'json', value: { user_avatar: prevUserAvatar } },
            afterSnapshot: { existed: true, kind: 'json', value: { user_avatar: afterUserAvatar } },
            event: { domain: 'settings', target: 'persona', action: 'write' },
            skipLedger,
        });
    }
    if (!jsonEqual(prevPowerUser, afterPowerUser)) {
        await recordVfsMutation(ctx, {
            resourceId: 'settings:power_user',
            path: '/settings/power_user.json',
            label: 'Power User Settings',
            kind: 'json',
            beforeSnapshot: { existed: true, kind: 'json', value: prevPowerUser },
            afterSnapshot: { existed: true, kind: 'json', value: afterPowerUser },
            event: { domain: 'settings', target: 'power_user', action: 'write' },
            skipLedger,
        });
    }
}

async function writeConnectionsDecomposed(ctx, nextValue, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(nextValue)) {
        throw vfsError('EINVAL', 'connections.json must be a JSON object');
    }
    await ctx.beforeSettingsWrite?.();
    const prevSettings = await readSettingsDoc(ctx.owner);
    const prevMainApi = prevSettings.main_api ?? 'openai';
    const hadConnMgr = isPlainObject(prevSettings.extension_settings)
        && Object.prototype.hasOwnProperty.call(prevSettings.extension_settings, 'connectionManager');
    const prevConnMgr = hadConnMgr ? cloneJson(prevSettings.extension_settings.connectionManager) : null;
    const hadWorkbench = isPlainObject(prevSettings.extension_settings)
        && Object.prototype.hasOwnProperty.call(prevSettings.extension_settings, 'workbench');
    const prevWorkbench = hadWorkbench ? cloneJson(prevSettings.extension_settings.workbench) : null;

    await withVfsPersistentWrite(ctx.owner, async () => {
        const live = cloneJson((await loadOrInitializeSettings(ctx.owner, { syncGate: false })) || {});
        if (typeof nextValue.main_api === 'string') {
            live.main_api = nextValue.main_api;
        }
        if (!isPlainObject(live.extension_settings)) live.extension_settings = {};
        if (isPlainObject(nextValue.connectionManager)) {
            live.extension_settings.connectionManager = cloneJson(nextValue.connectionManager);
        }
        if (isPlainObject(nextValue.workbench)) {
            live.extension_settings.workbench = cloneJson(nextValue.workbench);
        }
        await saveSettings(ctx.owner, live, { syncGate: false });
    }, { skipGate });

    const afterSettings = await readSettingsDoc(ctx.owner);
    const afterMainApi = afterSettings.main_api ?? 'openai';
    if (afterMainApi !== prevMainApi) {
        await recordVfsMutation(ctx, {
            resourceId: 'settings:main_api',
            path: '/settings/connections.json',
            label: 'Main API Selection',
            kind: 'json',
            beforeSnapshot: { existed: true, kind: 'json', value: { main_api: prevMainApi } },
            afterSnapshot: { existed: true, kind: 'json', value: { main_api: afterMainApi } },
            event: { domain: 'settings', target: 'main_api', action: 'write' },
            skipLedger,
        });
    }

    if (isPlainObject(nextValue.connectionManager)) {
        const afterConnMgr = cloneJson(afterSettings.extension_settings?.connectionManager);
        if (!hadConnMgr || !jsonEqual(prevConnMgr, afterConnMgr)) {
            await recordVfsMutation(ctx, {
                resourceId: 'ext_settings:connectionManager',
                path: '/settings/extensions/connectionManager.json',
                label: 'Extension Settings (connectionManager)',
                kind: 'json',
                beforeSnapshot: hadConnMgr
                    ? { existed: true, kind: 'json', value: prevConnMgr }
                    : { existed: false, kind: 'json', value: null },
                afterSnapshot: { existed: true, kind: 'json', value: afterConnMgr },
                event: { domain: 'ext_settings', target: 'connectionManager', action: hadConnMgr ? 'write' : 'create' },
                skipLedger,
            });
        }
    }

    if (isPlainObject(nextValue.workbench)) {
        const afterWorkbench = cloneJson(afterSettings.extension_settings?.workbench);
        if (!hadWorkbench || !jsonEqual(prevWorkbench, afterWorkbench)) {
            await recordVfsMutation(ctx, {
                resourceId: 'ext_settings:workbench',
                path: '/settings/extensions/workbench.json',
                label: 'Extension Settings (workbench)',
                kind: 'json',
                beforeSnapshot: hadWorkbench
                    ? { existed: true, kind: 'json', value: prevWorkbench }
                    : { existed: false, kind: 'json', value: null },
                afterSnapshot: { existed: true, kind: 'json', value: afterWorkbench },
                event: { domain: 'ext_settings', target: 'workbench', action: hadWorkbench ? 'write' : 'create' },
                skipLedger,
            });
        }
    }
}

async function writeRegexAllowlistDecomposed(ctx, nextValue, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(nextValue)) {
        throw vfsError('EINVAL', 'regex allowlist.json must be a JSON object');
    }
    await ctx.beforeSettingsWrite?.();
    const prevSettings = await readSettingsDoc(ctx.owner);
    const prevExt = isPlainObject(prevSettings.extension_settings) ? prevSettings.extension_settings : {};
    const hadChar = Object.prototype.hasOwnProperty.call(prevExt, 'character_allowed_regex');
    const prevChar = hadChar ? cloneJson(prevExt.character_allowed_regex) : null;
    const hadPreset = Object.prototype.hasOwnProperty.call(prevExt, 'preset_allowed_regex');
    const prevPreset = hadPreset ? cloneJson(prevExt.preset_allowed_regex) : null;

    const nextChar = Array.isArray(nextValue.character_allowed_regex) ? cloneJson(nextValue.character_allowed_regex) : [];
    const nextPreset = isPlainObject(nextValue.preset_allowed_regex) ? cloneJson(nextValue.preset_allowed_regex) : {};

    await withVfsPersistentWrite(ctx.owner, async () => {
        const live = cloneJson((await loadOrInitializeSettings(ctx.owner, { syncGate: false })) || {});
        if (!isPlainObject(live.extension_settings)) live.extension_settings = {};
        live.extension_settings.character_allowed_regex = nextChar;
        live.extension_settings.preset_allowed_regex = nextPreset;
        await saveSettings(ctx.owner, live, { syncGate: false });
    }, { skipGate });

    if (!hadChar || !jsonEqual(prevChar, nextChar)) {
        await recordVfsMutation(ctx, {
            resourceId: 'ext_settings:character_allowed_regex',
            path: '/settings/extensions/character_allowed_regex.json',
            label: 'Extension Settings (character_allowed_regex)',
            kind: 'json',
            beforeSnapshot: hadChar
                ? { existed: true, kind: 'json', value: prevChar }
                : { existed: false, kind: 'json', value: null },
            afterSnapshot: { existed: true, kind: 'json', value: nextChar },
            event: { domain: 'regex_allowlist', target: 'character_allowed_regex', action: 'write' },
            skipLedger,
        });
    }

    if (!hadPreset || !jsonEqual(prevPreset, nextPreset)) {
        await recordVfsMutation(ctx, {
            resourceId: 'ext_settings:preset_allowed_regex',
            path: '/settings/extensions/preset_allowed_regex.json',
            label: 'Extension Settings (preset_allowed_regex)',
            kind: 'json',
            beforeSnapshot: hadPreset
                ? { existed: true, kind: 'json', value: prevPreset }
                : { existed: false, kind: 'json', value: null },
            afterSnapshot: { existed: true, kind: 'json', value: nextPreset },
            event: { domain: 'regex_allowlist', target: 'preset_allowed_regex', action: 'write' },
            skipLedger,
        });
    }
}

export async function writeSettingsSliceDirect(ctx, sliceName, nextValue, { skipLedger = false, skipGate = false } = {}) {
    switch (sliceName) {
        case 'power_user':
            if (!isPlainObject(nextValue)) throw vfsError('EINVAL', 'power_user.json must be a JSON object');
            await updateSettingsSection(ctx, {
                resourceId: 'settings:power_user',
                path: '/settings/power_user.json',
                label: 'Power User Settings',
                domain: 'settings',
                target: 'power_user',
                readSlice: s => s.power_user || {},
                applySlice: (s, v) => { s.power_user = v; },
                nextValue,
                skipLedger,
                skipGate,
            });
            return;
        case 'chat_completion':
            if (!isPlainObject(nextValue)) throw vfsError('EINVAL', 'chat_completion.json must be a JSON object');
            await updateSettingsSection(ctx, {
                resourceId: 'settings:chat_completion',
                path: '/settings/chat_completion.json',
                label: 'Chat Completion Settings',
                domain: 'settings',
                target: 'oai_settings',
                readSlice: s => s.oai_settings || {},
                applySlice: (s, v) => { s.oai_settings = v; },
                nextValue,
                skipLedger,
                skipGate,
            });
            return;
        case 'connections':
            await writeConnectionsDecomposed(ctx, nextValue, { skipLedger, skipGate });
            return;
        case 'main_api':
            if (!isPlainObject(nextValue) || typeof nextValue.main_api !== 'string') {
                throw vfsError('EINVAL', 'main_api must be an object with string main_api');
            }
            await updateSettingsSection(ctx, {
                resourceId: 'settings:main_api',
                path: '/settings/connections.json',
                label: 'Main API Selection',
                domain: 'settings',
                target: 'main_api',
                readSlice: s => ({ main_api: s.main_api ?? 'openai' }),
                applySlice: (s, v) => { s.main_api = v.main_api; },
                nextValue,
                skipLedger,
                skipGate,
            });
            return;
        case 'global_variables':
            if (!isPlainObject(nextValue)) throw vfsError('EINVAL', 'global_variables.json must be a JSON object');
            await updateSettingsSection(ctx, {
                resourceId: 'settings:global_variables',
                path: '/settings/global_variables.json',
                label: 'Global Variables',
                domain: 'settings',
                target: 'extension_settings.variables.global',
                readSlice: readGlobalVariablesSlice,
                applySlice: (s, v) => {
                    if (!isPlainObject(s.extension_settings)) s.extension_settings = {};
                    if (!isPlainObject(s.extension_settings.variables)) s.extension_settings.variables = {};
                    s.extension_settings.variables.global = v;
                },
                nextValue,
                skipLedger,
                skipGate,
            });
            return;
        case 'regex_allowlist':
            await writeRegexAllowlistDecomposed(ctx, nextValue, { skipLedger, skipGate });
            return;
        case 'regex_global':
            if (!Array.isArray(nextValue)) throw vfsError('EINVAL', 'regex/global.json must be a JSON array');
            // Dual view shares canonical ResourceId ext_settings:regex with /settings/extensions/regex.json
            await writeExtensionSettingsDirect(ctx, 'regex', nextValue, {
                skipLedger,
                skipGate,
                eventDomain: 'regex:global',
            });
            return;
        case 'world_info_global_select':
            if (!Array.isArray(nextValue)) throw vfsError('EINVAL', 'world_info_global_select must be a JSON array');
            await updateSettingsSection(ctx, {
                resourceId: 'settings:world_info_global_select',
                path: '/settings/world_info_global_select.json',
                label: 'Global Worldbook Selection',
                domain: 'settings',
                target: 'world_info_global_select',
                readSlice: readGlobalWorldSelectSlice,
                applySlice: (s, v) => {
                    if (s.world_info_settings !== undefined && s.world_info_settings !== null) {
                        if (!isPlainObject(s.world_info_settings)) s.world_info_settings = {};
                        if (!isPlainObject(s.world_info_settings.world_info)) s.world_info_settings.world_info = {};
                        s.world_info_settings.world_info.globalSelect = v;
                        if (isPlainObject(s.world_info) && Object.prototype.hasOwnProperty.call(s.world_info, 'globalSelect')) {
                            delete s.world_info.globalSelect;
                        }
                    } else {
                        if (!isPlainObject(s.world_info)) s.world_info = {};
                        s.world_info.globalSelect = v;
                    }
                },
                nextValue,
                skipLedger,
                skipGate,
            });
            return;
        case 'world_info':
            if (!isPlainObject(nextValue)) throw vfsError('EINVAL', 'world_info.json must be a JSON object');
            await updateSettingsSection(ctx, {
                resourceId: 'settings:world_info',
                path: '/settings/world_info.json',
                label: 'World Info Settings',
                domain: 'settings',
                target: 'world_info_settings',
                readSlice: readWorldInfoScalarSlice,
                applySlice: (s, v) => {
                    const existingNested = isPlainObject(s.world_info_settings?.world_info)
                        ? cloneJson(s.world_info_settings.world_info)
                        : undefined;
                    const nextObj = {};
                    if (existingNested !== undefined) {
                        nextObj.world_info = existingNested;
                    }
                    for (const [k, val] of Object.entries(v)) {
                        if (k === 'world_info') continue;
                        nextObj[k] = val;
                    }
                    s.world_info_settings = nextObj;
                },
                nextValue,
                skipLedger,
                skipGate,
            });
            return;
        case 'tags':
            if (!isPlainObject(nextValue)) throw vfsError('EINVAL', 'tags.json must be a JSON object');
            await updateSettingsSection(ctx, {
                resourceId: 'settings:tags',
                path: '/settings/tags.json',
                label: 'Tags and Tag Map',
                domain: 'settings',
                target: 'tags',
                readSlice: readTagsSlice,
                applySlice: (s, v) => {
                    if (Array.isArray(v.tags)) s.tags = v.tags;
                    if (isPlainObject(v.tag_map)) s.tag_map = v.tag_map;
                },
                nextValue,
                skipLedger,
                skipGate,
            });
            return;
        case 'persona':
            await writePersonaDecomposed(ctx, nextValue, { skipLedger, skipGate });
            return;
        case 'user_avatar':
            if (!isPlainObject(nextValue) || typeof nextValue.user_avatar !== 'string') {
                throw vfsError('EINVAL', 'user_avatar must be { user_avatar: string }');
            }
            await updateSettingsSection(ctx, {
                resourceId: 'settings:user_avatar',
                path: '/settings/persona.json',
                label: 'Active User Persona Avatar',
                domain: 'settings',
                target: 'persona',
                readSlice: s => ({ user_avatar: typeof s.user_avatar === 'string' ? s.user_avatar : '' }),
                applySlice: (s, v) => { s.user_avatar = v.user_avatar; },
                nextValue,
                skipLedger,
                skipGate,
            });
            return;
        case 'generation':
            if (!isPlainObject(nextValue)) throw vfsError('EINVAL', 'generation.json must be a JSON object');
            await updateSettingsSection(ctx, {
                resourceId: 'settings:generation',
                path: '/settings/generation.json',
                label: 'Generation Settings',
                domain: 'settings',
                target: 'generation',
                readSlice: readGenerationSlice,
                applySlice: (s, v) => {
                    for (const key of GENERATION_TOP_LEVEL_KEYS) {
                        if (Object.prototype.hasOwnProperty.call(v, key)) {
                            s[key] = v[key];
                        }
                    }
                },
                nextValue,
                skipLedger,
                skipGate,
            });
            return;
        default:
            throw vfsError('ENOENT', `Unknown settings slice: ${sliceName}`);
    }
}

// ────────────────────────── Extension Settings ──────────────────────────

export async function readExtensionSettingsSnapshot(owner, extKey) {
    const settings = await readSettingsDoc(owner);
    const map = settings.extension_settings;
    if (!isPlainObject(map) || !Object.prototype.hasOwnProperty.call(map, extKey)) {
        return { existed: false, kind: 'json', value: null };
    }
    return { existed: true, kind: 'json', value: cloneJson(map[extKey]) };
}

export async function writeExtensionSettingsDirect(
    ctx,
    extKey,
    nextValue,
    { skipLedger = false, skipGate = false, eventDomain = 'ext_settings' } = {},
) {
    await ctx.beforeSettingsWrite?.();
    const beforeSnapshot = await readExtensionSettingsSnapshot(ctx.owner, extKey);
    await withVfsPersistentWrite(ctx.owner, async () => {
        const live = cloneJson((await loadOrInitializeSettings(ctx.owner, { syncGate: false })) || {});
        if (!isPlainObject(live.extension_settings)) live.extension_settings = {};
        live.extension_settings[extKey] = cloneJson(nextValue);
        await saveSettings(ctx.owner, live, { syncGate: false });
    }, { skipGate });
    const afterSnapshot = await readExtensionSettingsSnapshot(ctx.owner, extKey);
    await recordVfsMutation(ctx, {
        resourceId: `ext_settings:${encodeResourceSeg(extKey)}`,
        path: `/settings/extensions/${extKey}.json`,
        label: `Extension Settings (${extKey})`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: { domain: eventDomain, target: extKey, action: beforeSnapshot.existed ? 'write' : 'create' },
        skipLedger,
    });
}

export async function deleteExtensionSettingsDirect(ctx, extKey, { skipLedger = false, skipGate = false } = {}) {
    const beforeSnapshot = await readExtensionSettingsSnapshot(ctx.owner, extKey);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Extension settings not found: /settings/extensions/${extKey}.json`);
    }
    await ctx.beforeSettingsWrite?.();
    await withVfsPersistentWrite(ctx.owner, async () => {
        const live = cloneJson((await loadOrInitializeSettings(ctx.owner, { syncGate: false })) || {});
        if (isPlainObject(live.extension_settings)) {
            delete live.extension_settings[extKey];
        }
        await saveSettings(ctx.owner, live, { syncGate: false });
    }, { skipGate });
    await recordVfsMutation(ctx, {
        resourceId: `ext_settings:${encodeResourceSeg(extKey)}`,
        path: `/settings/extensions/${extKey}.json`,
        label: `Extension Settings (${extKey})`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: { domain: 'ext_settings', target: extKey, action: 'delete' },
        skipLedger,
    });
}

// ────────────────────────── Global State & Quick Replies ──────────────────────────

export async function readGlobalStateSnapshot(owner, namespace) {
    if (isReservedLedgerNamespace(namespace)) {
        return { existed: false, kind: 'json', value: null };
    }
    const env = await getNamedDocRepo().read(owner.handle, GLOBAL_STATE_BUCKET, namespace);
    if (!env.exists) return { existed: false, kind: 'json', value: null };
    if (!env.valid) {
        throw vfsError('EIO', `Corrupted global state JSON at /settings/global-state/${namespace}.json: ${env.detail || 'invalid JSON'}`);
    }
    return { existed: true, kind: 'json', value: cloneJson(env.value) };
}

export async function writeGlobalStateDirect(ctx, namespace, nextValue, { skipLedger = false, skipGate = false } = {}) {
    if (isReservedLedgerNamespace(namespace)) {
        throw vfsError('EACCES', `Reserved global state namespace cannot be modified: ${namespace}`);
    }
    if (!isPlainObject(nextValue)) {
        throw vfsError('EINVAL', `Global state must be a JSON object: /settings/global-state/${namespace}.json`);
    }
    const beforeSnapshot = await readGlobalStateSnapshot(ctx.owner, namespace);
    await withVfsPersistentWrite(ctx.owner, async () => {
        await getNamedDocRepo().save(ctx.owner.handle, GLOBAL_STATE_BUCKET, namespace, cloneJson(nextValue));
    }, { skipGate });
    const afterSnapshot = await readGlobalStateSnapshot(ctx.owner, namespace);
    await recordVfsMutation(ctx, {
        resourceId: `state:global:${encodeResourceSeg(namespace)}`,
        path: `/settings/global-state/${namespace}.json`,
        label: `Global State ${namespace}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: { domain: 'global_state', target: namespace, action: beforeSnapshot.existed ? 'write' : 'create' },
        skipLedger,
    });
}

export async function deleteGlobalStateDirect(ctx, namespace, { skipLedger = false, skipGate = false } = {}) {
    if (isReservedLedgerNamespace(namespace)) {
        throw vfsError('EACCES', `Reserved global state namespace cannot be deleted: ${namespace}`);
    }
    const beforeSnapshot = await readGlobalStateSnapshot(ctx.owner, namespace);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Global state not found: /settings/global-state/${namespace}.json`);
    }
    await withVfsPersistentWrite(ctx.owner, async () => {
        await getNamedDocRepo().delete(ctx.owner.handle, GLOBAL_STATE_BUCKET, namespace);
    }, { skipGate });
    await recordVfsMutation(ctx, {
        resourceId: `state:global:${encodeResourceSeg(namespace)}`,
        path: `/settings/global-state/${namespace}.json`,
        label: `Global State ${namespace}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: { domain: 'global_state', target: namespace, action: 'delete' },
        skipLedger,
    });
}

export async function readQuickReplySnapshot(owner, name) {
    const env = await getNamedDocRepo().read(owner.handle, QUICK_REPLIES_BUCKET, name);
    if (!env.exists) return { existed: false, kind: 'json', value: null };
    if (!env.valid) {
        throw vfsError('EIO', `Corrupted quick reply JSON at /settings/quick_replies/${name}.json: ${env.detail || 'invalid JSON'}`);
    }
    return { existed: true, kind: 'json', value: cloneJson(env.value) };
}

export async function writeQuickReplyDirect(ctx, name, nextValue, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(nextValue)) {
        throw vfsError('EINVAL', `Quick reply set must be a JSON object: /settings/quick_replies/${name}.json`);
    }
    const beforeSnapshot = await readQuickReplySnapshot(ctx.owner, name);
    await withVfsPersistentWrite(ctx.owner, async () => {
        await getNamedDocRepo().save(ctx.owner.handle, QUICK_REPLIES_BUCKET, name, cloneJson(nextValue));
    }, { skipGate });
    const afterSnapshot = await readQuickReplySnapshot(ctx.owner, name);
    await recordVfsMutation(ctx, {
        resourceId: `quick_reply:${encodeResourceSeg(name)}`,
        path: `/settings/quick_replies/${name}.json`,
        label: `Quick Reply Set ${name}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: { domain: 'quick_reply', target: name, action: beforeSnapshot.existed ? 'write' : 'create' },
        skipLedger,
    });
}

export async function deleteQuickReplyDirect(ctx, name, { skipLedger = false, skipGate = false } = {}) {
    const beforeSnapshot = await readQuickReplySnapshot(ctx.owner, name);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Quick reply set not found: /settings/quick_replies/${name}.json`);
    }
    await withVfsPersistentWrite(ctx.owner, async () => {
        await getNamedDocRepo().delete(ctx.owner.handle, QUICK_REPLIES_BUCKET, name);
    }, { skipGate });
    await recordVfsMutation(ctx, {
        resourceId: `quick_reply:${encodeResourceSeg(name)}`,
        path: `/settings/quick_replies/${name}.json`,
        label: `Quick Reply Set ${name}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: { domain: 'quick_reply', target: name, action: 'delete' },
        skipLedger,
    });
}

// ────────────────────────── Moving UI Presets ──────────────────────────

export async function readMovingUiSnapshot(owner, name) {
    const env = await getNamedDocRepo().read(owner.handle, MOVING_UI_BUCKET, name);
    if (!env.exists) return { existed: false, kind: 'json', value: null };
    if (!env.valid) {
        throw vfsError('EIO', `Corrupted movingUI preset JSON at /settings/moving_ui/${name}.json: ${env.detail || 'invalid JSON'}`);
    }
    return { existed: true, kind: 'json', value: cloneJson(env.value) };
}

export async function writeMovingUiDirect(ctx, name, nextValue, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(nextValue)) {
        throw vfsError('EINVAL', `Moving UI preset must be a JSON object: /settings/moving_ui/${name}.json`);
    }
    const beforeSnapshot = await readMovingUiSnapshot(ctx.owner, name);
    await withVfsPersistentWrite(ctx.owner, async () => {
        await getNamedDocRepo().save(ctx.owner.handle, MOVING_UI_BUCKET, name, cloneJson(nextValue));
    }, { skipGate });
    const afterSnapshot = await readMovingUiSnapshot(ctx.owner, name);
    await recordVfsMutation(ctx, {
        resourceId: `moving_ui:${encodeResourceSeg(name)}`,
        path: `/settings/moving_ui/${name}.json`,
        label: `Moving UI Preset ${name}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: { domain: 'moving_ui', target: name, action: beforeSnapshot.existed ? 'write' : 'create' },
        skipLedger,
    });
}

export async function deleteMovingUiDirect(ctx, name, { skipLedger = false, skipGate = false } = {}) {
    const beforeSnapshot = await readMovingUiSnapshot(ctx.owner, name);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Moving UI preset not found: /settings/moving_ui/${name}.json`);
    }
    await withVfsPersistentWrite(ctx.owner, async () => {
        await getNamedDocRepo().delete(ctx.owner.handle, MOVING_UI_BUCKET, name);
    }, { skipGate });
    await recordVfsMutation(ctx, {
        resourceId: `moving_ui:${encodeResourceSeg(name)}`,
        path: `/settings/moving_ui/${name}.json`,
        label: `Moving UI Preset ${name}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: { domain: 'moving_ui', target: name, action: 'delete' },
        skipLedger,
    });
}

// ────────────────────────── ComfyUI Workflows ──────────────────────────

function isSafeComfyWorkflowStem(stem) {
    if (typeof stem !== 'string' || !stem.trim()) return false;
    if (stem.startsWith('.') || isGitMetadataSegment(stem)) return false;
    if (/[/\\\0]/.test(stem) || stem === '..') return false;
    return true;
}

function resolveComfyWorkflowFilePath(owner, stem) {
    const dir = normalizeVfsOwner(owner)?.directories?.comfyWorkflows;
    if (typeof dir !== 'string' || !dir.trim()) {
        return null;
    }
    if (!isSafeComfyWorkflowStem(stem)) {
        throw vfsError('EINVAL', `Invalid ComfyUI workflow name: ${stem}`);
    }
    const filePath = resolvePathWithinParent(dir, `${stem}.json`);
    if (!filePath) {
        throw vfsError('EINVAL', `Invalid ComfyUI workflow path: ${stem}`);
    }
    return filePath;
}

export async function readComfyWorkflowSnapshot(owner, name) {
    const filePath = resolveComfyWorkflowFilePath(owner, name);
    if (!filePath) {
        return { existed: false, kind: 'json', value: null };
    }
    let raw;
    try {
        raw = await fsPromises.readFile(filePath, 'utf8');
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
            return { existed: false, kind: 'json', value: null };
        }
        throw err;
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        throw vfsError('EINVAL', `ComfyUI workflow "${name}.json" is not valid JSON: ${err.message}`);
    }
    return { existed: true, kind: 'json', value: cloneJson(parsed) };
}

export async function writeComfyWorkflowDirect(ctx, name, nextValue, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(nextValue)) {
        throw vfsError('EINVAL', `ComfyUI workflow must be a JSON object: /settings/comfy-workflows/${name}.json`);
    }
    const dir = normalizeVfsOwner(ctx.owner)?.directories?.comfyWorkflows;
    if (typeof dir !== 'string' || !dir.trim()) {
        throw vfsError('EINVAL', 'ComfyUI workflows directory is unavailable');
    }
    const filePath = resolveComfyWorkflowFilePath(ctx.owner, name);
    const beforeSnapshot = await readComfyWorkflowSnapshot(ctx.owner, name);
    const serialized = formatJson(nextValue);

    await withVfsPersistentWrite(ctx.owner, async () => {
        await fsPromises.mkdir(dir, { recursive: true });
        await writeFileAtomic(filePath, serialized, { encoding: 'utf8' });
    }, { skipGate });

    const afterSnapshot = await readComfyWorkflowSnapshot(ctx.owner, name);
    await recordVfsMutation(ctx, {
        resourceId: `comfy_workflow:${encodeResourceSeg(name)}`,
        path: `/settings/comfy-workflows/${name}.json`,
        label: `ComfyUI Workflow ${name}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'comfy_workflow',
            target: name,
            action: beforeSnapshot.existed ? 'write' : 'create',
        },
        skipLedger,
    });
}

export async function deleteComfyWorkflowDirect(ctx, name, { skipLedger = false, skipGate = false } = {}) {
    const filePath = resolveComfyWorkflowFilePath(ctx.owner, name);
    if (!filePath) {
        throw vfsError('ENOENT', `ComfyUI workflow not found: /settings/comfy-workflows/${name}.json`);
    }
    const beforeSnapshot = await readComfyWorkflowSnapshot(ctx.owner, name);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `ComfyUI workflow not found: /settings/comfy-workflows/${name}.json`);
    }
    await withVfsPersistentWrite(ctx.owner, async () => {
        try {
            await fsPromises.unlink(filePath);
        } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
        }
    }, { skipGate });

    await recordVfsMutation(ctx, {
        resourceId: `comfy_workflow:${encodeResourceSeg(name)}`,
        path: `/settings/comfy-workflows/${name}.json`,
        label: `ComfyUI Workflow ${name}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: {
            domain: 'comfy_workflow',
            target: name,
            action: 'delete',
        },
        skipLedger,
    });
}

async function listComfyWorkflowStems(owner) {
    const dir = normalizeVfsOwner(owner)?.directories?.comfyWorkflows;
    if (typeof dir !== 'string' || !dir.trim()) {
        return [];
    }
    let entries;
    try {
        entries = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
            return [];
        }
        throw err;
    }
    const stems = [];
    for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (entry.name.startsWith('.') || isGitMetadataSegment(entry.name)) continue;
        const stem = stripJsonSuffix(entry.name);
        if (!stem || !isSafeComfyWorkflowStem(stem)) continue;
        stems.push(stem);
    }
    return stems.sort((a, b) => a.localeCompare(b));
}

// ────────────────────────── Scoped Regex Helpers ──────────────────────────

async function readCharacterRegexScripts(ctx) {
    const avatar = !ctx.activeTabContext?.isGroup ? String(ctx.activeTabContext?.characterAvatar || '').trim() : '';
    if (!avatar) throw vfsError('ENOENT', 'No active solo character for /settings/regex/character.json');
    const cardSnap = await readCharacterCardSnapshot(ctx.owner, avatar);
    if (!cardSnap.existed) throw vfsError('ENOENT', `Character not found: ${avatar}`);
    const scripts = cardSnap.value?.data?.extensions?.regex_scripts;
    return { avatar, card: cardSnap.value, scripts: Array.isArray(scripts) ? cloneJson(scripts) : [] };
}

async function writeCharacterRegexScripts(ctx, nextScripts) {
    if (!Array.isArray(nextScripts)) throw vfsError('EINVAL', '/settings/regex/character.json must be a JSON array');
    const { avatar, card } = await readCharacterRegexScripts(ctx);
    const nextCard = cloneJson(card);
    if (!isPlainObject(nextCard.data)) nextCard.data = {};
    if (!isPlainObject(nextCard.data.extensions)) nextCard.data.extensions = {};
    nextCard.data.extensions.regex_scripts = cloneJson(nextScripts);
    await writeCharacterCardDirect(ctx, avatar, nextCard);
}

async function readActivePresetRegexScripts(ctx) {
    const ref = ctx.activeTabContext?.presetRef;
    if (!ref || !ref.name) {
        throw vfsError('ENOENT', 'No active preset for /settings/regex/preset.json');
    }
    if (ref.origin?.kind === 'character') {
        const avatar = String(ref.origin.avatar || ctx.activeTabContext?.characterAvatar || '').trim();
        const snap = await readBoundPresetSnapshot(ctx.owner, avatar, ref.name);
        if (!snap.existed) throw vfsError('ENOENT', `Bound preset "${ref.name}" not found on ${avatar}`);
        const scripts = snap.value?.extensions?.regex_scripts;
        return {
            origin: 'character',
            avatar,
            name: ref.name,
            apiId: 'openai',
            preset: snap.value,
            scripts: Array.isArray(scripts) ? cloneJson(scripts) : [],
        };
    }
    const apiId = ref.apiId || 'openai';
    const snap = await readGlobalPresetSnapshot(ctx.owner, apiId, ref.name);
    if (!snap.existed) throw vfsError('ENOENT', `Global preset "${ref.name}" not found in ${apiId}`);
    const scripts = snap.value?.extensions?.regex_scripts;
    return {
        origin: 'global',
        avatar: null,
        name: ref.name,
        apiId,
        preset: snap.value,
        scripts: Array.isArray(scripts) ? cloneJson(scripts) : [],
    };
}

async function writeActivePresetRegexScripts(ctx, nextScripts) {
    if (!Array.isArray(nextScripts)) throw vfsError('EINVAL', '/settings/regex/preset.json must be a JSON array');
    const resolved = await readActivePresetRegexScripts(ctx);
    const nextPreset = cloneJson(resolved.preset);
    if (!isPlainObject(nextPreset.extensions)) nextPreset.extensions = {};
    nextPreset.extensions.regex_scripts = cloneJson(nextScripts);
    if (resolved.origin === 'character') {
        await writeBoundPresetDirect(ctx, resolved.avatar, resolved.name, nextPreset);
    } else {
        await writeGlobalPresetDirect(ctx, resolved.apiId, resolved.name, nextPreset);
    }
}

async function readPluginRegex(ctx) {
    if (typeof ctx.pageRpc === 'function') {
        const res = await ctx.pageRpc('read_plugin_regex', {});
        if (Array.isArray(res)) return res;
    }
    return [];
}

function upsertScriptById(scripts, id, scriptObj) {
    if (!isPlainObject(scriptObj)) throw vfsError('EINVAL', `Regex script ${id} must be a JSON object`);
    const next = cloneJson(scripts);
    const entry = { ...cloneJson(scriptObj), id };
    const idx = next.findIndex(s => s && String(s.id) === id);
    if (idx === -1) next.push(entry);
    else next[idx] = entry;
    return next;
}

function removeScriptById(scripts, id, fullPath) {
    const next = scripts.filter(s => !(s && String(s.id) === id));
    if (next.length === scripts.length) {
        throw vfsError('ENOENT', `Regex script not found: ${fullPath}`);
    }
    return next;
}

const TOP_LEVEL_FILES = Object.freeze({
    'power_user.json': 'power_user',
    'chat_completion.json': 'chat_completion',
    'connections.json': 'connections',
    'global_variables.json': 'global_variables',
    'world_info.json': 'world_info',
    'world_info_global_select.json': 'world_info_global_select',
    'tags.json': 'tags',
    'persona.json': 'persona',
    'generation.json': 'generation',
});

async function readSettingsDocCached(ctx) {
    return (await cachedVfsRead(ctx, 'settings', () => getSettings(ctx.owner))) || {};
}

function readSettingsSliceView(settings, sliceName) {
    switch (sliceName) {
        case 'power_user':
            return settings.power_user || {};
        case 'chat_completion':
            return settings.oai_settings || {};
        case 'connections':
            return {
                main_api: settings.main_api ?? 'openai',
                connectionManager: isPlainObject(settings.extension_settings?.connectionManager)
                    ? settings.extension_settings.connectionManager
                    : {},
                workbench: isPlainObject(settings.extension_settings?.workbench)
                    ? settings.extension_settings.workbench
                    : {},
            };
        case 'main_api':
            return { main_api: settings.main_api ?? 'openai' };
        case 'global_variables':
            return isPlainObject(settings?.extension_settings?.variables?.global)
                ? settings.extension_settings.variables.global
                : {};
        case 'regex_allowlist':
            return {
                character_allowed_regex: Array.isArray(settings.extension_settings?.character_allowed_regex)
                    ? settings.extension_settings.character_allowed_regex
                    : [],
                preset_allowed_regex: isPlainObject(settings.extension_settings?.preset_allowed_regex)
                    ? settings.extension_settings.preset_allowed_regex
                    : {},
            };
        case 'regex_global':
            return Array.isArray(settings.extension_settings?.regex) ? settings.extension_settings.regex : [];
        case 'world_info_global_select': {
            const modern = settings?.world_info_settings?.world_info?.globalSelect;
            if (Array.isArray(modern)) return modern;
            const legacy = settings?.world_info?.globalSelect;
            return Array.isArray(legacy) ? legacy : [];
        }
        case 'world_info_char_lore': {
            const modern = settings?.world_info_settings?.world_info?.charLore;
            if (Array.isArray(modern)) return modern;
            const legacy = settings?.world_info?.charLore;
            return Array.isArray(legacy) ? legacy : [];
        }
        case 'world_info':
            return readWorldInfoScalarSlice(settings);
        case 'tags':
            return readTagsSlice(settings);
        case 'persona':
            return readPersonaSlice(settings);
        case 'generation':
            return readGenerationSlice(settings);
        default:
            return null;
    }
}

function readMovingUiCached(ctx, name) {
    return cachedVfsRead(ctx, `settings:mui:${name}`, () => readMovingUiSnapshot(ctx.owner, name));
}

function readComfyWorkflowCached(ctx, name) {
    return cachedVfsRead(ctx, `settings:comfy:${name}`, () => readComfyWorkflowSnapshot(ctx.owner, name));
}

function readQuickReplyCached(ctx, name) {
    return cachedVfsRead(ctx, `settings:qr:${name}`, () => readQuickReplySnapshot(ctx.owner, name));
}

function readGlobalStateCached(ctx, ns) {
    return cachedVfsRead(ctx, `settings:gs:${ns}`, () => readGlobalStateSnapshot(ctx.owner, ns));
}

function readCharacterRegexScriptsCached(ctx) {
    return cachedVfsRead(ctx, 'settings:regex:character', () => readCharacterRegexScripts(ctx));
}

function readActivePresetRegexScriptsCached(ctx) {
    return cachedVfsRead(ctx, 'settings:regex:preset', () => readActivePresetRegexScripts(ctx));
}

function readPluginRegexCached(ctx) {
    return cachedVfsRead(ctx, 'settings:regex:plugin', () => readPluginRegex(ctx));
}

export function createSettingsMount(ctx) {
    return {
        async lstat(segs) {
            if (segs.length === 0) return makeDirStat();
            if (segs.length === 1) {
                if (Object.prototype.hasOwnProperty.call(TOP_LEVEL_FILES, segs[0])) {
                    const settings = await readSettingsDocCached(ctx);
                    return makeFileStat(Buffer.byteLength(formatJson(readSettingsSliceView(settings, TOP_LEVEL_FILES[segs[0]])), 'utf8'));
                }
                if (segs[0] === 'world_info_char_lore.json') {
                    const settings = await readSettingsDocCached(ctx);
                    return makeFileStat(Buffer.byteLength(formatJson(readSettingsSliceView(settings, 'world_info_char_lore')), 'utf8'));
                }
                if (
                    segs[0] === 'quick_replies'
                    || segs[0] === 'moving_ui'
                    || segs[0] === 'regex'
                    || segs[0] === 'extensions'
                    || segs[0] === 'global-state'
                    || segs[0] === 'comfy-workflows'
                ) {
                    return makeDirStat();
                }
                throw vfsError('ENOENT', `Not found: /settings/${segs.join('/')}`);
            }

            if (segs[0] === 'moving_ui' && segs.length === 2) {
                const name = stripJsonSuffix(segs[1]);
                if (!name) throw vfsError('ENOENT', `Not found: /settings/${segs.join('/')}`);
                const snap = await readMovingUiCached(ctx, name);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: /settings/${segs.join('/')}`);
                return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
            }

            if (segs[0] === 'comfy-workflows' && segs.length === 2) {
                const name = stripJsonSuffix(segs[1]);
                if (!name || !isSafeComfyWorkflowStem(name)) {
                    throw vfsError('ENOENT', `Not found: /settings/${segs.join('/')}`);
                }
                const snap = await readComfyWorkflowCached(ctx, name);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: /settings/${segs.join('/')}`);
                return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
            }

            if (segs[0] === 'quick_replies' && segs.length === 2) {
                const name = stripJsonSuffix(segs[1]);
                if (!name) throw vfsError('ENOENT', `Not found: /settings/${segs.join('/')}`);
                const snap = await readQuickReplyCached(ctx, name);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: /settings/${segs.join('/')}`);
                return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
            }

            if (segs[0] === 'extensions' && segs.length === 2) {
                const extKey = stripJsonSuffix(segs[1]);
                if (!extKey) throw vfsError('ENOENT', `Not found: /settings/${segs.join('/')}`);
                const settings = await readSettingsDocCached(ctx);
                const map = settings.extension_settings;
                if (!isPlainObject(map) || !Object.prototype.hasOwnProperty.call(map, extKey)) {
                    throw vfsError('ENOENT', `Not found: /settings/${segs.join('/')}`);
                }
                return makeFileStat(Buffer.byteLength(formatJson(map[extKey]), 'utf8'));
            }

            if (segs[0] === 'global-state' && segs.length === 2) {
                const ns = stripJsonSuffix(segs[1]);
                if (!ns || isReservedLedgerNamespace(ns)) {
                    throw vfsError('ENOENT', `Not found: /settings/${segs.join('/')}`);
                }
                const snap = await readGlobalStateCached(ctx, ns);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: /settings/${segs.join('/')}`);
                return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
            }

            if (segs[0] === 'regex') {
                if (segs.length === 2) {
                    if (segs[1] === 'allowlist.json') {
                        const settings = await readSettingsDocCached(ctx);
                        return makeFileStat(Buffer.byteLength(formatJson(readSettingsSliceView(settings, 'regex_allowlist')), 'utf8'));
                    }
                    if (segs[1] === 'global.json') {
                        const settings = await readSettingsDocCached(ctx);
                        return makeFileStat(Buffer.byteLength(formatJson(readSettingsSliceView(settings, 'regex_global')), 'utf8'));
                    }
                    if (segs[1] === 'character.json') {
                        const { scripts } = await readCharacterRegexScriptsCached(ctx);
                        return makeFileStat(Buffer.byteLength(formatJson(scripts), 'utf8'));
                    }
                    if (segs[1] === 'preset.json') {
                        const { scripts } = await readActivePresetRegexScriptsCached(ctx);
                        return makeFileStat(Buffer.byteLength(formatJson(scripts), 'utf8'));
                    }
                    if (segs[1] === 'plugin.json') {
                        const scripts = await readPluginRegexCached(ctx);
                        return makeFileStat(Buffer.byteLength(formatJson(scripts), 'utf8'));
                    }
                    if (segs[1] === 'global' || segs[1] === 'character' || segs[1] === 'preset') {
                        return makeDirStat();
                    }
                }
                if (segs.length === 3 && (segs[1] === 'global' || segs[1] === 'character' || segs[1] === 'preset')) {
                    const id = stripJsonSuffix(segs[2]);
                    if (!id) throw vfsError('ENOENT', `Not found: /settings/${segs.join('/')}`);
                    const scripts = segs[1] === 'global'
                        ? readSettingsSliceView(await readSettingsDocCached(ctx), 'regex_global')
                        : segs[1] === 'character'
                            ? (await readCharacterRegexScriptsCached(ctx)).scripts
                            : (await readActivePresetRegexScriptsCached(ctx)).scripts;
                    const found = scripts.find(s => s && String(s.id) === id);
                    if (!found) throw vfsError('ENOENT', `Not found: /settings/${segs.join('/')}`);
                    return makeFileStat(Buffer.byteLength(formatJson(found), 'utf8'));
                }
            }

            throw vfsError('ENOENT', `Not found: /settings/${segs.join('/')}`);
        },

        async readdir(segs) {
            if (segs.length === 0) {
                return [
                    makeDirent('power_user.json', 'file'),
                    makeDirent('chat_completion.json', 'file'),
                    makeDirent('connections.json', 'file'),
                    makeDirent('global_variables.json', 'file'),
                    makeDirent('world_info.json', 'file'),
                    makeDirent('world_info_global_select.json', 'file'),
                    makeDirent('world_info_char_lore.json', 'file'),
                    makeDirent('tags.json', 'file'),
                    makeDirent('persona.json', 'file'),
                    makeDirent('generation.json', 'file'),
                    makeDirent('quick_replies', 'directory'),
                    makeDirent('moving_ui', 'directory'),
                    makeDirent('regex', 'directory'),
                    makeDirent('extensions', 'directory'),
                    makeDirent('global-state', 'directory'),
                    makeDirent('comfy-workflows', 'directory'),
                ];
            }
            if (segs.length === 1 && segs[0] === 'moving_ui') {
                const list = await cachedVfsRead(ctx, 'settings:mui_list', () => getNamedDocRepo().list(ctx.owner.handle, MOVING_UI_BUCKET));
                return list
                    .map(entry => (typeof entry === 'string' ? entry : entry?.key?.name || entry?.name))
                    .filter(Boolean)
                    .sort((a, b) => a.localeCompare(b))
                    .map(name => makeDirent(`${name}.json`, 'file'));
            }
            if (segs.length === 1 && segs[0] === 'comfy-workflows') {
                const stems = await cachedVfsRead(ctx, 'settings:comfy_list', () => listComfyWorkflowStems(ctx.owner));
                return stems.map(name => makeDirent(`${name}.json`, 'file'));
            }
            if (segs.length === 1 && segs[0] === 'quick_replies') {
                const list = await cachedVfsRead(ctx, 'settings:qr_list', () => getNamedDocRepo().list(ctx.owner.handle, QUICK_REPLIES_BUCKET));
                return list
                    .map(entry => (typeof entry === 'string' ? entry : entry?.key?.name || entry?.name))
                    .filter(Boolean)
                    .sort((a, b) => a.localeCompare(b))
                    .map(name => makeDirent(`${name}.json`, 'file'));
            }
            if (segs.length === 1 && segs[0] === 'extensions') {
                const settings = await readSettingsDocCached(ctx);
                const ext = isPlainObject(settings.extension_settings) ? settings.extension_settings : {};
                return Object.keys(ext)
                    .sort((a, b) => a.localeCompare(b))
                    .map(key => makeDirent(`${key}.json`, 'file'));
            }
            if (segs.length === 1 && segs[0] === 'global-state') {
                const list = await cachedVfsRead(ctx, 'settings:gs_list', () => getNamedDocRepo().list(ctx.owner.handle, GLOBAL_STATE_BUCKET));
                return list
                    .map(entry => (typeof entry === 'string' ? entry : entry?.key?.name || entry?.name))
                    .filter(ns => typeof ns === 'string' && ns.length > 0 && !isReservedLedgerNamespace(ns))
                    .sort((a, b) => a.localeCompare(b))
                    .map(ns => makeDirent(`${ns}.json`, 'file'));
            }
            if (segs[0] === 'regex') {
                if (segs.length === 1) {
                    return [
                        makeDirent('allowlist.json', 'file'),
                        makeDirent('global.json', 'file'),
                        makeDirent('global', 'directory'),
                        makeDirent('character.json', 'file'),
                        makeDirent('character', 'directory'),
                        makeDirent('preset.json', 'file'),
                        makeDirent('preset', 'directory'),
                        makeDirent('plugin.json', 'file'),
                    ];
                }
                if (segs.length === 2 && segs[1] === 'global') {
                    const scripts = readSettingsSliceView(await readSettingsDocCached(ctx), 'regex_global');
                    return scripts.filter(s => s?.id).map(s => makeDirent(`${s.id}.json`, 'file'));
                }
                if (segs.length === 2 && segs[1] === 'character') {
                    try {
                        const { scripts } = await readCharacterRegexScriptsCached(ctx);
                        return scripts.filter(s => s?.id).map(s => makeDirent(`${s.id}.json`, 'file'));
                    } catch (err) {
                        if (err?.code === 'ENOENT') return [];
                        throw err;
                    }
                }
                if (segs.length === 2 && segs[1] === 'preset') {
                    try {
                        const { scripts } = await readActivePresetRegexScriptsCached(ctx);
                        return scripts.filter(s => s?.id).map(s => makeDirent(`${s.id}.json`, 'file'));
                    } catch (err) {
                        if (err?.code === 'ENOENT') return [];
                        throw err;
                    }
                }
            }
            throw vfsError('ENOTDIR', `Not a directory: /settings/${segs.join('/')}`);
        },

        async readFile(segs) {
            const fullPath = `/settings/${segs.join('/')}`;
            if (segs.length === 1 && Object.prototype.hasOwnProperty.call(TOP_LEVEL_FILES, segs[0])) {
                const settings = await readSettingsDocCached(ctx);
                return formatJson(readSettingsSliceView(settings, TOP_LEVEL_FILES[segs[0]]));
            }
            if (segs.length === 1 && segs[0] === 'world_info_char_lore.json') {
                const settings = await readSettingsDocCached(ctx);
                return formatJson(readSettingsSliceView(settings, 'world_info_char_lore'));
            }
            if (segs[0] === 'comfy-workflows' && segs.length === 2) {
                const name = stripJsonSuffix(segs[1]);
                if (!name || !isSafeComfyWorkflowStem(name)) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                const snap = await readComfyWorkflowCached(ctx, name);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                return formatJson(snap.value);
            }
            if (segs[0] === 'moving_ui' && segs.length === 2) {
                const name = stripJsonSuffix(segs[1]);
                if (!name) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                const snap = await readMovingUiCached(ctx, name);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                return formatJson(snap.value);
            }
            if (segs[0] === 'quick_replies' && segs.length === 2) {
                const name = stripJsonSuffix(segs[1]);
                if (!name) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                const snap = await readQuickReplyCached(ctx, name);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                return formatJson(snap.value);
            }
            if (segs[0] === 'extensions' && segs.length === 2) {
                const extKey = stripJsonSuffix(segs[1]);
                if (!extKey) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                const settings = await readSettingsDocCached(ctx);
                const map = settings.extension_settings;
                if (!isPlainObject(map) || !Object.prototype.hasOwnProperty.call(map, extKey)) {
                    throw vfsError('ENOENT', `Not found: ${fullPath}`);
                }
                return formatJson(map[extKey]);
            }
            if (segs[0] === 'global-state' && segs.length === 2) {
                const ns = stripJsonSuffix(segs[1]);
                if (!ns || isReservedLedgerNamespace(ns)) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                const snap = await readGlobalStateCached(ctx, ns);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                return formatJson(snap.value);
            }
            if (segs[0] === 'regex') {
                if (segs.length === 2) {
                    if (segs[1] === 'allowlist.json') {
                        return formatJson(readSettingsSliceView(await readSettingsDocCached(ctx), 'regex_allowlist'));
                    }
                    if (segs[1] === 'global.json') {
                        return formatJson(readSettingsSliceView(await readSettingsDocCached(ctx), 'regex_global'));
                    }
                    if (segs[1] === 'character.json') {
                        return formatJson((await readCharacterRegexScriptsCached(ctx)).scripts);
                    }
                    if (segs[1] === 'preset.json') {
                        return formatJson((await readActivePresetRegexScriptsCached(ctx)).scripts);
                    }
                    if (segs[1] === 'plugin.json') {
                        return formatJson(await readPluginRegexCached(ctx));
                    }
                }
                if (segs.length === 3 && (segs[1] === 'global' || segs[1] === 'character' || segs[1] === 'preset')) {
                    const id = stripJsonSuffix(segs[2]);
                    if (!id) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                    const scripts = segs[1] === 'global'
                        ? readSettingsSliceView(await readSettingsDocCached(ctx), 'regex_global')
                        : segs[1] === 'character'
                            ? (await readCharacterRegexScriptsCached(ctx)).scripts
                            : (await readActivePresetRegexScriptsCached(ctx)).scripts;
                    const found = scripts.find(s => s && String(s.id) === id);
                    if (!found) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                    return formatJson(found);
                }
            }
            throw vfsError('ENOENT', `File not found: ${fullPath}`);
        },

        async writeFile(segs, content) {
            const fullPath = `/settings/${segs.join('/')}`;
            if (segs.length === 1 && segs[0] === 'secrets.json') {
                throw vfsError('ENOENT', `secrets.json is never mounted in LukerVfs (${fullPath})`);
            }
            if (segs.length === 1 && Object.prototype.hasOwnProperty.call(TOP_LEVEL_FILES, segs[0])) {
                const sliceName = TOP_LEVEL_FILES[segs[0]];
                const parsed = parseJsonWrite(
                    content,
                    fullPath,
                    sliceName === 'world_info_global_select' ? { expectArray: true } : { expectObject: true },
                );
                await writeSettingsSliceDirect(ctx, sliceName, parsed);
                return;
            }
            if (segs.length === 1 && segs[0] === 'world_info_char_lore.json') {
                const parsed = parseJsonWrite(content, fullPath, { expectArray: true });
                await writeCharLoreDirect(ctx, parsed);
                return;
            }
            if (segs[0] === 'comfy-workflows' && segs.length === 2) {
                const name = stripJsonSuffix(segs[1]);
                if (!name) throw vfsError('EINVAL', `ComfyUI workflow filename must end in .json: ${fullPath}`);
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writeComfyWorkflowDirect(ctx, name, parsed);
                return;
            }
            if (segs[0] === 'moving_ui' && segs.length === 2) {
                const name = stripJsonSuffix(segs[1]);
                if (!name) throw vfsError('EINVAL', `Moving UI preset filename must end in .json: ${fullPath}`);
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writeMovingUiDirect(ctx, name, parsed);
                return;
            }
            if (segs[0] === 'quick_replies' && segs.length === 2) {
                const name = stripJsonSuffix(segs[1]);
                if (!name) throw vfsError('EINVAL', `Quick reply filename must end in .json: ${fullPath}`);
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writeQuickReplyDirect(ctx, name, parsed);
                return;
            }
            if (segs[0] === 'extensions' && segs.length === 2) {
                const extKey = stripJsonSuffix(segs[1]);
                if (!extKey) throw vfsError('EINVAL', `Extension settings filename must end in .json: ${fullPath}`);
                const parsed = parseJsonWrite(content, fullPath);
                await writeExtensionSettingsDirect(ctx, extKey, parsed);
                return;
            }
            if (segs[0] === 'global-state' && segs.length === 2) {
                const ns = stripJsonSuffix(segs[1]);
                if (!ns) throw vfsError('EINVAL', `Global state filename must end in .json: ${fullPath}`);
                if (isReservedLedgerNamespace(ns)) {
                    throw vfsError('EACCES', `Reserved global state namespace cannot be modified: ${fullPath}`);
                }
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writeGlobalStateDirect(ctx, ns, parsed);
                return;
            }
            if (segs[0] === 'regex') {
                if (segs.length === 2) {
                    if (segs[1] === 'plugin.json') {
                        throw vfsError('EROFS', `Read-only runtime plugin regex list: ${fullPath}`);
                    }
                    if (segs[1] === 'allowlist.json') {
                        const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                        await writeSettingsSliceDirect(ctx, 'regex_allowlist', parsed);
                        return;
                    }
                    if (segs[1] === 'global.json') {
                        const parsed = parseJsonWrite(content, fullPath, { expectArray: true });
                        await writeSettingsSliceDirect(ctx, 'regex_global', parsed);
                        return;
                    }
                    if (segs[1] === 'character.json') {
                        const parsed = parseJsonWrite(content, fullPath, { expectArray: true });
                        await writeCharacterRegexScripts(ctx, parsed);
                        return;
                    }
                    if (segs[1] === 'preset.json') {
                        const parsed = parseJsonWrite(content, fullPath, { expectArray: true });
                        await writeActivePresetRegexScripts(ctx, parsed);
                        return;
                    }
                }
                if (segs.length === 3 && (segs[1] === 'global' || segs[1] === 'character' || segs[1] === 'preset')) {
                    const id = stripJsonSuffix(segs[2]);
                    if (!id) throw vfsError('EINVAL', `Regex script filename must end in .json: ${fullPath}`);
                    const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                    if (segs[1] === 'global') {
                        const current = (await readSettingsSliceSnapshot(ctx.owner, 'regex_global')).value;
                        await writeSettingsSliceDirect(ctx, 'regex_global', upsertScriptById(current, id, parsed));
                        return;
                    }
                    if (segs[1] === 'character') {
                        const { scripts } = await readCharacterRegexScripts(ctx);
                        await writeCharacterRegexScripts(ctx, upsertScriptById(scripts, id, parsed));
                        return;
                    }
                    const { scripts } = await readActivePresetRegexScripts(ctx);
                    await writeActivePresetRegexScripts(ctx, upsertScriptById(scripts, id, parsed));
                    return;
                }
            }
            throw vfsError('EROFS', `Cannot write to ${fullPath}`);
        },

        assertCanRemoveFile(segs) {
            const fullPath = `/settings/${segs.join('/')}`;
            if (segs.length === 2
                && ['comfy-workflows', 'quick_replies', 'moving_ui', 'extensions', 'global-state'].includes(segs[0])
                && stripJsonSuffix(segs[1])) {
                return;
            }
            if (segs.length === 3
                && segs[0] === 'regex'
                && ['global', 'character', 'preset'].includes(segs[1])
                && stripJsonSuffix(segs[2])) {
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async rm(segs) {
            const fullPath = `/settings/${segs.join('/')}`;
            if (segs[0] === 'comfy-workflows' && segs.length === 2) {
                const name = stripJsonSuffix(segs[1]);
                if (!name) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                await deleteComfyWorkflowDirect(ctx, name);
                return;
            }
            if (segs[0] === 'moving_ui' && segs.length === 2) {
                const name = stripJsonSuffix(segs[1]);
                if (!name) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                await deleteMovingUiDirect(ctx, name);
                return;
            }
            if (segs[0] === 'quick_replies' && segs.length === 2) {
                const name = stripJsonSuffix(segs[1]);
                if (!name) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                await deleteQuickReplyDirect(ctx, name);
                return;
            }
            if (segs[0] === 'extensions' && segs.length === 2) {
                const extKey = stripJsonSuffix(segs[1]);
                if (!extKey) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                await deleteExtensionSettingsDirect(ctx, extKey);
                return;
            }
            if (segs[0] === 'global-state' && segs.length === 2) {
                const ns = stripJsonSuffix(segs[1]);
                if (!ns) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                await deleteGlobalStateDirect(ctx, ns);
                return;
            }
            if (segs[0] === 'regex' && segs.length === 3) {
                const id = stripJsonSuffix(segs[2]);
                if (!id) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                if (segs[1] === 'global') {
                    const current = (await readSettingsSliceSnapshot(ctx.owner, 'regex_global')).value;
                    await writeSettingsSliceDirect(ctx, 'regex_global', removeScriptById(current, id, fullPath));
                    return;
                }
                if (segs[1] === 'character') {
                    const { scripts } = await readCharacterRegexScripts(ctx);
                    await writeCharacterRegexScripts(ctx, removeScriptById(scripts, id, fullPath));
                    return;
                }
                if (segs[1] === 'preset') {
                    const { scripts } = await readActivePresetRegexScripts(ctx);
                    await writeActivePresetRegexScripts(ctx, removeScriptById(scripts, id, fullPath));
                    return;
                }
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },
    };
}
