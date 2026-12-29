// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Targeted live cache invalidation and in-memory state rehydration for
 * `ai_vfs_mutated` frames delivered over `/api/ai/ws-bridge`.
 *
 * Strictly platform-layer: never statically imports any extension under
 * `public/scripts/extensions/*`. Extension hooks (e.g. `memory-graph`) are
 * invoked at runtime via `getExtensionApi(...)`.
 */

import { invalidateResourceReadsByPrefix } from '../resource-read.js';
import { invalidateCharacterResource } from '../character/resource-read.js';
import {
    invalidateWorldInfoListResourceReads,
    invalidateWorldInfoResourceReads,
} from '../lib/world-info-cache-coordinator.js';
import {
    invalidatePresetListResourceReads,
    invalidatePresetResourceReads,
} from '../lib/preset-resource-invalidation.js';
import { encodeBoundPresetStateKey } from '../lib/bound-preset-state-key.js';
import { clearPresetDeleted, markPresetDeleted } from '../util/preset-hydration.js';
import { invalidateStateResources } from '../state-resource.js';
import { invalidateFloorStateCache } from '../floor-state.js';
import {
    isGenerationRuntimeSettled,
    onGenerationRuntimeSettled,
} from '../state/generation-runtime-store.js';

function stripExt(name, ext) {
    const str = String(name || '').trim();
    if (!str) return '';
    return str.toLowerCase().endsWith(ext) ? str.slice(0, -ext.length) : str;
}

function buildActiveChatKey(ctx) {
    if (!ctx || typeof ctx !== 'object') return '';
    if (ctx.groupId) {
        const grp = Array.isArray(ctx.groups)
            ? ctx.groups.find((g) => String(g?.id) === String(ctx.groupId))
            : null;
        const chatId = stripExt(grp?.chat_id || ctx.getCurrentChatId?.() || ctx.chatId || '', '.jsonl');
        if (!chatId) return '';
        return `group:${String(ctx.groupId).trim()}/${chatId}`;
    }
    if (ctx.characterId !== undefined && ctx.characterId !== null && ctx.characterId !== '') {
        const ch = ctx.characters?.[ctx.characterId];
        const avatarDir = stripExt(ch?.avatar || '', '.png');
        const chatId = stripExt(ctx.getCurrentChatId?.() || ch?.chat || ctx.chatId || '', '.jsonl');
        if (!avatarDir || !chatId) return '';
        return `${avatarDir}/${chatId}`;
    }
    return '';
}

function parseChatKeyFromTarget(target, domain = '') {
    if (typeof target === 'string') {
        const raw = target.trim();
        if (!raw) return { chatKey: '', namespace: '' };
        // Direct chat / memory_graph string targets carry the raw chatKey verbatim
        // (chat filenames and character directory names may legitimately contain '#').
        if (domain === 'chat' || domain === 'memory_graph') {
            return { chatKey: raw.includes('/') ? raw : '', namespace: '' };
        }
        const hashIdx = raw.lastIndexOf('#');
        if (hashIdx > 0) {
            const left = raw.slice(0, hashIdx).trim();
            const right = raw.slice(hashIdx + 1).trim();
            return { chatKey: left.includes('/') ? left : '', namespace: right };
        }
        return { chatKey: raw.includes('/') ? raw : '', namespace: '' };
    }
    if (target && typeof target === 'object') {
        const explicitKey = typeof target.chatKey === 'string' ? target.chatKey.trim() : '';
        const namespace = typeof target.namespace === 'string' ? target.namespace.trim() : '';
        if (explicitKey) {
            return {
                chatKey: explicitKey,
                namespace,
            };
        }
        const chatId = stripExt(target.chatId || target.file_name || target.fileName || '', '.jsonl');
        if (target.isGroup || target.groupId) {
            const gid = String(target.groupId || target.id || '').trim();
            return {
                chatKey: gid && chatId ? `group:${gid}/${chatId}` : '',
                namespace,
            };
        }
        const av = stripExt(target.avatar || target.avatarUrl || target.avatar_url || '', '.png');
        return {
            chatKey: av && chatId ? `${av}/${chatId}` : '',
            namespace,
        };
    }
    return { chatKey: '', namespace: '' };
}

function chatTargetFromKey(chatKey) {
    if (!chatKey || typeof chatKey !== 'string') return null;
    const slashIdx = chatKey.indexOf('/');
    if (slashIdx <= 0 || slashIdx === chatKey.length - 1) return null;
    const prefix = chatKey.slice(0, slashIdx);
    const fileName = chatKey.slice(slashIdx + 1);
    if (prefix.startsWith('group:')) {
        return { is_group: true, id: fileName, groupId: prefix.slice('group:'.length) };
    }
    return { is_group: false, avatar_url: `${prefix}.png`, file_name: fileName };
}

/** @type {Map<string, { chatKey: string, reloadChat: boolean, floorStateNamespaces: Set<string>, invalidateAllFloorState: boolean, reloadMemoryGraph: boolean, mgUpserted: Set<string>, mgDeleted: Set<string>, mgSyncVectors: boolean, depsOverride: object }>} */
const deferredChatRehydrations = new Map();
/** @type {(() => void) | null} */
let unsubscribeRuntimeSettled = null;
/** @type {Set<() => void>} */
const eventSourceUnbinders = new Set();
/** @type {Set<object>} */
const boundEventSources = new Set();
let activeFlushCount = 0;
let flushScheduleSeq = 0;
let pendingFlushScheduleId = 0;
let flushSignalDuringActive = false;
let deferredClearEpoch = 0;

function unbindDeferredFlushListeners() {
    if (unsubscribeRuntimeSettled) {
        const unsub = unsubscribeRuntimeSettled;
        unsubscribeRuntimeSettled = null;
        unsub();
    }
    for (const unbind of eventSourceUnbinders) {
        try {
            unbind();
        } catch {
            // Ignore third-party emitter unbind error
        }
    }
    eventSourceUnbinders.clear();
    boundEventSources.clear();
}

function ensureDeferredFlushListenersBound(deps) {
    const subscribeSettled = deps?.onGenerationRuntimeSettled || onGenerationRuntimeSettled;
    if (!unsubscribeRuntimeSettled && typeof subscribeSettled === 'function') {
        unsubscribeRuntimeSettled = subscribeSettled(scheduleDeferredFlush);
    }

    const eventSource = deps?.eventSource;
    if (eventSource && typeof eventSource.on === 'function' && !boundEventSources.has(eventSource)) {
        boundEventSources.add(eventSource);
        const endEvents = [
            deps.eventTypes?.GENERATION_ENDED,
            deps.eventTypes?.GROUP_WRAPPER_FINISHED,
            deps.eventTypes?.MESSAGE_RECEIVED,
            deps.eventTypes?.CHARACTER_MESSAGE_RENDERED,
        ].filter(Boolean);
        for (const ev of endEvents) {
            eventSource.on(ev, scheduleDeferredFlush);
            eventSourceUnbinders.add(() => {
                if (typeof eventSource.off === 'function') {
                    eventSource.off(ev, scheduleDeferredFlush);
                } else if (typeof eventSource.removeListener === 'function') {
                    eventSource.removeListener(ev, scheduleDeferredFlush);
                }
            });
        }
    }
}

