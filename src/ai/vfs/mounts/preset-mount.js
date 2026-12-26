import {
    isBoundPresetStateKey,
} from '../../../../public/scripts/lib/bound-preset-state-key.js';
import {
    deletePresetsBatch,
    deletePresetState,
    getPreset,
    getPresetState,
    listPresets,
    listPresetStateNamespaces,
    renamePreset,
    savePreset,
    setPresetState,
} from '../../../presets/service.js';
import { getSettings } from '../../../settings/service.js';
import { createSkillRepository } from '../../../skills/repository.js';
import { encodeScopePath } from '../../../skills/scope.js';
import { isAllowedSkillRelPath } from './skills-runtime-mount.js';
import {
    cachedVfsRead,
    cloneJson,
    encodeResourceSeg,
    formatJson,
    isPlainObject,
    makeDirStat,
    makeDirent,
    makeFileStat,
    makeSymlinkStat,
    normalizeVfsOwner,
    parseJsonWrite,
    recordVfsMutation,
    stripJsonSuffix,
    syncPresetPromptOrder,
    vfsError,
    withVfsPersistentWrite,
} from '../path-utils.js';

export const CANONICAL_PRESET_API_IDS = Object.freeze([
    'openai',
    'textgenerationwebui',
    'kobold',
    'novel',
    'instruct',
    'context',
    'sysprompt',
    'reasoning',
]);

const API_ID_SET = new Set(CANONICAL_PRESET_API_IDS);

function assertValidApiId(apiId) {
    if (!API_ID_SET.has(apiId)) {
        throw vfsError('ENOENT', `Unknown preset API category: ${apiId}`);
    }
    return apiId;
}

function assertNotBoundKey(name, vfsPath) {
    if (isBoundPresetStateKey(name)) {
        throw vfsError(
            'ENOENT',
            `Character-bound preset state keys are mounted under /character/by-avatar/<avatar>/bound-preset-state/ (${vfsPath})`,
        );
    }
}

/**
 * Resolve the symlink target of `/preset/current.json` from activeTabContext or settings.
 * @param {object} ctx
 * @returns {Promise<string | null>}
 */
export async function resolveCurrentPresetSymlinkTarget(ctx) {
    const ref = ctx.activeTabContext?.presetRef;
    if (ref && typeof ref.name === 'string' && ref.name.trim()) {
        const name = ref.name.trim();
        if (ref.origin?.kind === 'character') {
            const avatar = String(ref.origin.avatar || ctx.activeTabContext?.characterAvatar || '').trim();
            if (avatar) {
                return `/character/by-avatar/${avatar}/bound-presets/${name}.json`;
            }
        }
        const apiId = API_ID_SET.has(ref.apiId) ? ref.apiId : 'openai';
        return `/preset/${apiId}/${name}.json`;
    }

    const settings = await cachedVfsRead(ctx, 'settings', () => getSettings(ctx.owner));
    const fallbackName = settings?.oai_settings?.preset_settings_openai;
    if (typeof fallbackName === 'string' && fallbackName.trim()) {
        const exists = await readGlobalPresetCached(ctx, 'openai', fallbackName.trim());
        if (exists.existed) {
            return `/preset/openai/${fallbackName.trim()}.json`;
        }
    }
    return null;
}

function readGlobalPresetCached(ctx, apiId, name) {
    return cachedVfsRead(ctx, `preset:doc\0${apiId}\0${name}`, () => readGlobalPresetSnapshot(ctx.owner, apiId, name));
}

function readGlobalPresetStateCached(ctx, apiId, name, namespace) {
    return cachedVfsRead(
        ctx,
        `preset:state\0${apiId}\0${name}\0${namespace}`,
        () => readGlobalPresetStateSnapshot(ctx.owner, apiId, name, namespace),
    );
}

function listGlobalPresetNamesCached(ctx, apiId) {
    return cachedVfsRead(ctx, `preset:list\0${apiId}`, () => listGlobalPresetNames(ctx.owner, apiId));
}

function listPresetStateNamespacesCached(ctx, apiId, name) {
    return cachedVfsRead(
        ctx,
        `preset:state_ns\0${apiId}\0${name}`,
        () => listPresetStateNamespaces(ctx.owner, apiId, name),
    );
}