function scheduleDeferredFlush() {
    if (activeFlushCount > 0) {
        flushSignalDuringActive = true;
        return;
    }
    if (deferredChatRehydrations.size === 0) {
        unbindDeferredFlushListeners();
        return;
    }
    if (pendingFlushScheduleId !== 0) {
        return;
    }
    const scheduleId = ++flushScheduleSeq;
    const scheduledEpoch = deferredClearEpoch;
    pendingFlushScheduleId = scheduleId;
    queueMicrotask(() => {
        if (pendingFlushScheduleId !== scheduleId) {
            return;
        }
        pendingFlushScheduleId = 0;
        if (scheduledEpoch !== deferredClearEpoch) {
            return;
        }
        void flushDeferredChatRehydrations();
    });
}

/**
 * Unregisters active deferred-rehydration listeners and optionally clears
 * queued chat rehydrations (used on bridge client stop/dispose).
 *
 * @param {{ clearQueue?: boolean }} [options]
 */
export function disposeDeferredChatRehydrations({ clearQueue = false } = {}) {
    pendingFlushScheduleId = 0;
    flushSignalDuringActive = false;
    unbindDeferredFlushListeners();
    if (clearQueue) {
        deferredClearEpoch += 1;
        deferredChatRehydrations.clear();
    }
}

export function getPendingDeferredChatRehydrations() {
    return [...deferredChatRehydrations.keys()];
}

export async function flushDeferredChatRehydrations(depsOverride = {}) {
    if (deferredChatRehydrations.size === 0) {
        if (activeFlushCount === 0) {
            unbindDeferredFlushListeners();
        }
        return { flushed: 0, errors: [] };
    }
    const flushEpoch = deferredClearEpoch;
    const keys = [...deferredChatRehydrations.keys()];
    activeFlushCount += 1;
    let flushed = 0;
    const errors = [];

    try {
        for (const bucketKey of keys) {
            const snapshotItem = deferredChatRehydrations.get(bucketKey);
            if (!snapshotItem) continue;
            let mergedDeps = await resolveRuntimeDeps({ ...snapshotItem.depsOverride, ...depsOverride });
            if (flushEpoch !== deferredClearEpoch) {
                break;
            }
            let liveItem = deferredChatRehydrations.get(bucketKey);
            if (!liveItem) {
                continue;
            }
            if (liveItem.depsOverride !== snapshotItem.depsOverride) {
                mergedDeps = await resolveRuntimeDeps({ ...liveItem.depsOverride, ...depsOverride });
                if (flushEpoch !== deferredClearEpoch) {
                    break;
                }
                liveItem = deferredChatRehydrations.get(bucketKey);
                if (!liveItem) {
                    continue;
                }
            }
            if (mergedDeps.isGenerationInFlight()) {
                ensureDeferredFlushListenersBound(mergedDeps);
                continue;
            }
            deferredChatRehydrations.delete(bucketKey);
            const currentKey = mergedDeps.getActiveChatKey?.() || '';
            const matchesActive = !liveItem.chatKey || !currentKey || liveItem.chatKey === currentKey;
            if (!matchesActive) {
                continue;
            }
            try {
                const stateTarget = chatTargetFromKey(liveItem.chatKey);
                if (stateTarget) {
                    await mergedDeps.invalidateChatStateCache?.({ target: stateTarget });
                }
                if (liveItem.invalidateAllFloorState) {
                    mergedDeps.invalidateFloorStateCache(null);
                } else {
                    for (const ns of liveItem.floorStateNamespaces) {
                        mergedDeps.invalidateFloorStateCache(ns);
                    }
                }
                if (liveItem.reloadChat && mergedDeps.hasActiveChat()) {
                    await mergedDeps.reloadCurrentChat();
                    if (flushEpoch !== deferredClearEpoch) {
                        break;
                    }
                }
                if (liveItem.reloadMemoryGraph) {
                    const mgApi = mergedDeps.getExtensionApi('memory-graph');
                    if (mgApi && typeof mgApi.reloadActiveStore === 'function') {
                        await mgApi.reloadActiveStore();
                        if (flushEpoch !== deferredClearEpoch) {
                            break;
                        }
                    }
                    const upsertedNodeIds = [...liveItem.mgUpserted];
                    const deletedNodeIds = [...liveItem.mgDeleted];
                    if (
                        mgApi
                        && typeof mgApi.syncVectorsForMutation === 'function'
                        && (upsertedNodeIds.length > 0 || deletedNodeIds.length > 0 || liveItem.mgSyncVectors)
                    ) {
                        await mgApi.syncVectorsForMutation({
                            upsertedNodeIds,
                            deletedNodeIds,
                            ...(liveItem.mgSyncVectors ? { syncVectors: true } : {}),
                        });
                        if (flushEpoch !== deferredClearEpoch) {
                            break;
                        }
                    }
                }
                if (Array.isArray(liveItem.mutations) && liveItem.mutations.length > 0 && mergedDeps.eventTypes?.VFS_MUTATED) {
                    const deferredApplied = [...new Set(
                        liveItem.mutations
                            .map((m) => String(m?.domain || '').trim().toLowerCase())
                            .filter(Boolean),
                    )];
                    await mergedDeps.emitEvent(mergedDeps.eventTypes.VFS_MUTATED, {
                        mutations: liveItem.mutations,
                        applied: deferredApplied,
                        deferred: true,
                    });
                }
                flushed += 1;
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                console.error('[ai-bridge/rehydrate] Deferred chat rehydration failed:', err);
                errors.push({ domain: 'chat', error: message });
            }
        }
    } finally {
        activeFlushCount -= 1;
        if (activeFlushCount === 0) {
            const shouldReschedule = flushSignalDuringActive;
            flushSignalDuringActive = false;
            if (deferredChatRehydrations.size === 0) {
                unbindDeferredFlushListeners();
            } else if (shouldReschedule) {
                scheduleDeferredFlush();
            }
        }
    }
    return { flushed, errors };
}

function enqueueDeferredChatRehydration(chatKey, update, deps, depsOverride) {
    const bucketKey = chatKey || '__active__';
    let entry = deferredChatRehydrations.get(bucketKey);
    if (!entry) {
        entry = {
            chatKey: chatKey || '',
            reloadChat: false,
            floorStateNamespaces: new Set(),
            invalidateAllFloorState: false,
            reloadMemoryGraph: false,
            mgUpserted: new Set(),
            mgDeleted: new Set(),
            mgSyncVectors: false,
            mutations: [],
            depsOverride,
        };
        deferredChatRehydrations.set(bucketKey, entry);
    }
    if (update.reloadChat) entry.reloadChat = true;
    if (update.invalidateAllFloorState) entry.invalidateAllFloorState = true;
    if (update.floorStateNamespace) entry.floorStateNamespaces.add(update.floorStateNamespace);
    if (update.reloadMemoryGraph) entry.reloadMemoryGraph = true;
    if (Array.isArray(update.upsertedNodeIds)) {
        for (const id of update.upsertedNodeIds) entry.mgUpserted.add(id);
    }
    if (Array.isArray(update.deletedNodeIds)) {
        for (const id of update.deletedNodeIds) entry.mgDeleted.add(id);
    }
    if (update.syncVectors) entry.mgSyncVectors = true;
    if (update.mutation && typeof update.mutation === 'object') {
        entry.mutations.push(update.mutation);
    }
    entry.depsOverride = depsOverride;

    ensureDeferredFlushListenersBound(deps);
}

function normalizeTargetAvatar(target) {
    if (typeof target === 'string') return target.trim();
    if (target && typeof target === 'object') {
        return String(target.avatar || target.avatarUrl || '').trim();
    }
    return '';
}

function normalizeTargetBookName(target) {
    if (typeof target === 'string') return target.trim();
    if (target && typeof target === 'object') {
        return String(target.name || target.book || '').trim();
    }
    return '';
}

function normalizePresetTarget(target) {
    if (typeof target === 'string') {
        const idx = target.indexOf(':');
        if (idx > 0) {
            return { apiId: target.slice(0, idx).trim(), name: target.slice(idx + 1).trim(), newName: '', avatar: '', namespace: '' };
        }
        return { apiId: 'openai', name: target.trim(), newName: '', avatar: '', namespace: '' };
    }
    if (target && typeof target === 'object') {
        return {
            apiId: String(target.apiId || target.collection || 'openai').trim() || 'openai',
            name: String(target.name || target.presetName || '').trim(),
            newName: String(target.newName || '').trim(),
            avatar: String(target.avatar || '').trim(),
            namespace: String(target.namespace || '').trim(),
        };
    }
    return { apiId: 'openai', name: '', newName: '', avatar: '', namespace: '' };
}

function extractDeltaOps(settingsDelta) {
    if (Array.isArray(settingsDelta)) return settingsDelta;
    if (Array.isArray(settingsDelta?.operations)) return settingsDelta.operations;
    return [];
}

/**
 * Resolves live browser runtime dependencies lazily so this module remains
 * importable in unit tests without pulling in the full `script.js` boot graph.
 */