function resolveCurrentPresetSymlinkTargetCached(ctx) {
    return cachedVfsRead(ctx, 'preset:current_target', () => resolveCurrentPresetSymlinkTarget(ctx));
}

export async function readGlobalPresetSnapshot(owner, apiId, name) {
    const env = await getPreset(owner, apiId, name, { includeEnvelope: true });
    if (!env.exists) {
        return { existed: false, kind: 'json', value: null };
    }
    if (!env.valid) {
        throw vfsError('EIO', `Corrupted preset JSON at /preset/${apiId}/${name}.json: ${env.detail || 'invalid JSON'}`);
    }
    return { existed: true, kind: 'json', value: cloneJson(env.value) };
}

export async function writeGlobalPresetDirect(ctx, apiId, name, nextPreset, { skipLedger = false, skipGate = false } = {}) {
    assertValidApiId(apiId);
    assertNotBoundKey(name, `/preset/${apiId}/${name}.json`);
    if (!isPlainObject(nextPreset)) {
        throw vfsError('EINVAL', `Preset payload for /preset/${apiId}/${name}.json must be a JSON object`);
    }
    const normalized = apiId === 'openai' ? syncPresetPromptOrder(nextPreset) : cloneJson(nextPreset);
    const beforeSnapshot = await readGlobalPresetSnapshot(ctx.owner, apiId, name);
    await withVfsPersistentWrite(ctx.owner, async () => {
        await savePreset(ctx.owner, apiId, name, normalized, { syncGate: false });
    }, { skipGate });
    const afterSnapshot = await readGlobalPresetSnapshot(ctx.owner, apiId, name);
    await recordVfsMutation(ctx, {
        resourceId: `preset:${encodeResourceSeg(apiId)}:${encodeResourceSeg(name)}`,
        path: `/preset/${apiId}/${name}.json`,
        label: `Preset ${apiId}/${name}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'preset',
            target: { apiId, name },
            action: beforeSnapshot.existed ? 'write' : 'create',
        },
        skipLedger,
    });
}

async function capturePresetScopeSkills(owner, presetName) {
    const userRoot = normalizeVfsOwner(owner)?.directories?.root;
    if (typeof userRoot !== 'string' || !userRoot) return [];
    const repo = createSkillRepository(userRoot);
    const scope = { kind: 'preset', name: presetName };
    const entries = await repo.list({ scope });
    const captured = [];
    for (const entry of entries) {
        const files = await repo.listFiles({ scope, name: entry.name });
        const auxFiles = [];
        let skillMd = null;
        for (const f of files) {
            if (!isAllowedSkillRelPath(f.path)) continue;
            const text = f.buffer.toString('utf8');
            if (f.path === 'SKILL.md') skillMd = text;
            else auxFiles.push({ relPath: f.path, content: text });
        }
        captured.push({ skillName: entry.name, skillMd, auxFiles });
    }
    return captured;
}

export async function inspectGlobalPresetSurvivingChildren(owner, apiId, name) {
    const stateNamespaces = await listPresetStateNamespaces(owner, apiId, name);
    const skills = await capturePresetScopeSkills(owner, name);
    return {
        stateNamespaces,
        skillNames: skills.map(s => s.skillName),
    };
}

export async function deleteGlobalPresetDirect(ctx, apiId, name, { skipLedger = false, skipGate = false } = {}) {
    assertValidApiId(apiId);
    assertNotBoundKey(name, `/preset/${apiId}/${name}.json`);
    const beforeSnapshot = await readGlobalPresetSnapshot(ctx.owner, apiId, name);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Preset not found: /preset/${apiId}/${name}.json`);
    }

    // Snapshot cascaded preset states and preset-scoped skills before deletion.
    const stateNamespaces = await listPresetStateNamespaces(ctx.owner, apiId, name);
    const capturedStates = [];
    for (const ns of stateNamespaces) {
        const value = await getPresetState(ctx.owner, apiId, name, ns);
        if (value != null) {
            capturedStates.push({ ns, value: cloneJson(value) });
        }
    }
    const capturedSkills = await capturePresetScopeSkills(ctx.owner, name);

    await ctx.beforeSettingsWrite?.();
    const prevSettings = (await getSettings(ctx.owner)) || {};
    const prevOaiSettings = isPlainObject(prevSettings.oai_settings) ? cloneJson(prevSettings.oai_settings) : {};
    const prevPowerUser = isPlainObject(prevSettings.power_user) ? cloneJson(prevSettings.power_user) : {};

    let result;
    await withVfsPersistentWrite(ctx.owner, async () => {
        result = await deletePresetsBatch(ctx.owner, {
            apiId,
            names: [name],
            undoable: false,
            syncGate: false,
        });
    }, { skipGate });

    const settingsChanged = Array.isArray(result?.settingsDelta?.operations)
        && result.settingsDelta.operations.length > 0;
    const deletedSkills = capturedSkills.length > 0
        && (await capturePresetScopeSkills(ctx.owner, name)).length === 0;

    if (settingsChanged) {
        const nextSettings = (await getSettings(ctx.owner)) || {};
        const nextOaiSettings = isPlainObject(nextSettings.oai_settings) ? cloneJson(nextSettings.oai_settings) : {};
        const nextPowerUser = isPlainObject(nextSettings.power_user) ? cloneJson(nextSettings.power_user) : {};
        if (JSON.stringify(prevOaiSettings) !== JSON.stringify(nextOaiSettings)) {
            await recordVfsMutation(ctx, {
                resourceId: 'settings:chat_completion',
                path: '/settings/chat_completion.json',
                label: 'Chat Completion Settings',
                kind: 'json',
                beforeSnapshot: { existed: true, kind: 'json', value: prevOaiSettings },
                afterSnapshot: { existed: true, kind: 'json', value: nextOaiSettings },
                skipLedger,
            });
        }
        if (JSON.stringify(prevPowerUser) !== JSON.stringify(nextPowerUser)) {
            await recordVfsMutation(ctx, {
                resourceId: 'settings:power_user',
                path: '/settings/power_user.json',
                label: 'Power User Settings',
                kind: 'json',
                beforeSnapshot: { existed: true, kind: 'json', value: prevPowerUser },
                afterSnapshot: { existed: true, kind: 'json', value: nextPowerUser },
                skipLedger,
            });
        }
    }

    // Record order: settings ref cleanup -> aux skill files -> SKILL.md -> preset states -> preset doc.
    // Reverse-order revert: preset doc -> preset states -> SKILL.md (install) -> aux skill files -> settings refs.
    if (deletedSkills && capturedSkills.length > 0) {
        const scope = { kind: 'preset', name };
        const scopeEncoded = encodeScopePath(scope);
        for (const skill of capturedSkills) {
            for (const aux of skill.auxFiles) {
                await recordVfsMutation(ctx, {
                    resourceId: `skill:${encodeResourceSeg(scopeEncoded)}:${encodeResourceSeg(skill.skillName)}/${encodeResourceSeg(aux.relPath)}`,
                    path: `/skills/${scopeEncoded}/${skill.skillName}/${aux.relPath}`,
                    label: `Skill ${skill.skillName}/${aux.relPath}`,
                    kind: 'text',
                    beforeSnapshot: { existed: true, kind: 'text', value: aux.content },
                    afterSnapshot: { existed: false, kind: 'text', value: null },
                    event: { domain: 'skill', target: `${scopeEncoded}/${skill.skillName}/${aux.relPath}`, action: 'delete' },
                    skipLedger,
                });
            }
            if (skill.skillMd !== null) {
                await recordVfsMutation(ctx, {
                    resourceId: `skill:${encodeResourceSeg(scopeEncoded)}:${encodeResourceSeg(skill.skillName)}/${encodeResourceSeg('SKILL.md')}`,
                    path: `/skills/${scopeEncoded}/${skill.skillName}/SKILL.md`,
                    label: `Skill ${skill.skillName}/SKILL.md`,
                    kind: 'text',
                    beforeSnapshot: { existed: true, kind: 'text', value: skill.skillMd },
                    afterSnapshot: { existed: false, kind: 'text', value: null },
                    event: { domain: 'skill', target: `${scopeEncoded}/${skill.skillName}/SKILL.md`, action: 'delete' },
                    skipLedger,
                });
            }
        }
    }

    for (const { ns, value } of capturedStates) {
        await recordVfsMutation(ctx, {
            resourceId: `state:preset:${encodeResourceSeg(apiId)}:${encodeResourceSeg(name)}#${encodeResourceSeg(ns)}`,
            path: `/preset/state/${apiId}/${name}/${ns}.json`,
            label: `Preset State ${apiId}/${name}#${ns}`,
            kind: 'json',
            beforeSnapshot: { existed: true, kind: 'json', value },
            afterSnapshot: { existed: false, kind: 'json', value: null },
            event: { domain: 'preset_state', target: { apiId, name, namespace: ns }, action: 'delete' },
            skipLedger,
        });
    }

    await recordVfsMutation(ctx, {
        resourceId: `preset:${encodeResourceSeg(apiId)}:${encodeResourceSeg(name)}`,
        path: `/preset/${apiId}/${name}.json`,
        label: `Preset ${apiId}/${name}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: {
            domain: 'preset',
            target: { apiId, name },
            action: 'delete',
            ...(settingsChanged ? { settingsChanged: true } : {}),
        },
        skipLedger,
    });
}

export async function renameGlobalPresetDirect(ctx, apiId, oldName, newName, { skipLedger = false, skipGate = false } = {}) {
    assertValidApiId(apiId);
    assertNotBoundKey(oldName, `/preset/${apiId}/${oldName}.json`);
    assertNotBoundKey(newName, `/preset/${apiId}/${newName}.json`);
    const beforeOld = await readGlobalPresetSnapshot(ctx.owner, apiId, oldName);
    if (!beforeOld.existed) {
        throw vfsError('ENOENT', `Preset not found: /preset/${apiId}/${oldName}.json`);
    }
    if (oldName === newName) {
        return;
    }

    const beforeNew = await readGlobalPresetSnapshot(ctx.owner, apiId, newName);
    if (beforeNew.existed) {
        await deleteGlobalPresetDirect(ctx, apiId, newName, { skipLedger, skipGate });
    }

    const stateNamespaces = await listPresetStateNamespaces(ctx.owner, apiId, oldName);
    const capturedStates = [];
    for (const ns of stateNamespaces) {
        const value = await getPresetState(ctx.owner, apiId, oldName, ns);
        if (value != null) {
            capturedStates.push({ ns, value: cloneJson(value) });
        }
    }
    const capturedSkills = await capturePresetScopeSkills(ctx.owner, oldName);

    await ctx.beforeSettingsWrite?.();
    const prevSettings = (await getSettings(ctx.owner)) || {};
    const prevOaiSettings = isPlainObject(prevSettings.oai_settings) ? cloneJson(prevSettings.oai_settings) : {};
    const prevPowerUser = isPlainObject(prevSettings.power_user) ? cloneJson(prevSettings.power_user) : {};

    let result;
    await withVfsPersistentWrite(ctx.owner, async () => {
        result = await renamePreset(ctx.owner, {
            apiId,
            oldName,
            newName,
            syncGate: false,
        });
    }, { skipGate });

    const afterNew = await readGlobalPresetSnapshot(ctx.owner, apiId, newName);
    const settingsChanged = Array.isArray(result?.settingsDelta?.operations)
        && result.settingsDelta.operations.length > 0;
    const movedSkills = Boolean(result?.movedSkills) && capturedSkills.length > 0;

    if (settingsChanged) {
        const nextSettings = (await getSettings(ctx.owner)) || {};
        const nextOaiSettings = isPlainObject(nextSettings.oai_settings) ? cloneJson(nextSettings.oai_settings) : {};
        const nextPowerUser = isPlainObject(nextSettings.power_user) ? cloneJson(nextSettings.power_user) : {};
        if (JSON.stringify(prevOaiSettings) !== JSON.stringify(nextOaiSettings)) {
            await recordVfsMutation(ctx, {
                resourceId: 'settings:chat_completion',
                path: '/settings/chat_completion.json',
                label: 'Chat Completion Settings',
                kind: 'json',
                beforeSnapshot: { existed: true, kind: 'json', value: prevOaiSettings },
                afterSnapshot: { existed: true, kind: 'json', value: nextOaiSettings },
                skipLedger,
            });
        }
        if (JSON.stringify(prevPowerUser) !== JSON.stringify(nextPowerUser)) {
            await recordVfsMutation(ctx, {
                resourceId: 'settings:power_user',
                path: '/settings/power_user.json',
                label: 'Power User Settings',
                kind: 'json',
                beforeSnapshot: { existed: true, kind: 'json', value: prevPowerUser },
                afterSnapshot: { existed: true, kind: 'json', value: nextPowerUser },
                skipLedger,
            });
        }
    }

    if (movedSkills) {
        const oldScopeEncoded = encodeScopePath({ kind: 'preset', name: oldName });
        for (const skill of capturedSkills) {
            for (const aux of skill.auxFiles) {
                await recordVfsMutation(ctx, {
                    resourceId: `skill:${encodeResourceSeg(oldScopeEncoded)}:${encodeResourceSeg(skill.skillName)}/${encodeResourceSeg(aux.relPath)}`,
                    path: `/skills/${oldScopeEncoded}/${skill.skillName}/${aux.relPath}`,
                    label: `Skill ${skill.skillName}/${aux.relPath}`,
                    kind: 'text',
                    beforeSnapshot: { existed: true, kind: 'text', value: aux.content },
                    afterSnapshot: { existed: false, kind: 'text', value: null },
                    event: { domain: 'skill', target: `${oldScopeEncoded}/${skill.skillName}/${aux.relPath}`, action: 'delete' },
                    skipLedger,
                });
            }
            if (skill.skillMd !== null) {
                await recordVfsMutation(ctx, {
                    resourceId: `skill:${encodeResourceSeg(oldScopeEncoded)}:${encodeResourceSeg(skill.skillName)}/${encodeResourceSeg('SKILL.md')}`,
                    path: `/skills/${oldScopeEncoded}/${skill.skillName}/SKILL.md`,
                    label: `Skill ${skill.skillName}/SKILL.md`,
                    kind: 'text',
                    beforeSnapshot: { existed: true, kind: 'text', value: skill.skillMd },
                    afterSnapshot: { existed: false, kind: 'text', value: null },
                    event: { domain: 'skill', target: `${oldScopeEncoded}/${skill.skillName}/SKILL.md`, action: 'delete' },
                    skipLedger,
                });
            }
        }
    }

    for (const { ns, value } of capturedStates) {
        await recordVfsMutation(ctx, {
            resourceId: `state:preset:${encodeResourceSeg(apiId)}:${encodeResourceSeg(oldName)}#${encodeResourceSeg(ns)}`,
            path: `/preset/state/${apiId}/${oldName}/${ns}.json`,
            label: `Preset State ${apiId}/${oldName}#${ns}`,
            kind: 'json',
            beforeSnapshot: { existed: true, kind: 'json', value },
            afterSnapshot: { existed: false, kind: 'json', value: null },
            event: { domain: 'preset_state', target: { apiId, name: oldName, namespace: ns }, action: 'delete' },
            skipLedger,
        });
    }

    await recordVfsMutation(ctx, {
        resourceId: `preset:${encodeResourceSeg(apiId)}:${encodeResourceSeg(oldName)}`,
        path: `/preset/${apiId}/${oldName}.json`,
        label: `Preset ${apiId}/${oldName}`,
        kind: 'json',
        beforeSnapshot: beforeOld,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        skipLedger,
    });

    await recordVfsMutation(ctx, {
        resourceId: `preset:${encodeResourceSeg(apiId)}:${encodeResourceSeg(newName)}`,
        path: `/preset/${apiId}/${newName}.json`,
        label: `Preset ${apiId}/${newName}`,
        kind: 'json',
        beforeSnapshot: { existed: false, kind: 'json', value: null },
        afterSnapshot: afterNew,
        event: {
            domain: 'preset',
            target: { apiId, name: oldName, newName },
            action: 'rename',
            ...(result?.settingsDelta ? { settingsDelta: result.settingsDelta } : {}),
        },
        skipLedger,
    });

    for (const { ns, value } of capturedStates) {
        await recordVfsMutation(ctx, {
            resourceId: `state:preset:${encodeResourceSeg(apiId)}:${encodeResourceSeg(newName)}#${encodeResourceSeg(ns)}`,
            path: `/preset/state/${apiId}/${newName}/${ns}.json`,
            label: `Preset State ${apiId}/${newName}#${ns}`,
            kind: 'json',
            beforeSnapshot: { existed: false, kind: 'json', value: null },
            afterSnapshot: { existed: true, kind: 'json', value },
            event: { domain: 'preset_state', target: { apiId, name: newName, namespace: ns }, action: 'create' },
            skipLedger,
        });
    }

    if (movedSkills) {
        const newScopeEncoded = encodeScopePath({ kind: 'preset', name: newName });
        for (const skill of capturedSkills) {
            if (skill.skillMd !== null) {
                await recordVfsMutation(ctx, {
                    resourceId: `skill:${encodeResourceSeg(newScopeEncoded)}:${encodeResourceSeg(skill.skillName)}/${encodeResourceSeg('SKILL.md')}`,
                    path: `/skills/${newScopeEncoded}/${skill.skillName}/SKILL.md`,
                    label: `Skill ${skill.skillName}/SKILL.md`,
                    kind: 'text',
                    beforeSnapshot: { existed: false, kind: 'text', value: null },
                    afterSnapshot: { existed: true, kind: 'text', value: skill.skillMd },
                    event: { domain: 'skill', target: `${newScopeEncoded}/${skill.skillName}/SKILL.md`, action: 'create' },
                    skipLedger,
                });
            }
            for (const aux of skill.auxFiles) {
                await recordVfsMutation(ctx, {
                    resourceId: `skill:${encodeResourceSeg(newScopeEncoded)}:${encodeResourceSeg(skill.skillName)}/${encodeResourceSeg(aux.relPath)}`,
                    path: `/skills/${newScopeEncoded}/${skill.skillName}/${aux.relPath}`,
                    label: `Skill ${skill.skillName}/${aux.relPath}`,
                    kind: 'text',
                    beforeSnapshot: { existed: false, kind: 'text', value: null },
                    afterSnapshot: { existed: true, kind: 'text', value: aux.content },
                    event: { domain: 'skill', target: `${newScopeEncoded}/${skill.skillName}/${aux.relPath}`, action: 'create' },
                    skipLedger,
                });
            }
        }
    }
}

export async function readGlobalPresetStateSnapshot(owner, apiId, name, namespace) {
    const value = await getPresetState(owner, apiId, name, namespace);
    if (value == null) {
        return { existed: false, kind: 'json', value: null };
    }
    return { existed: true, kind: 'json', value: cloneJson(value) };
}

export async function writeGlobalPresetStateDirect(ctx, apiId, name, namespace, data, { skipLedger = false, skipGate = false } = {}) {
    assertValidApiId(apiId);
    assertNotBoundKey(name, `/preset/state/${apiId}/${name}/${namespace}.json`);
    if (!isPlainObject(data)) {
        throw vfsError('EINVAL', `Preset state must be a JSON object: /preset/state/${apiId}/${name}/${namespace}.json`);
    }
    const beforeSnapshot = await readGlobalPresetStateSnapshot(ctx.owner, apiId, name, namespace);
    await withVfsPersistentWrite(ctx.owner, async () => {
        await setPresetState(ctx.owner, apiId, name, namespace, data, { syncGate: false });
    }, { skipGate });
    const afterSnapshot = await readGlobalPresetStateSnapshot(ctx.owner, apiId, name, namespace);
    await recordVfsMutation(ctx, {
        resourceId: `state:preset:${encodeResourceSeg(apiId)}:${encodeResourceSeg(name)}#${encodeResourceSeg(namespace)}`,
        path: `/preset/state/${apiId}/${name}/${namespace}.json`,
        label: `Preset State ${apiId}/${name}#${namespace}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'preset_state',
            target: { apiId, name, namespace },
            action: beforeSnapshot.existed ? 'write' : 'create',
        },
        skipLedger,
    });
}

export async function deleteGlobalPresetStateDirect(ctx, apiId, name, namespace, { skipLedger = false, skipGate = false } = {}) {
    assertValidApiId(apiId);
    assertNotBoundKey(name, `/preset/state/${apiId}/${name}/${namespace}.json`);
    const beforeSnapshot = await readGlobalPresetStateSnapshot(ctx.owner, apiId, name, namespace);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Preset state not found: /preset/state/${apiId}/${name}/${namespace}.json`);
    }
    await withVfsPersistentWrite(ctx.owner, async () => {
        await deletePresetState(ctx.owner, apiId, name, namespace, { syncGate: false });
    }, { skipGate });
    await recordVfsMutation(ctx, {
        resourceId: `state:preset:${encodeResourceSeg(apiId)}:${encodeResourceSeg(name)}#${encodeResourceSeg(namespace)}`,
        path: `/preset/state/${apiId}/${name}/${namespace}.json`,
        label: `Preset State ${apiId}/${name}#${namespace}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: {
            domain: 'preset_state',
            target: { apiId, name, namespace },
            action: 'delete',
        },
        skipLedger,
    });
}

async function listGlobalPresetNames(owner, apiId) {
    const { names } = await listPresets(owner, apiId);
    return names.filter(name => !isBoundPresetStateKey(name));
}

export function createPresetMount(ctx) {
    return {
        async lstat(segs) {
            if (segs.length === 0) return makeDirStat();
            if (segs.length === 1 && segs[0] === 'current.json') {
                const target = await resolveCurrentPresetSymlinkTargetCached(ctx);
                if (!target) throw vfsError('ENOENT', 'No active preset');
                return makeSymlinkStat(target);
            }
            if (segs[0] === 'state') {
                if (segs.length === 1) return makeDirStat();
                const apiId = assertValidApiId(segs[1]);
                if (segs.length === 2) return makeDirStat();
                const presetName = segs[2];
                assertNotBoundKey(presetName, `/preset/${segs.join('/')}`);
                if (segs.length === 3) {
                    const names = await listGlobalPresetNamesCached(ctx, apiId);
                    const namespaces = await listPresetStateNamespacesCached(ctx, apiId, presetName);
                    if (!names.includes(presetName) && namespaces.length === 0) {
                        throw vfsError('ENOENT', `Preset state directory not found: /preset/${segs.join('/')}`);
                    }
                    return makeDirStat();
                }
                if (segs.length === 4) {
                    const ns = stripJsonSuffix(segs[3]);
                    if (!ns) throw vfsError('ENOENT', `Not found: /preset/${segs.join('/')}`);
                    const snap = await readGlobalPresetStateCached(ctx, apiId, presetName, ns);
                    if (!snap.existed) throw vfsError('ENOENT', `Not found: /preset/${segs.join('/')}`);
                    return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
                }
                throw vfsError('ENOENT', `Not found: /preset/${segs.join('/')}`);
            }

            const apiId = assertValidApiId(segs[0]);
            if (segs.length === 1) return makeDirStat();
            if (segs.length === 2) {
                const name = stripJsonSuffix(segs[1]);
                if (!name) throw vfsError('ENOENT', `Not found: /preset/${segs.join('/')}`);
                assertNotBoundKey(name, `/preset/${segs.join('/')}`);
                const snap = await readGlobalPresetCached(ctx, apiId, name);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: /preset/${segs.join('/')}`);
                return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
            }
            throw vfsError('ENOENT', `Not found: /preset/${segs.join('/')}`);
        },

        async readlink(segs) {
            if (segs.length === 1 && segs[0] === 'current.json') {
                const target = await resolveCurrentPresetSymlinkTargetCached(ctx);
                if (!target) throw vfsError('ENOENT', 'No active preset');
                return target;
            }
            throw vfsError('EINVAL', `Not a symlink: /preset/${segs.join('/')}`);
        },

        async readdir(segs) {
            if (segs.length === 0) {
                const entries = [];
                const target = await resolveCurrentPresetSymlinkTargetCached(ctx);
                if (target) entries.push(makeDirent('current.json', 'symlink'));
                entries.push(makeDirent('state', 'directory'));
                for (const apiId of CANONICAL_PRESET_API_IDS) {
                    entries.push(makeDirent(apiId, 'directory'));
                }
                return entries;
            }
            if (segs[0] === 'state') {
                if (segs.length === 1) {
                    return CANONICAL_PRESET_API_IDS.map(apiId => makeDirent(apiId, 'directory'));
                }
                const apiId = assertValidApiId(segs[1]);
                if (segs.length === 2) {
                    const names = await listGlobalPresetNamesCached(ctx, apiId);
                    return names.map(name => makeDirent(name, 'directory'));
                }
                if (segs.length === 3) {
                    const presetName = segs[2];
                    assertNotBoundKey(presetName, `/preset/${segs.join('/')}`);
                    const namespaces = await listPresetStateNamespacesCached(ctx, apiId, presetName);
                    return namespaces.map(ns => makeDirent(`${ns}.json`, 'file'));
                }
                throw vfsError('ENOTDIR', `Not a directory: /preset/${segs.join('/')}`);
            }

            const apiId = assertValidApiId(segs[0]);
            if (segs.length === 1) {
                const names = await listGlobalPresetNamesCached(ctx, apiId);
                return names.map(name => makeDirent(`${name}.json`, 'file'));
            }
            throw vfsError('ENOTDIR', `Not a directory: /preset/${segs.join('/')}`);
        },

        async readFile(segs) {
            if (segs[0] === 'state' && segs.length === 4) {
                const apiId = assertValidApiId(segs[1]);
                const presetName = segs[2];
                assertNotBoundKey(presetName, `/preset/${segs.join('/')}`);
                const ns = stripJsonSuffix(segs[3]);
                if (!ns) throw vfsError('ENOENT', `Not found: /preset/${segs.join('/')}`);
                const snap = await readGlobalPresetStateCached(ctx, apiId, presetName, ns);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: /preset/${segs.join('/')}`);
                return formatJson(snap.value);
            }
            if (segs.length === 2 && API_ID_SET.has(segs[0])) {
                const name = stripJsonSuffix(segs[1]);
                if (!name) throw vfsError('ENOENT', `Not found: /preset/${segs.join('/')}`);
                assertNotBoundKey(name, `/preset/${segs.join('/')}`);
                const snap = await readGlobalPresetCached(ctx, segs[0], name);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: /preset/${segs.join('/')}`);
                return formatJson(snap.value);
            }
            throw vfsError('ENOENT', `File not found: /preset/${segs.join('/')}`);
        },

        async writeFile(segs, content) {
            const fullPath = `/preset/${segs.join('/')}`;
            if (segs[0] === 'state' && segs.length === 4) {
                const apiId = assertValidApiId(segs[1]);
                const presetName = segs[2];
                assertNotBoundKey(presetName, fullPath);
                const ns = stripJsonSuffix(segs[3]);
                if (!ns) throw vfsError('EINVAL', `Preset state filename must end in .json: ${fullPath}`);
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writeGlobalPresetStateDirect(ctx, apiId, presetName, ns, parsed);
                return;
            }
            if (segs.length === 2 && API_ID_SET.has(segs[0])) {
                const name = stripJsonSuffix(segs[1]);
                if (!name) throw vfsError('EINVAL', `Preset filename must end in .json: ${fullPath}`);
                assertNotBoundKey(name, fullPath);
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writeGlobalPresetDirect(ctx, segs[0], name, parsed);
                return;
            }
            throw vfsError('EROFS', `Cannot write to ${fullPath}`);
        },

        assertCanRemoveFile(segs) {
            const fullPath = `/preset/${segs.join('/')}`;
            if (segs[0] === 'state' && segs.length === 4 && API_ID_SET.has(segs[1]) && stripJsonSuffix(segs[3])) {
                assertNotBoundKey(segs[2], fullPath);
                return;
            }
            if (segs.length === 2 && API_ID_SET.has(segs[0]) && stripJsonSuffix(segs[1])) {
                assertNotBoundKey(stripJsonSuffix(segs[1]), fullPath);
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async rm(segs) {
            const fullPath = `/preset/${segs.join('/')}`;
            if (segs[0] === 'state' && segs.length === 4) {
                const apiId = assertValidApiId(segs[1]);
                const presetName = segs[2];
                assertNotBoundKey(presetName, fullPath);
                const ns = stripJsonSuffix(segs[3]);
                if (!ns) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                await deleteGlobalPresetStateDirect(ctx, apiId, presetName, ns);
                return;
            }
            if (segs.length === 2 && API_ID_SET.has(segs[0])) {
                const name = stripJsonSuffix(segs[1]);
                if (!name) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                assertNotBoundKey(name, fullPath);
                await deleteGlobalPresetDirect(ctx, segs[0], name);
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async mv(srcSegs, dstSegs) {
            if (srcSegs.length === 2 && dstSegs.length === 2
                && API_ID_SET.has(srcSegs[0]) && srcSegs[0] === dstSegs[0]) {
                const oldName = stripJsonSuffix(srcSegs[1]);
                const newName = stripJsonSuffix(dstSegs[1]);
                if (!oldName || !newName) {
                    throw vfsError('EINVAL', 'Preset filenames must end in .json');
                }
                await renameGlobalPresetDirect(ctx, srcSegs[0], oldName, newName);
                return true;
            }
            return false;
        },
    };
}