async function resolveRuntimeDeps(overrides = {}) {
    const ctx = typeof overrides.getContext === 'function'
        ? overrides.getContext()
        : globalThis.Luker?.getContext?.() || null;

    let worldInfoMod = null;
    const ensureWorldInfoMod = async () => {
        if (!worldInfoMod) {
            worldInfoMod = await import('../world-info.js');
        }
        return worldInfoMod;
    };

    let openaiMod = null;
    const ensureOpenaiMod = async () => {
        if (!openaiMod) {
            openaiMod = await import('../openai.js');
        }
        return openaiMod;
    };

    let presetManagerMod = null;
    const ensurePresetManagerMod = async () => {
        if (!presetManagerMod) {
            presetManagerMod = await import('../preset-manager.js');
        }
        return presetManagerMod;
    };

    let scriptMod = null;
    const ensureScriptMod = async () => {
        if (!scriptMod) {
            scriptMod = await import('../../script.js');
        }
        return scriptMod;
    };

    let powerUserMod = null;
    const ensurePowerUserMod = async () => {
        if (!powerUserMod) {
            powerUserMod = await import('../power-user.js');
        }
        return powerUserMod;
    };

    let fontLibraryMod = null;
    const ensureFontLibraryMod = async () => {
        if (!fontLibraryMod) {
            fontLibraryMod = await import('../font-library.js');
        }
        return fontLibraryMod;
    };

    let backgroundsMod = null;
    const ensureBackgroundsMod = async () => {
        if (!backgroundsMod) {
            backgroundsMod = await import('../backgrounds.js');
        }
        return backgroundsMod;
    };

    let personasMod = null;
    const ensurePersonasMod = async () => {
        if (!personasMod) {
            personasMod = await import('../personas.js');
        }
        return personasMod;
    };

    const getOpenaiMod = async () => overrides.openaiMod || (await ensureOpenaiMod());

    const selectSelectedCharacter = overrides.selectSelectedCharacter || (async (chid, options = { switchMenu: false }) => {
        const mod = await ensureScriptMod();
        mod.select_selected_character?.(chid, options);
    });

    const captureBoundPresetPreviousBody = async (avatar, name) => {
        const mod = await getOpenaiMod();
        const ghost = mod?.getActiveCardBoundGhostSnapshot?.();
        const fromGhost = ghost && ghost.body && (!name || ghost.name === name) ? ghost.body : null;
        const fromStored = name && avatar
            ? ctx?.presets?.getStored?.({
                collection: 'openai',
                name,
                origin: { kind: 'character', avatar },
            })?.body
            : null;
        return structuredClone(fromGhost || fromStored || {});
    };

    const syncActiveBoundPresetForCharacter = async (avatar, name, previousBody) => {
        if (!avatar || !name) return;
        const selected = ctx?.presets?.getSelected?.('openai');
        const isSelected = Boolean(
            selected?.origin?.kind === 'character'
            && selected.origin.avatar === avatar
            && selected.name === name,
        );
        if (!isSelected) return;
        const mod = await getOpenaiMod();
        const stored = ctx?.presets?.getStored?.({
            collection: 'openai',
            name,
            origin: { kind: 'character', avatar },
        });
        if (stored?.body && typeof mod?.syncSavedCharacterBoundPreset === 'function') {
            await mod.syncSavedCharacterBoundPreset({
                name,
                previousBody: structuredClone(previousBody || {}),
                body: structuredClone(stored.body),
            });
        }
        mod?.promptManager?.render?.(false);
    };

    return {
        invalidateResourceReadsByPrefix: overrides.invalidateResourceReadsByPrefix || invalidateResourceReadsByPrefix,
        invalidateStateResources: overrides.invalidateStateResources || invalidateStateResources,
        invalidatePresetResourceReads: overrides.invalidatePresetResourceReads || invalidatePresetResourceReads,
        invalidatePresetListResourceReads: overrides.invalidatePresetListResourceReads || invalidatePresetListResourceReads,
        invalidatePresetStateCache: overrides.invalidatePresetStateCache
            || ((opts) => ctx?.invalidatePresetStateCache?.(opts)),
        invalidateWorldInfoResourceReads: overrides.invalidateWorldInfoResourceReads || invalidateWorldInfoResourceReads,
        invalidateWorldInfoListResourceReads: overrides.invalidateWorldInfoListResourceReads || invalidateWorldInfoListResourceReads,
        reconcileServerSettingsDelta: overrides.reconcileServerSettingsDelta
            || ((ops) => ctx?.reconcileServerSettingsDelta?.(ops)),
        invalidateCharacterResource: overrides.invalidateCharacterResource || invalidateCharacterResource,
        refreshCharacterList: overrides.refreshCharacterList || (async () => {
            if (typeof ctx?.getCharacters === 'function') {
                await ctx.getCharacters();
            }
        }),
        refreshCharacter: overrides.refreshCharacter || (async (avatar) => {
            if (!avatar || typeof ctx?.getOneCharacter !== 'function') return;
            const selected = ctx?.presets?.getSelected?.('openai');
            const activeBoundName = selected?.origin?.kind === 'character' && selected.origin.avatar === avatar
                ? String(selected.name || '')
                : '';
            const previousBoundBody = activeBoundName
                ? await captureBoundPresetPreviousBody(avatar, activeBoundName)
                : null;

            await ctx.getOneCharacter(avatar, { preserveChat: true });

            const activeChid = ctx?.characterId;
            const isActiveCharacter = activeChid !== undefined
                && activeChid !== null
                && activeChid !== ''
                && ctx?.characters?.[activeChid]?.avatar === avatar;
            if (isActiveCharacter) {
                await selectSelectedCharacter(activeChid, { switchMenu: false });
            }
            if (activeBoundName) {
                await syncActiveBoundPresetForCharacter(avatar, activeBoundName, previousBoundBody);
            }
        }),
        refreshCharacterBoundPreset: overrides.refreshCharacterBoundPreset || (async ({ avatar, name }) => {
            const selected = ctx?.presets?.getSelected?.('openai');
            const targetName = String(
                name || (selected?.origin?.kind === 'character' && selected.origin.avatar === avatar ? selected.name : ''),
            ).trim();
            const previousBody = avatar && targetName
                ? await captureBoundPresetPreviousBody(avatar, targetName)
                : {};

            if (avatar && typeof ctx?.getOneCharacter === 'function') {
                await ctx.getOneCharacter(avatar, { preserveChat: true });
            }

            if (avatar && targetName) {
                await syncActiveBoundPresetForCharacter(avatar, targetName, previousBody);
            }
        }),
        refreshPreset: overrides.refreshPreset || (async ({ apiId = 'openai', name = '' }) => {
            if (!name) return;
            const pmMod = await ensurePresetManagerMod();
            const manager = pmMod.getPresetManager?.(apiId);
            const selectedName = manager?.getSelectedPresetName?.();
            const isGlobalSelected = Boolean(
                selectedName
                && selectedName === name
                && manager?.getSelectedPresetOrigin?.()?.kind !== 'character',
            );
            if (typeof ctx?.presets?.readDocument === 'function') {
                const doc = await ctx.presets.readDocument(apiId, name);
                const body = doc?.preset || doc;
                if (body && typeof body === 'object' && typeof manager?.updateList === 'function') {
                    manager.updateList(name, body, { select: isGlobalSelected });
                }
            }
            if (isGlobalSelected && apiId === 'openai') {
                const mod = await ensureOpenaiMod();
                mod.promptManager?.render?.(false);
            }
        }),
        removeDeletedPreset: overrides.removeDeletedPreset || (async ({ apiId = 'openai', name = '' }) => {
            if (!name) return;
            const pmMod = await ensurePresetManagerMod();
            const manager = overrides.getPresetManager?.(apiId) || pmMod.getPresetManager?.(apiId);
            const selectedName = manager?.getSelectedPresetName?.();
            const isGlobalSelected = Boolean(
                selectedName
                && selectedName === name
                && manager?.getSelectedPresetOrigin?.()?.kind !== 'character',
            );
            manager?._removeDeletedPresetsFromLocalState?.([name], { switchPresets: isGlobalSelected });
            if (isGlobalSelected && apiId === 'openai') {
                const mod = await ensureOpenaiMod();
                mod.promptManager?.render?.(false);
            }
        }),
        renamePreset: overrides.renamePreset || (async ({ apiId = 'openai', oldName = '', newName = '' }) => {
            if (!oldName || !newName) return;
            const pmMod = await ensurePresetManagerMod();
            const manager = overrides.getPresetManager?.(apiId) || pmMod.getPresetManager?.(apiId);
            const selectedName = manager?.getSelectedPresetName?.();
            const isGlobalSelected = Boolean(
                selectedName
                && selectedName === oldName
                && manager?.getSelectedPresetOrigin?.()?.kind !== 'character',
            );
            markPresetDeleted(apiId, oldName);
            clearPresetDeleted(apiId, newName);
            manager?.updatePresetNameInGroups?.(oldName, newName);
            manager?._removeDeletedPresetsFromLocalState?.([oldName], { switchPresets: false });
            if (typeof ctx?.presets?.readDocument === 'function') {
                const doc = await ctx.presets.readDocument(apiId, newName);
                const body = doc?.preset || doc;
                if (body && typeof body === 'object' && typeof manager?.updateList === 'function') {
                    manager.updateList(newName, body, { select: isGlobalSelected });
                }
            }
            manager?.rebuildSelectWithGroups?.();
            if (isGlobalSelected && apiId === 'openai') {
                const mod = await ensureOpenaiMod();
                mod.promptManager?.render?.(false);
            }
        }),
        refreshQuickReplySet: overrides.refreshQuickReplySet || (async ({ name = '', action = 'write' }) => {
            const qrApi = globalThis.quickReplyApi;
            if (!qrApi || !name) return;
            const existing = qrApi.getSetByName?.(name) || null;
            const existingCtor = existing?.constructor
                || qrApi.settingsUi?.currentQrSet?.constructor
                || (typeof qrApi.listSets === 'function' && qrApi.listSets().length > 0
                    ? qrApi.getSetByName?.(qrApi.listSets()[0])?.constructor
                    : null);
            const list = Array.isArray(existingCtor?.list) ? existingCtor.list : null;
            if (action === 'delete') {
                if (existing && list) {
                    const idx = list.indexOf(existing);
                    if (idx !== -1) list.splice(idx, 1);
                }
                qrApi.settingsUi?.rerender?.();
                return;
            }
            const namedMod = await import('../named-resource-read.js');
            const setList = await namedMod.loadNamedDocumentCollection?.('quickReplies');
            const freshDoc = Array.isArray(setList)
                ? setList.find((s) => s && String(s.name || '') === name)
                : null;
            if (!freshDoc || !list || typeof existingCtor?.from !== 'function') {
                qrApi.settingsUi?.rerender?.();
                return;
            }
            const rebuilt = existingCtor.from(structuredClone(freshDoc));
            rebuilt.init?.();
            const idx = existing ? list.indexOf(existing) : list.findIndex((it) => it?.name === name);
            if (idx !== -1) {
                list.splice(idx, 1, rebuilt);
            } else {
                list.push(rebuilt);
            }
            qrApi.settingsUi?.rerender?.();
        }),
        refreshRegexPanel: overrides.refreshRegexPanel || (() => ctx?.regex?.refreshPanel?.()),
        refreshGroups: overrides.refreshGroups || (async () => {
            if (typeof ctx?.getGroups === 'function') {
                await ctx.getGroups();
            }
        }),
        invalidateChatStateCache: overrides.invalidateChatStateCache
            || ((opts) => ctx?.invalidateChatStateCache?.(opts)),
        getActiveChatKey: overrides.getActiveChatKey || (() => buildActiveChatKey(ctx)),
        worldInfoCache: overrides.worldInfoCache || null,
        evictWorldInfoCache: overrides.evictWorldInfoCache || (async (bookName) => {
            if (overrides.worldInfoCache) {
                if (bookName) {
                    overrides.worldInfoCache.delete(bookName);
                } else {
                    overrides.worldInfoCache.clear();
                }
                return;
            }
            const mod = await ensureWorldInfoMod();
            if (typeof mod?.evictWorldInfoCache === 'function') {
                mod.evictWorldInfoCache(bookName);
                return;
            }
            const cache = mod?.worldInfoCache;
            if (!cache) return;
            if (bookName) {
                cache.delete(bookName);
            } else {
                cache.clear();
            }
        }),
        updateWorldInfoList: overrides.updateWorldInfoList || (async () => {
            const mod = await ensureWorldInfoMod();
            await mod.updateWorldInfoList?.();
        }),
        getOpenWorldInfoEditorBook: overrides.getOpenWorldInfoEditorBook || (() => {
            if (typeof document === 'undefined') return '';
            const select = document.getElementById('world_editor_select');
            if (!select) return '';
            const opt = select.selectedOptions?.[0];
            return opt ? String(opt.textContent || '').trim() : '';
        }),
        reloadWorldInfoEditor: overrides.reloadWorldInfoEditor || (async (bookName, loadIfNotSelected = false) => {
            const mod = await ensureWorldInfoMod();
            mod.reloadEditor?.(bookName, loadIfNotSelected);
        }),
        refreshWorldInfoSettingsUi: overrides.refreshWorldInfoSettingsUi || (async (ops = []) => {
            const mod = await ensureWorldInfoMod();
            mod.rehydrateWorldInfoSettingsFromDelta?.(ops);
            await mod.updateWorldInfoList?.();
        }),
        refreshTheme: overrides.refreshTheme || (async (info) => {
            const mod = await ensurePowerUserMod();
            await mod.rehydrateThemeFromServer?.(info);
        }),
        refreshPowerUserUi: overrides.refreshPowerUserUi || (async (ops = []) => {
            const mod = await ensurePowerUserMod();
            await mod.rehydratePowerUserFromSettingsDelta?.(ops);
        }),
        refreshMovingUi: overrides.refreshMovingUi || (async () => {
            const mod = await ensurePowerUserMod();
            await mod.rehydrateMovingUiFromServer?.();
        }),
        refreshOpenAiSettingsUi: overrides.refreshOpenAiSettingsUi || (async () => {
            const mod = await ensureOpenaiMod();
            mod.syncOpenAiSettingsControlsFromMemory?.();
        }),
        refreshUserAvatar: overrides.refreshUserAvatar || (async () => {
            const mod = await ensurePersonasMod();
            if (typeof mod?.initUserAvatar === 'function') {
                mod.initUserAvatar(mod.user_avatar);
            }
        }),
        refreshFonts: overrides.refreshFonts || (async () => {
            const mod = await ensureFontLibraryMod();
            await mod.refreshUserFonts?.();
        }),
        refreshBackgrounds: overrides.refreshBackgrounds || (async () => {
            const mod = await ensureBackgroundsMod();
            await mod.getBackgrounds?.();
        }),
        refreshAvatars: overrides.refreshAvatars || (async () => {
            const mod = await ensurePersonasMod();
            await mod.getUserAvatars?.(true);
        }),
        invalidateFloorStateCache: overrides.invalidateFloorStateCache || invalidateFloorStateCache,
        isGenerationInFlight: overrides.isGenerationInFlight
            || (() => Boolean(
                ctx?.isGenerating?.()
                || ctx?.streamingProcessor
                || !isGenerationRuntimeSettled(),
            )),
        onGenerationRuntimeSettled: overrides.onGenerationRuntimeSettled || onGenerationRuntimeSettled,
        hasActiveChat: overrides.hasActiveChat || (() => Boolean(ctx?.getCurrentChatId?.() || ctx?.chatId)),
        reloadCurrentChat: overrides.reloadCurrentChat || (async () => {
            if (typeof ctx?.reloadCurrentChat === 'function') {
                await ctx.reloadCurrentChat();
            }
        }),
        getExtensionApi: overrides.getExtensionApi || ((name) => ctx?.getExtensionApi?.(name) || null),
        emitEvent: overrides.emitEvent || (async (eventName, ...args) => {
            if (eventName && typeof ctx?.eventSource?.emit === 'function') {
                await ctx.eventSource.emit(eventName, ...args);
            }
        }),
        eventSource: overrides.eventSource || ctx?.eventSource || null,
        eventTypes: overrides.eventTypes || ctx?.eventTypes || {},
    };
}

/**
 * Applies targeted cache invalidation and in-memory state rehydration for a
 * batch of server-emitted VFS mutation descriptors without triggering a full
 * page reload.
 *
 * @param {Array<{ domain: string, target?: any, action?: string, settingsDelta?: any, meta?: any }>} mutations
 * @param {object} [depsOverride]
 * @returns {Promise<{ applied: string[], errors: Array<{ domain: string, error: string }> }>}
 */
export async function rehydrateMutations(mutations, depsOverride = {}) {
    const list = Array.isArray(mutations) ? mutations.filter(Boolean) : [];
    if (list.length === 0) {
        return { applied: [], errors: [] };
    }

    const deps = await resolveRuntimeDeps(depsOverride);
    const applied = [];
    const errors = [];

    let shouldEmitSettingsUpdated = false;
    let shouldEmitWorldInfoSettingsUpdated = false;
    let shouldRefreshRegexPanel = false;
    let shouldReloadCurrentChat = false;
    let reloadCurrentChatKey = '';
    const touchedSettingsDeltaOps = [];
    let sawThemeMutation = false;
    const editedCharacterAvatars = new Set();
    const presetEventsToEmit = new Map();
    const presetRenamedEventsToEmit = new Map();
    const presetDeletedEventsToEmit = new Map();
    const worldbooksToRefresh = new Set();
    let sawWorldbookMutation = false;

    const activeChatKey = String(deps.getActiveChatKey?.() || '').trim();
    const matchesActiveChat = (mutationChatKey) => {
        if (!mutationChatKey || !activeChatKey) return true;
        return mutationChatKey === activeChatKey;
    };

    const applyEmbeddedSettingsDelta = (mutation) => {
        const deltaOps = extractDeltaOps(mutation.settingsDelta);
        if (deltaOps.length > 0) {
            deps.invalidateResourceReadsByPrefix('/api/settings/');
            if (typeof deps.reconcileServerSettingsDelta === 'function') {
                deps.reconcileServerSettingsDelta(deltaOps);
            }
            touchedSettingsDeltaOps.push(...deltaOps);
            shouldEmitSettingsUpdated = true;
        }
    };

    for (const mutation of list) {
        const domain = String(mutation.domain || '').trim().toLowerCase();
        const action = String(mutation.action || '').trim().toLowerCase();
        const target = mutation.target;
        const meta = mutation.meta && typeof mutation.meta === 'object' ? mutation.meta : {};

        try {
            switch (domain) {
                case 'settings':
                case 'ext_settings':
                case 'regex_allowlist':
                case 'regex:global':
                case 'regex_global': {
                    deps.invalidateResourceReadsByPrefix('/api/settings/');
                    const deltaOps = extractDeltaOps(mutation.settingsDelta);
                    if (deltaOps.length > 0) {
                        if (typeof deps.reconcileServerSettingsDelta === 'function') {
                            deps.reconcileServerSettingsDelta(deltaOps);
                        }
                        touchedSettingsDeltaOps.push(...deltaOps);
                    }
                    shouldEmitSettingsUpdated = true;
                    if (
                        domain === 'regex_allowlist'
                        || domain === 'regex:global'
                        || domain === 'regex_global'
                        || (domain === 'ext_settings' && String(target || '') === 'regex')
                    ) {
                        shouldRefreshRegexPanel = true;
                    }
                    applied.push(domain);
                    break;
                }

                case 'theme': {
                    deps.invalidateResourceReadsByPrefix('/api/themes/');
                    applyEmbeddedSettingsDelta(mutation);
                    sawThemeMutation = true;
                    const themeTarget = target && typeof target === 'object'
                        ? {
                            action: action || 'write',
                            name: String(target.name || '').trim(),
                            newName: String(target.newName || '').trim(),
                            source: target.source ? String(target.source).trim() : undefined,
                        }
                        : {
                            action: action || 'write',
                            name: typeof target === 'string' ? target.trim() : '',
                        };
                    await deps.refreshTheme?.(themeTarget);
                    applied.push(domain);
                    break;
                }

                case 'admin_config': {
                    applied.push(domain);
                    break;
                }

                case 'global_state': {
                    const ns = typeof target === 'string'
                        ? target.trim()
                        : String(target?.namespace || target?.name || '').trim();
                    await deps.invalidateStateResources('/api/state/get', {}, ns ? [ns] : undefined);
                    applied.push(domain);
                    break;
                }

                case 'quick_reply': {
                    deps.invalidateResourceReadsByPrefix('/api/quick-replies');
                    const qrName = typeof target === 'string'
                        ? target.trim()
                        : String(target?.name || '').trim();
                    if (qrName && typeof deps.refreshQuickReplySet === 'function') {
                        await deps.refreshQuickReplySet({ name: qrName, action: action || 'write' });
                    }
                    applied.push(domain);
                    break;
                }

                case 'comfy_workflow': {
                    deps.invalidateResourceReadsByPrefix('/api/sd/');
                    const sdApi = deps.getExtensionApi?.('sd');
                    if (sdApi && typeof sdApi.refreshComfyWorkflows === 'function') {
                        await sdApi.refreshComfyWorkflows();
                    }
                    applied.push(domain);
                    break;
                }

                case 'moving_ui': {
                    deps.invalidateResourceReadsByPrefix('/api/moving-ui');
                    applyEmbeddedSettingsDelta(mutation);
                    if (typeof deps.refreshMovingUi === 'function') {
                        await deps.refreshMovingUi({ name: String(target || ''), action: action || 'write' });
                    }
                    shouldEmitSettingsUpdated = true;
                    applied.push(domain);
                    break;
                }

                case 'card_app': {
                    deps.invalidateResourceReadsByPrefix('/api/card-apps/');
                    const cardAppApi = deps.getExtensionApi?.('card-app');
                    const targetCharId = target && typeof target === 'object'
                        ? String(target.charId || '').trim()
                        : '';
                    if (cardAppApi && typeof cardAppApi.reloadCardApp === 'function' && cardAppApi.isActive?.()) {
                        const activeCharId = String(cardAppApi.getCharId?.() || '').trim();
                        if (!targetCharId || !activeCharId || activeCharId === targetCharId) {
                            await cardAppApi.reloadCardApp();
                        }
                    }
                    applied.push(domain);
                    break;
                }

                case 'group': {
                    deps.invalidateResourceReadsByPrefix('/api/groups/');
                    applyEmbeddedSettingsDelta(mutation);
                    if (typeof deps.refreshGroups === 'function') {
                        await deps.refreshGroups();
                    }
                    applied.push(domain);
                    break;
                }

                case 'character': {
                    applyEmbeddedSettingsDelta(mutation);
                    const avatar = normalizeTargetAvatar(target);
                    const newAvatar = target && typeof target === 'object'
                        ? String(target.newAvatar || '').trim()
                        : '';
                    if (action === 'create' || action === 'delete' || action === 'rename' || avatar === '*') {
                        deps.invalidateResourceReadsByPrefix('/api/characters/');
                        if (avatar && avatar !== '*') {
                            await deps.invalidateCharacterResource(avatar);
                        }
                        if (newAvatar) {
                            await deps.invalidateCharacterResource(newAvatar);
                        }
                        if (typeof deps.refreshCharacterList === 'function') {
                            await deps.refreshCharacterList();
                        }
                        if (action === 'rename' && newAvatar) {
                            editedCharacterAvatars.add(newAvatar);
                        } else if (action === 'create' && avatar && avatar !== '*') {
                            editedCharacterAvatars.add(avatar);
                        }
                        shouldRefreshRegexPanel = true;
                    } else if (avatar) {
                        await deps.invalidateCharacterResource(avatar);
                        await deps.refreshCharacter(avatar);
                        editedCharacterAvatars.add(avatar);
                        shouldRefreshRegexPanel = true;
                    }
                    applied.push(domain);
                    break;
                }

                case 'character_state': {
                    const avatar = normalizeTargetAvatar(target);
                    const ns = target && typeof target === 'object' ? String(target.namespace || '').trim() : '';
                    await deps.invalidateStateResources(
                        '/api/characters/state/get',
                        avatar ? { avatar } : {},
                        ns ? [ns] : undefined,
                    );
                    applied.push(domain);
                    break;
                }

                case 'bound_preset': {
                    const presetInfo = normalizePresetTarget(target);
                    if (presetInfo.avatar) {
                        await deps.invalidateCharacterResource(presetInfo.avatar);
                    }
                    await deps.refreshCharacterBoundPreset({
                        avatar: presetInfo.avatar,
                        name: presetInfo.name,
                    });
                    shouldRefreshRegexPanel = true;
                    applied.push(domain);
                    break;
                }

                case 'preset': {
                    applyEmbeddedSettingsDelta(mutation);
                    const presetInfo = normalizePresetTarget(target);
                    if (action === 'rename' && presetInfo.name && presetInfo.newName) {
                        deps.invalidatePresetResourceReads(presetInfo.apiId, [presetInfo.name, presetInfo.newName]);
                        deps.invalidatePresetListResourceReads(presetInfo.apiId);
                        await deps.invalidatePresetStateCache?.({
                            target: { apiId: presetInfo.apiId, name: presetInfo.name },
                        });
                        await deps.invalidatePresetStateCache?.({
                            target: { apiId: presetInfo.apiId, name: presetInfo.newName },
                        });
                        await deps.renamePreset({
                            apiId: presetInfo.apiId,
                            oldName: presetInfo.name,
                            newName: presetInfo.newName,
                        });
                        presetRenamedEventsToEmit.set(`${presetInfo.apiId}:${presetInfo.name}->${presetInfo.newName}`, {
                            apiId: presetInfo.apiId,
                            oldName: presetInfo.name,
                            newName: presetInfo.newName,
                        });
                        shouldRefreshRegexPanel = true;
                    } else if (presetInfo.name) {
                        deps.invalidatePresetResourceReads(presetInfo.apiId, presetInfo.name);
                        if (action === 'delete' || action === 'create') {
                            deps.invalidatePresetListResourceReads(presetInfo.apiId);
                        }
                        if (action === 'delete') {
                            await deps.invalidatePresetStateCache?.({
                                target: { apiId: presetInfo.apiId, name: presetInfo.name },
                            });
                            await deps.removeDeletedPreset({ apiId: presetInfo.apiId, name: presetInfo.name });
                            presetDeletedEventsToEmit.set(`${presetInfo.apiId}:${presetInfo.name}`, {
                                apiId: presetInfo.apiId,
                                name: presetInfo.name,
                            });
                        } else {
                            await deps.refreshPreset({ apiId: presetInfo.apiId, name: presetInfo.name });
                            presetEventsToEmit.set(`${presetInfo.apiId}:${presetInfo.name}`, {
                                apiId: presetInfo.apiId,
                                name: presetInfo.name,
                            });
                        }
                        shouldRefreshRegexPanel = true;
                    } else {
                        deps.invalidatePresetListResourceReads(presetInfo.apiId);
                    }
                    applied.push(domain);
                    break;
                }

                case 'preset_state': {
                    applyEmbeddedSettingsDelta(mutation);
                    const presetInfo = normalizePresetTarget(target);
                    const namespaces = presetInfo.namespace ? [presetInfo.namespace] : undefined;
                    if (presetInfo.avatar && presetInfo.name) {
                        const encodedKey = encodeBoundPresetStateKey(presetInfo.avatar, presetInfo.name);
                        await deps.invalidatePresetStateCache?.({
                            target: { apiId: presetInfo.apiId, name: encodedKey },
                            ...(namespaces ? { namespaces } : {}),
                        });
                    } else if (presetInfo.name) {
                        await deps.invalidatePresetStateCache?.({
                            target: { apiId: presetInfo.apiId, name: presetInfo.name },
                            ...(namespaces ? { namespaces } : {}),
                        });
                    } else {
                        await deps.invalidatePresetStateCache?.(namespaces ? { namespaces } : {});
                    }
                    applied.push(domain);
                    break;
                }

                case 'worldbook': {
                    const bookName = normalizeTargetBookName(target);
                    const newBookName = target && typeof target === 'object'
                        ? String(target.newName || '').trim()
                        : '';
                    if (bookName) {
                        deps.invalidateWorldInfoResourceReads(bookName);
                    }
                    if (newBookName) {
                        deps.invalidateWorldInfoResourceReads(newBookName);
                    }
                    deps.invalidateWorldInfoListResourceReads();
                    applyEmbeddedSettingsDelta(mutation);
                    await deps.evictWorldInfoCache(bookName);
                    if (newBookName) {
                        await deps.evictWorldInfoCache(newBookName);
                    }
                    sawWorldbookMutation = true;
                    if (bookName) {
                        worldbooksToRefresh.add(bookName);
                    }
                    if (newBookName) {
                        worldbooksToRefresh.add(newBookName);
                    }
                    applied.push(domain);
                    break;
                }

                case 'chat':
                case 'chat_state':
                case 'floor_state': {
                    if (domain === 'chat') {
                        applyEmbeddedSettingsDelta(mutation);
                    }
                    const parsed = parseChatKeyFromTarget(target, domain);
                    const isMatchingChat = matchesActiveChat(parsed.chatKey);
                    const stateTarget = chatTargetFromKey(parsed.chatKey);
                    const namespaces = parsed.namespace
                        ? [parsed.namespace, `${parsed.namespace}__floor_log`]
                        : undefined;

                    await deps.invalidateChatStateCache?.({ target: stateTarget, namespaces });

                    if (domain === 'floor_state') {
                        const ns = parsed.namespace || (typeof target === 'string' && !target.includes('/') ? target.trim() : '');
                        deps.invalidateFloorStateCache(ns || null);
                        if (isMatchingChat && deps.isGenerationInFlight()) {
                            enqueueDeferredChatRehydration(parsed.chatKey || activeChatKey, {
                                floorStateNamespace: ns || null,
                                mutation,
                            }, deps, depsOverride);
                        }
                    } else if (domain === 'chat') {
                        if (action === 'create' || action === 'rename' || action === 'delete') {
                            deps.invalidateResourceReadsByPrefix('/api/chats/');
                        }
                        deps.invalidateFloorStateCache(null);
                        if (isMatchingChat) {
                            if (deps.isGenerationInFlight()) {
                                enqueueDeferredChatRehydration(parsed.chatKey || activeChatKey, {
                                    reloadChat: true,
                                    invalidateAllFloorState: true,
                                    mutation,
                                }, deps, depsOverride);
                            } else {
                                shouldReloadCurrentChat = true;
                                reloadCurrentChatKey = parsed.chatKey || activeChatKey;
                            }
                        }
                    }
                    applied.push(domain);
                    break;
                }

                case 'memory_graph': {
                    const parsed = parseChatKeyFromTarget(target, domain);
                    const isMatchingChat = matchesActiveChat(parsed.chatKey);
                    const stateTarget = chatTargetFromKey(parsed.chatKey);

                    await deps.invalidateChatStateCache?.({
                        target: stateTarget,
                        namespaces: ['memory_graph', 'memory_graph__floor_log', 'memory_graph__meta'],
                    });
                    deps.invalidateFloorStateCache('memory_graph');

                    if (isMatchingChat) {
                        const upsertedNodeIds = Array.isArray(meta.upsertedNodeIds) ? meta.upsertedNodeIds : [];
                        const deletedNodeIds = Array.isArray(meta.deletedNodeIds) ? meta.deletedNodeIds : [];
                        if (deps.isGenerationInFlight()) {
                            enqueueDeferredChatRehydration(parsed.chatKey || activeChatKey, {
                                reloadMemoryGraph: true,
                                floorStateNamespace: 'memory_graph',
                                upsertedNodeIds,
                                deletedNodeIds,
                                syncVectors: meta.syncVectors === true,
                                mutation,
                            }, deps, depsOverride);
                        } else {
                            const mgApi = deps.getExtensionApi('memory-graph');
                            if (mgApi && typeof mgApi.reloadActiveStore === 'function') {
                                await mgApi.reloadActiveStore();
                            }
                            if (
                                mgApi
                                && typeof mgApi.syncVectorsForMutation === 'function'
                                && (upsertedNodeIds.length > 0 || deletedNodeIds.length > 0 || meta.syncVectors === true)
                            ) {
                                await mgApi.syncVectorsForMutation({
                                    upsertedNodeIds,
                                    deletedNodeIds,
                                    ...(meta.syncVectors === true ? { syncVectors: true } : {}),
                                });
                            }
                        }
                    }
                    applied.push(domain);
                    break;
                }

                case 'skill':
                case 'skills': {
                    deps.invalidateResourceReadsByPrefix('/api/skills/');
                    deps.getExtensionApi?.('workbench')?.notify?.();
                    applied.push(domain);
                    break;
                }

                case 'fonts': {
                    deps.invalidateResourceReadsByPrefix('/api/fonts/');
                    await deps.refreshFonts?.();
                    applied.push(domain);
                    break;
                }

                case 'backgrounds': {
                    deps.invalidateResourceReadsByPrefix('/api/backgrounds/');
                    await deps.refreshBackgrounds?.();
                    applied.push(domain);
                    break;
                }

                case 'avatars': {
                    deps.invalidateResourceReadsByPrefix('/api/avatars/');
                    await deps.refreshAvatars?.();
                    applied.push(domain);
                    break;
                }

                case 'sprites': {
                    deps.invalidateResourceReadsByPrefix('/api/sprites/');
                    applied.push(domain);
                    break;
                }

                default: {
                    // Surface unknown domains loudly rather than silently ignoring them.
                    const message = `Unknown rehydration domain: ${domain || '(empty)'}`;
                    console.error(`[ai-bridge/rehydrate] ${message}`, mutation);
                    errors.push({ domain: domain || 'unknown', error: message });
                    break;
                }
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error(`[ai-bridge/rehydrate] Failed to rehydrate domain "${domain}":`, err);
            errors.push({ domain, error: message });
        }
    }

    if (sawWorldbookMutation) {
        try {
            await deps.updateWorldInfoList();
            const openBook = String(deps.getOpenWorldInfoEditorBook?.() || '').trim();
            if (openBook && (worldbooksToRefresh.size === 0 || worldbooksToRefresh.has(openBook))) {
                await deps.reloadWorldInfoEditor(openBook, false);
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error('[ai-bridge/rehydrate] Worldbook UI refresh failed:', err);
            errors.push({ domain: 'worldbook', error: message });
        }
    }

    if (shouldReloadCurrentChat) {
        try {
            if (deps.hasActiveChat()) {
                if (deps.isGenerationInFlight()) {
                    enqueueDeferredChatRehydration(reloadCurrentChatKey, {
                        reloadChat: true,
                        invalidateAllFloorState: true,
                    }, deps, depsOverride);
                } else {
                    await deps.reloadCurrentChat();
                }
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error('[ai-bridge/rehydrate] reloadCurrentChat failed:', err);
            errors.push({ domain: 'chat', error: message });
        }
    }

    if (shouldRefreshRegexPanel && typeof deps.refreshRegexPanel === 'function') {
        try {
            await deps.refreshRegexPanel();
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error('[ai-bridge/rehydrate] refreshRegexPanel failed:', err);
            errors.push({ domain: 'regex', error: message });
        }
    }

    if (touchedSettingsDeltaOps.length > 0) {
        const powerUserOps = touchedSettingsDeltaOps.filter((op) => {
            const p = String(op?.path || '');
            return p === '/power_user' || p.startsWith('/power_user/');
        });
        const effectivePowerUserOps = sawThemeMutation
            ? powerUserOps.filter((op) => {
                const p = String(op?.path || '');
                return p !== '/power_user/theme' && p !== '/power_user/theme_source';
            })
            : powerUserOps;
        if (effectivePowerUserOps.length > 0 && typeof deps.refreshPowerUserUi === 'function') {
            try {
                await deps.refreshPowerUserUi(effectivePowerUserOps);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                console.error('[ai-bridge/rehydrate] PowerUser UI refresh failed:', err);
                errors.push({ domain: 'settings', error: message });
            }
        }

        const touchedUserAvatar = touchedSettingsDeltaOps.some(op => String(op?.path || '') === '/user_avatar');
        if (touchedUserAvatar && typeof deps.refreshUserAvatar === 'function') {
            try {
                await deps.refreshUserAvatar();
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                console.error('[ai-bridge/rehydrate] User avatar UI refresh failed:', err);
                errors.push({ domain: 'settings', error: message });
            }
        }

        const worldInfoOps = touchedSettingsDeltaOps.filter((op) => {
            const p = String(op?.path || '');
            return p === '/world_info_settings'
                || p.startsWith('/world_info_settings/')
                || p === '/world_info'
                || p.startsWith('/world_info/');
        });
        if (worldInfoOps.length > 0) {
            shouldEmitWorldInfoSettingsUpdated = true;
            if (typeof deps.refreshWorldInfoSettingsUi === 'function') {
                try {
                    await deps.refreshWorldInfoSettingsUi(worldInfoOps);
                } catch (err) {
                    const message = err instanceof Error ? err.message : String(err);
                    console.error('[ai-bridge/rehydrate] WorldInfo settings UI refresh failed:', err);
                    errors.push({ domain: 'settings', error: message });
                }
            }
        }

        const openAiOps = touchedSettingsDeltaOps.filter((op) => {
            const p = String(op?.path || '');
            return p === '/oai_settings' || p.startsWith('/oai_settings/') || p === '/main_api';
        });
        if (openAiOps.length > 0 && typeof deps.refreshOpenAiSettingsUi === 'function') {
            try {
                await deps.refreshOpenAiSettingsUi(openAiOps);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                console.error('[ai-bridge/rehydrate] OpenAI settings UI refresh failed:', err);
                errors.push({ domain: 'settings', error: message });
            }
        }
    }

    if (shouldEmitWorldInfoSettingsUpdated && deps.eventTypes?.WORLDINFO_SETTINGS_UPDATED) {
        try {
            await deps.emitEvent(deps.eventTypes.WORLDINFO_SETTINGS_UPDATED);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error('[ai-bridge/rehydrate] WORLDINFO_SETTINGS_UPDATED emit failed:', err);
            errors.push({ domain: 'settings', error: message });
        }
    }

    if (shouldEmitSettingsUpdated && deps.eventTypes?.SETTINGS_UPDATED) {
        try {
            await deps.emitEvent(deps.eventTypes.SETTINGS_UPDATED);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error('[ai-bridge/rehydrate] SETTINGS_UPDATED emit failed:', err);
            errors.push({ domain: 'settings', error: message });
        }
    }

    if (editedCharacterAvatars.size > 0 && deps.eventTypes?.CHARACTER_EDITED) {
        for (const avatar of editedCharacterAvatars) {
            try {
                await deps.emitEvent(deps.eventTypes.CHARACTER_EDITED, { detail: { avatar } });
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                console.error('[ai-bridge/rehydrate] CHARACTER_EDITED emit failed:', err);
                errors.push({ domain: 'character', error: message });
            }
        }
    }

    if (presetRenamedEventsToEmit.size > 0 && deps.eventTypes?.PRESET_RENAMED) {
        for (const payload of presetRenamedEventsToEmit.values()) {
            try {
                await deps.emitEvent(deps.eventTypes.PRESET_RENAMED, payload);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                console.error('[ai-bridge/rehydrate] PRESET_RENAMED emit failed:', err);
                errors.push({ domain: 'preset', error: message });
            }
        }
    }

    if (presetDeletedEventsToEmit.size > 0 && deps.eventTypes?.PRESET_DELETED) {
        for (const payload of presetDeletedEventsToEmit.values()) {
            try {
                await deps.emitEvent(deps.eventTypes.PRESET_DELETED, payload);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                console.error('[ai-bridge/rehydrate] PRESET_DELETED emit failed:', err);
                errors.push({ domain: 'preset', error: message });
            }
        }
    }

    if (presetEventsToEmit.size > 0 && deps.eventTypes?.PRESET_CHANGED) {
        for (const payload of presetEventsToEmit.values()) {
            try {
                await deps.emitEvent(deps.eventTypes.PRESET_CHANGED, payload);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                console.error('[ai-bridge/rehydrate] PRESET_CHANGED emit failed:', err);
                errors.push({ domain: 'preset', error: message });
            }
        }
    }

    if (applied.length > 0 && deps.eventTypes?.VFS_MUTATED) {
        try {
            await deps.emitEvent(deps.eventTypes.VFS_MUTATED, { mutations: list, applied });
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error('[ai-bridge/rehydrate] VFS_MUTATED emit failed:', err);
            errors.push({ domain: 'vfs', error: message });
        }
    }

    return { applied, errors };
}
