// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Data source backed by the memory-graph extension.

import { executeToolTurn, requestToolTurn } from '../../../iteration-library/runner.js';
import { normalizeToolCallRetryMax } from '../../../lib/iter-tool-calling.js';
import { isExtractableAssistantMessage } from '../primitives.js';
import { getEffectiveNodeTypeSchema, getEffectiveSettings } from '../character-overrides.js';
import { buildSchemaExportPayload, getSchemaExportFileName, parseSchemaImportPayload } from '../import-export.js';
import {
    addMemoryStatusListener,
    applyRawGraphJson,
    clearMemoryAdvancedOverride,
    commitGraphUiMutation,
    createNode,
    ensureMemoryStoreLoaded,
    ensureStoreSyncedWithChat,
    exportMemoryGraph,
    getChatKey,
    getDefaultNodeTypeSchema,
    getMemoryGraphStats,
    getMemorySettingsView,
    getMemoryStatus,
    getRawGraphJson,
    getRebuildableLatestSeq,
    getRebuildableRange,
    getSettings,
    importMemoryGraphFile,
    invalidateLatestRecallSnapshot,
    normalizeNodeTypeSchema,
    openMemoryConfigStudio,
    openMemoryGraphStudio,
    resetMemoryGraphForChat,
    runFillGraph,
    runManualCompression,
    runRebuildFromFloor,
    runRebuildGraph,
    runRebuildRecent,
    runRecallDebug,
    runVectorRecomputeForChat,
    saveMemoryAdvancedSettings,
    setMemorySetting,
    stopMemoryExtraction,
    syncGraphVectorsAfterMutation,
} from '../main.js';
import { normalizeStoreForRuntime } from '../persistence.js';
import { getMemoryGraphReadApi } from '../read-api.js';
import { getMemoryGraphWriteApi } from '../write-api.js';
import { commitSkipMessage } from './edit/edit-model.js';
import { createMutator, patchNode, addExactEdge, removeExactEdge, replaceExactEdge } from './edit/graph-edit.js';
import { i18n, i18nFormat } from './i18n.js';
import { sanitizeMemoryLensLabels } from './schema/schema-model.js';
import { subscribeMemorySettings } from '../settings-events.js';
import { FILTER_CHANGED_EVENT, readFilterSettings, writeFilterSettings, previewFloor, filterStatus } from './filter/filter-runtime.js';
import { SUBMIT_FILTER, diagnoseSystemPrompt, diagnoseUserPrompt, readDiagnosis } from './filter/filter-ai.js';
import { countTokens, readEntries, clearEntries, TOKENS_EVENT, META_KEY as TOKENS_META_KEY } from './token-stats.js';
import { resolveTaskAiForRole } from '../../../lens-shared/model/task-ai-assignment.js';

const CHAT_EVENTS = ['CHAT_CHANGED', 'CHAT_DELETED'];
const MESSAGE_EVENTS = ['MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED'];
const SETTINGS_EVENTS = [
    'CONNECTION_PROFILE_CREATED',
    'CONNECTION_PROFILE_UPDATED',
    'CONNECTION_PROFILE_DELETED',
    'CONNECTION_PROFILE_LOADED',
    'PRESET_CHANGED',
    'PRESET_DELETED',
    'PRESET_RENAMED',
    'PRESET_GROUPS_CHANGED',
    'OAI_PRESET_CHANGED_AFTER',
    'CHARACTER_EDITED',
    'SETTINGS_UPDATED',
];
const LABEL_KEY = 'memory_lens';

function subscribeSettingsSignals(ctx, onChange, { settingsReason = 'settings', filterReason = 'filter', useEventName = false } = {}) {
    const offs = [];
    const events = ctx?.eventSource;
    const types = ctx?.eventTypes || ctx?.event_types || {};
    for (const name of SETTINGS_EVENTS) {
        const type = types[name];
        if (!type || !events?.on) continue;
        const reason = useEventName ? name : settingsReason;
        const handler = () => onChange(reason);
        events.on(type, handler);
        offs.push(() => (events.removeListener?.(type, handler) ?? events.off?.(type, handler)));
    }
    const unsubMem = subscribeMemorySettings(() => onChange(useEventName ? 'MEMORY_SETTINGS_CHANGED' : settingsReason));
    if (typeof unsubMem === 'function') offs.push(unsubMem);
    if (typeof globalThis.addEventListener === 'function') {
        const onFilter = () => onChange(useEventName ? FILTER_CHANGED_EVENT : filterReason);
        globalThis.addEventListener(FILTER_CHANGED_EVENT, onFilter);
        offs.push(() => globalThis.removeEventListener?.(FILTER_CHANGED_EVENT, onFilter));
    }
    return () => {
        for (const off of offs.splice(0)) off();
    };
}

export class SourceError extends Error {
    constructor(code, message) {
        super(message || code);
        this.code = code;
    }
}

const getContext = () => Luker.getContext();

function chatLabelOf(ctx) {
    if (ctx.groupId) {
        const group = (ctx.groups || []).find(g => String(g.id) === String(ctx.groupId));
        return group?.name || '';
    }
    return ctx.name2 || '';
}

export function createLukerSource({ onError = null, deps = {} } = {}) {
    let api = null;
    let tokenCache = { at: 0, core: 0, focus: 0 };

    const d = {
        getContext: deps.getContext ?? getContext,
        getSettings: deps.getSettings ?? getSettings,
        getEffectiveSettings: deps.getEffectiveSettings ?? getEffectiveSettings,
        getEffectiveNodeTypeSchema: deps.getEffectiveNodeTypeSchema ?? getEffectiveNodeTypeSchema,
        getDefaultNodeTypeSchema: deps.getDefaultNodeTypeSchema ?? getDefaultNodeTypeSchema,
        normalizeNodeTypeSchema: deps.normalizeNodeTypeSchema ?? normalizeNodeTypeSchema,
        invalidateLatestRecallSnapshot: deps.invalidateLatestRecallSnapshot ?? invalidateLatestRecallSnapshot,
        getChatKey: deps.getChatKey ?? getChatKey,
        ensureStoreSyncedWithChat: deps.ensureStoreSyncedWithChat ?? ensureStoreSyncedWithChat,
        ensureMemoryStoreLoaded: deps.ensureMemoryStoreLoaded ?? ensureMemoryStoreLoaded,
        commitGraphUiMutation: deps.commitGraphUiMutation ?? commitGraphUiMutation,
        createNode: deps.createNode ?? createNode,
        syncGraphVectorsAfterMutation: deps.syncGraphVectorsAfterMutation ?? syncGraphVectorsAfterMutation,
        getMemoryGraphReadApi: deps.getMemoryGraphReadApi ?? getMemoryGraphReadApi,
        getMemoryGraphWriteApi: deps.getMemoryGraphWriteApi ?? getMemoryGraphWriteApi,
        countTokens: deps.countTokens ?? countTokens,
        readEntries: deps.readEntries ?? readEntries,
        clearEntries: deps.clearEntries ?? clearEntries,
    };

    const resolveApi = () => {
        const ctx = d.getContext();
        api = ctx.getExtensionApi('memory-graph');
        return { ctx, api };
    };

    const reportError = (message) => {
        if (typeof onError === 'function') {
            onError(message);
        } else {
            globalThis.toastr?.error?.(message, i18n('Memory Lens'));
        }
    };

    return {
        async load() {
            const { ctx, api: mg } = resolveApi();
            const chatId = typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : ctx.chatId;
            if (!chatId) throw new SourceError('no-chat');
            const store = (await d.ensureStoreSyncedWithChat(ctx)) || (await d.ensureMemoryStoreLoaded(ctx));
            if (!store) throw new SourceError('no-chat');
            const read = d.getMemoryGraphReadApi(store, ctx);
            const nodes = read.listNodes({ activeOnly: false });
            const edges = read.listEdges({});

            let schema = null;
            if (typeof mg?.getSchemaScopeInfo === 'function') {
                const info = mg.getSchemaScopeInfo(ctx, d.getSettings());
                if (Array.isArray(info?.schema)) schema = { types: structuredClone(info.schema) };
            }
            if (!schema) {
                schema = { types: structuredClone(d.getEffectiveNodeTypeSchema(ctx, d.getSettings())) };
            }

            const rawLabels = ctx.extensionSettings?.[LABEL_KEY]?.columnLabels;
            const columnLabels = sanitizeMemoryLensLabels(rawLabels);
            const injection = mg?.getCurrentInjection?.(ctx) || read.getInjectionState?.() || null;
            const lastRecall = mg?.getLastRecallProjection ? await mg.getLastRecallProjection(ctx) : null;

            const at = Number(lastRecall?.at || 0);
            if (at && tokenCache.at !== at) {
                const [core, focus] = await Promise.all([
                    d.countTokens(ctx, lastRecall.blocks?.corePacket),
                    d.countTokens(ctx, lastRecall.blocks?.focusPacket),
                ]);
                tokenCache = { at, core, focus };
            }
            const tokens = {
                current: at ? { ...tokenCache } : null,
                entries: structuredClone(d.readEntries(ctx)),
            };

            return {
                chatKey: d.getChatKey(ctx),
                chatLabel: chatLabelOf(ctx),
                loadedAt: Date.now(),
                nodes,
                edges,
                schema,
                columnLabels,
                injection,
                lastRecall,
                tokens,
            };
        },

        /** Clears this chat's token log; returns the old entries for undo. */
        clearTokens() {
            const ctx = d.getContext();
            const previous = structuredClone(d.readEntries(ctx));
            d.clearEntries(ctx);
            return previous;
        },

        restoreTokens(entries) {
            const ctx = d.getContext();
            if (!ctx.chatMetadata) return;
            ctx.chatMetadata[TOKENS_META_KEY] = { v: 1, entries: structuredClone(entries || []) };
            ctx.saveMetadataDebounced?.();
        },

        /**
         * @param {(reason: string) => void} onChange
         * @returns {() => void} unsubscribe
         */
        subscribe(onChange) {
            const offs = [];
            const { ctx, api: mg } = resolveApi();
            if (typeof mg?.onStoreCommit === 'function') {
                const offCommit = mg.onStoreCommit(() => onChange('commit'));
                if (typeof offCommit === 'function') offs.push(offCommit);
            }
            if (typeof mg?.onInjectionChanged === 'function') {
                const offInjection = mg.onInjectionChanged(() => onChange('injection'));
                if (typeof offInjection === 'function') offs.push(offInjection);
            }
            const events = ctx?.eventSource;
            const types = ctx?.eventTypes || ctx?.event_types || {};
            const bind = (names, reason) => {
                for (const name of names) {
                    const type = types[name];
                    if (!type || !events?.on) continue;
                    const handler = () => onChange(reason);
                    events.on(type, handler);
                    offs.push(() => (events.removeListener?.(type, handler) ?? events.off?.(type, handler)));
                }
            };
            const onTokens = () => onChange('tokens');
            globalThis.addEventListener?.(TOKENS_EVENT, onTokens);
            offs.push(() => globalThis.removeEventListener?.(TOKENS_EVENT, onTokens));
            bind(CHAT_EVENTS, 'chat');
            bind(MESSAGE_EVENTS, 'message');
            offs.push(subscribeSettingsSignals(ctx, onChange, { settingsReason: 'settings', filterReason: 'filter' }));
            return () => {
                for (const off of offs.splice(0)) off();
            };
        },

        schema: createSchemaAccess(resolveApi, d),
        ai: createFilterAiAccess(resolveApi, d),
        edit: { forChat: key => createEditAccess(resolveApi, key, reportError, d) },
        filter: createFilterAccess(d),
        settings: createSettingsAccess(resolveApi, d),
        ops: createOperationsAccess(d),
    };
}

// ---------------------------------------------------------------------------
// Tag filter: settings + sample replies + AI diagnosis
// ---------------------------------------------------------------------------

function createFilterAiAccess(resolveApi, d) {
    return {
        async diagnoseFilter(sample) {
            const { ctx } = resolveApi();
            const settings = d.getSettings();
            // Resolve via shared Workbench default -> global auxiliary model -> built-in plugin-only.
            const { apiPresetName, llmPresetName } = resolveTaskAiForRole('default', {}, ctx);
            const maxRetries = normalizeToolCallRetryMax(settings?.toolCallRetryMax, 0);
            const activeMessages = [
                { role: 'system', content: diagnoseSystemPrompt() },
                { role: 'user', content: diagnoseUserPrompt(sample) },
            ];
            const usedToolCallIds = new Set();
            const runnerSettings = { toolCallRetryMax: settings?.toolCallRetryMax, rpmLimit: settings?.rpmLimit };
            for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
                let turn;
                try {
                    turn = await requestToolTurn(ctx, runnerSettings, {
                        taskMessages: activeMessages,
                        runtimeWorldInfo: null,
                        apiPresetName,
                        llmPresetName,
                        tools: [SUBMIT_FILTER],
                        toolChoice: { type: 'function', function: { name: 'submit_filter' } },
                        requiredFunctionName: 'submit_filter',
                        retriesOverride: 0,
                        reservedToolCallIds: usedToolCallIds,
                    });
                } catch (err) {
                    const nonRetryable = err?.name === 'AbortError'
                        || err?.code === 'aborted'
                        || err?.nonRetryable === true
                        || err?.code === 'capability_conflict'
                        || err?.cause?.nonRetryable === true
                        || err?.cause?.code === 'capability_conflict';
                    if (nonRetryable || attempt >= maxRetries) {
                        throw err;
                    }
                    continue;
                }
                const calls = Array.isArray(turn?.toolCalls) ? turn.toolCalls : [];
                if (calls.length === 0) {
                    if (attempt >= maxRetries) {
                        throw new SourceError('ai-empty', i18n('The AI gave no plan'));
                    }
                    continue;
                }
                let plan = null;
                const { assistantMessage, toolMessages, outcomes } = await executeToolTurn(turn, {
                    tools: [SUBMIT_FILTER],
                    allowedNames: ['submit_filter'],
                    execute: (call) => {
                        if (call.name === 'submit_filter' && plan === null) {
                            plan = readDiagnosis(call.args, sample);
                        }
                        return { ok: true };
                    },
                });
                if (plan !== null) {
                    return plan;
                }
                if (attempt >= maxRetries) {
                    throw new SourceError('ai-empty', outcomes.find(o => !o.ok)?.error || i18n('The AI gave no plan'));
                }
                for (const outcome of outcomes) {
                    if (outcome.id) usedToolCallIds.add(outcome.id);
                }
                activeMessages.push(assistantMessage, ...toolMessages);
            }
            throw new SourceError('ai-empty', i18n('The AI gave no plan'));
        },
    };
}

function createFilterAccess(d) {
    return {
        read: () => readFilterSettings(d.getContext()),
        write: (settings) => writeFilterSettings(d.getContext(), settings),
        /** Latest AI replies, newest first: { floor, text }. */
        recentReplies(limit = 8) {
            const chat = Array.isArray(d.getContext().chat) ? d.getContext().chat : [];
            const out = [];
            for (let i = chat.length - 1; i >= 0 && out.length < limit; i--) {
                const m = chat[i];
                if (!isExtractableAssistantMessage(m)) continue;
                out.push({ floor: i, text: String(m.mes) });
            }
            return out;
        },
        /** What memory-graph reads for that floor: before / after `plan`. */
        preview: (floor, plan) => previewFloor(d.getContext(), floor, plan),
        status: () => filterStatus(),
    };
}

// ---------------------------------------------------------------------------
// Editing stored memories
// ---------------------------------------------------------------------------

function createEditAccess(resolveApi, expectedChat, reportError, d) {
    const context = () => resolveApi().ctx;
    function checkTarget() {
        const ctx = context();
        if (!expectedChat || expectedChat === 'invalid_target' || d.getChatKey(ctx) !== expectedChat) {
            throw new SourceError('chat-changed', i18n('The active chat has changed.'));
        }
        return ctx;
    }
    const mutator = createMutator({
        normalize: normalizeStoreForRuntime,
        getLive: () => d.ensureStoreSyncedWithChat(checkTarget()),
        async commit(beforeStore, afterStore) {
            const ctx = checkTarget();
            const chatKey = String(d.getChatKey(ctx) || '').trim();
            if (!chatKey) throw new SourceError('no-chat');
            const skipped = commitSkipMessage(await d.commitGraphUiMutation(ctx, chatKey, { beforeStore, afterStore, replaceGraph: false, seq: null }));
            if (skipped) throw new SourceError('write-skipped', skipped);
            try {
                await d.syncGraphVectorsAfterMutation(ctx, chatKey, afterStore);
            } catch (err) {
                console.error('[memory-graph/lens] vector sync after edit failed', err);
                reportError(i18nFormat('Vector recompute failed: ${0}', String(err?.message || err)));
            }
        },
    });
    const writeApi = (working) => d.getMemoryGraphWriteApi(working, context(), { onCommit: null, useInFlightAnchor: false, preserveSeqOnEdit: true });
    const check = (result) => {
        if (result && result.ok === false) throw new SourceError('write-failed', result.error?.message || result.error?.code || 'edit failed');
        return result;
    };
    return {
        /** @param {{ fields?: object, title?: string, type?: string, level?: string, seqTo?: number|null, archived?: boolean, parentId?: string }} patch */
        updateNode: (node, patch) => mutator.mutate(working => patchNode(working, node.id, patch)),
        createNode: (spec) => mutator.mutate(working => d.createNode(working, spec).id),
        removeNode: (id) => mutator.mutate(async working => check(await writeApi(working).deleteNode({ id }))),
        addEdge: (edge) => mutator.mutate(working => addExactEdge(working, edge)),
        updateEdge: (edge, next) => mutator.mutate(working => replaceExactEdge(working, edge, next)),
        removeEdge: (edge) => mutator.mutate(working => removeExactEdge(working, edge)),
        restore: (snapshot) => mutator.restore(snapshot),
    };
}

// ---------------------------------------------------------------------------
// Settings page and graph operations
// ---------------------------------------------------------------------------

function createSettingsAccess(resolveApi, d) {
    return {
        read() {
            const view = getMemorySettingsView(d.getContext());
            const brief = ({ id, name }) => ({ id, name });
            const profiles = d.getContext().connectionProfiles;
            view.options.embeddingProfiles = profiles.embedding.list().map(brief);
            view.options.rerankProfiles = profiles.rerank.list().map(brief);
            view.options.connections = (profiles.list() || []).map(p => p.name).filter(Boolean);
            return view;
        },
        set: (key, value) => setMemorySetting(key, value),
        saveAdvanced: (values, scope, avatar) => saveMemoryAdvancedSettings(d.getContext(), values, scope, avatar),
        clearAdvanced: avatar => clearMemoryAdvancedOverride(d.getContext(), avatar),
        subscribe(onChange) {
            const { ctx } = resolveApi();
            return subscribeSettingsSignals(ctx, onChange, { useEventName: true });
        },
    };
}

function createOperationsAccess(d) {
    const ctx = d.getContext;
    return {
        status: getMemoryStatus,
        onStatus: addMemoryStatusListener,
        stats: () => getMemoryGraphStats(ctx()),
        latestSeq: () => getRebuildableLatestSeq(ctx()),
        rebuildRange: () => getRebuildableRange(ctx()),
        stop: stopMemoryExtraction,
        fill: () => runFillGraph(ctx()),
        rebuild: () => runRebuildGraph(ctx()),
        rebuildRecent: (turns) => runRebuildRecent(ctx(), turns),
        rebuildFromFloor: (floor) => runRebuildFromFloor(ctx(), floor),
        compress: (values) => runManualCompression(ctx(), d.getEffectiveSettings(ctx(), d.getSettings()), values),
        reset: () => resetMemoryGraphForChat(ctx()),
        vectors: (mode) => runVectorRecomputeForChat(ctx(), mode),
        exportGraph: () => exportMemoryGraph(ctx()),
        async importGraph() {
            const file = await pickFile('.json,application/json');
            if (file) await importMemoryGraphFile(ctx(), file);
        },
        recallDebug: (query) => runRecallDebug(ctx(), query),
        async rawJson() {
            await d.ensureMemoryStoreLoaded(ctx());
            return getRawGraphJson(ctx());
        },
        async readRawEdit() {
            const chatKey = d.getChatKey(ctx());
            await d.ensureStoreSyncedWithChat(ctx());
            if (d.getChatKey(ctx()) !== chatKey || chatKey === 'invalid_target') throw new SourceError('chat-changed', i18n('The active chat has changed.'));
            return { chatKey, text: getRawGraphJson(ctx()) };
        },
        applyRawJson: (text, base) => applyRawGraphJson(ctx(), text, base),
        openConfigStudio: () => openMemoryConfigStudio(ctx()),
        openGraphStudio: () => openMemoryGraphStudio(ctx()),
    };
}

// ---------------------------------------------------------------------------
// Memory structure (node-type schema) read / write
// ---------------------------------------------------------------------------

function createSchemaAccess(resolveApi, d) {
    const labelStore = (ctx) => {
        const all = ctx.extensionSettings || {};
        all[LABEL_KEY] ||= {};
        all[LABEL_KEY].columnLabels ||= {};
        return all[LABEL_KEY].columnLabels;
    };

    return {
        async read() {
            const { ctx, api: mg } = resolveApi();
            const settings = d.getSettings();
            const effective = d.getEffectiveSettings(ctx, settings) || settings;
            const info = mg.getSchemaScopeInfo(ctx, settings);
            return {
                scope: info.hasOverride ? 'character' : 'global',
                avatar: String(info.avatar || ''),
                hasCharacter: Boolean(info.hasAvatar),
                characterName: info.characterName || '',
                types: structuredClone(d.normalizeNodeTypeSchema(info.schema)),
                defaults: structuredClone(d.normalizeNodeTypeSchema(d.getDefaultNodeTypeSchema() || null)),
                labels: sanitizeMemoryLensLabels(labelStore(ctx)),
                globalSettings: {
                    autoCompressionEnabled: Boolean(settings.autoCompressionEnabled),
                    persistentInjectionMaxSeqDistance: Math.max(0, Math.floor(Number(effective?.persistentInjectionMaxSeqDistance) || 0)),
                    recallMethod: String(settings.recallMethod || 'llm'),
                    ragDefaultPerTypeK: Math.max(0, Math.floor(Number(settings.ragDefaultPerTypeK) || 0)),
                },
            };
        },

        /**
         * @param {object[]} types full type list
         * @param {{ scope: 'global'|'character', labels?: object, expectedAvatar?: string }} options
         * @returns the previous stored state, for undo
         */
        async write(types, { scope, labels = null, expectedAvatar = undefined }) {
            const { ctx, api: mg } = resolveApi();
            const settings = d.getSettings();
            const normalized = d.normalizeNodeTypeSchema(types);
            const info = mg.getSchemaScopeInfo(ctx, settings);
            if (expectedAvatar !== undefined && String(info.avatar || '') !== String(expectedAvatar || '')) {
                throw new SourceError('character-changed', i18n('The active character has changed.'));
            }
            if (scope === 'character' && !info.hasAvatar) {
                throw new SourceError('no-character');
            }
            const previous = {
                scope: info.hasOverride ? 'character' : 'global',
                avatar: String(info.avatar || ''),
                expectedAvatar: expectedAvatar !== undefined ? String(expectedAvatar || '') : String(info.avatar || ''),
                globalTypes: structuredClone(settings.nodeTypeSchema ?? null),
                characterTypes: info.hasOverride ? structuredClone(info.schema) : null,
                labels: sanitizeMemoryLensLabels(labelStore(ctx)),
            };
            let removedCharacterOverride = false;
            let persistedCharacterOverride = false;
            if (scope === 'character') {
                const ok = await mg.persistCharacterSchemaOverride(ctx, info.avatar, normalized);
                if (ok === false) throw new SourceError('write-failed');
                persistedCharacterOverride = true;
            } else {
                if (info.hasOverride) {
                    const removed = await mg.removeCharacterSchemaOverride(ctx, info.avatar);
                    if (removed === false) throw new SourceError('write-failed');
                    removedCharacterOverride = true;
                }
                settings.nodeTypeSchema = normalized;
            }
            if (labels) {
                const cleanLabels = sanitizeMemoryLensLabels(labels);
                const store = labelStore(ctx);
                for (const key of Object.keys(store)) delete store[key];
                Object.assign(store, cleanLabels);
            }
            d.invalidateLatestRecallSnapshot();
            const rollback = async () => {
                settings.nodeTypeSchema = previous.globalTypes;
                if (labels) {
                    const store = labelStore(ctx);
                    for (const key of Object.keys(store)) delete store[key];
                    Object.assign(store, sanitizeMemoryLensLabels(previous.labels || {}));
                }
                if (removedCharacterOverride && previous.characterTypes && info.hasAvatar) {
                    await mg.persistCharacterSchemaOverride(ctx, info.avatar, previous.characterTypes);
                } else if (persistedCharacterOverride && info.hasAvatar) {
                    if (previous.characterTypes) {
                        await mg.persistCharacterSchemaOverride(ctx, info.avatar, previous.characterTypes);
                    } else {
                        await mg.removeCharacterSchemaOverride(ctx, info.avatar);
                    }
                }
                d.invalidateLatestRecallSnapshot();
            };
            let outcome;
            try {
                outcome = await ctx.saveSettings();
            } catch (error) {
                await rollback();
                throw error;
            }
            if (outcome && typeof outcome === 'object' && outcome.ok === false) {
                await rollback();
                throw new SourceError('write-failed', i18n('Operation failed'));
            }
            return previous;
        },

        /** Restores a snapshot returned by write(). */
        async restore(previous) {
            const { ctx, api: mg } = resolveApi();
            const settings = d.getSettings();
            const info = mg.getSchemaScopeInfo(ctx, settings);
            const expectedAvatar = previous?.expectedAvatar !== undefined ? previous.expectedAvatar : previous?.avatar;
            if (expectedAvatar !== undefined && String(info.avatar || '') !== String(expectedAvatar || '')) {
                throw new SourceError('character-changed', i18n('The active character has changed.'));
            }
            const beforeRestore = {
                globalTypes: structuredClone(settings.nodeTypeSchema ?? null),
                characterTypes: info.hasOverride ? structuredClone(info.schema) : null,
                labels: sanitizeMemoryLensLabels(labelStore(ctx)),
            };
            let characterAction = 'none';
            if (previous.characterTypes && info.hasAvatar) {
                const ok = await mg.persistCharacterSchemaOverride(ctx, info.avatar, previous.characterTypes);
                if (ok === false) throw new SourceError('write-failed');
                characterAction = 'persisted';
            } else if (!previous.characterTypes && info.hasOverride) {
                const ok = await mg.removeCharacterSchemaOverride(ctx, info.avatar);
                if (ok === false) throw new SourceError('write-failed');
                characterAction = 'removed';
            }
            settings.nodeTypeSchema = previous.globalTypes ?? settings.nodeTypeSchema;
            const store = labelStore(ctx);
            for (const key of Object.keys(store)) delete store[key];
            Object.assign(store, sanitizeMemoryLensLabels(previous.labels || {}));
            d.invalidateLatestRecallSnapshot();
            const rollback = async () => {
                settings.nodeTypeSchema = beforeRestore.globalTypes;
                const currentStore = labelStore(ctx);
                for (const key of Object.keys(currentStore)) delete currentStore[key];
                Object.assign(currentStore, sanitizeMemoryLensLabels(beforeRestore.labels || {}));
                if (characterAction !== 'none' && info.hasAvatar) {
                    if (beforeRestore.characterTypes) {
                        await mg.persistCharacterSchemaOverride(ctx, info.avatar, beforeRestore.characterTypes);
                    } else {
                        await mg.removeCharacterSchemaOverride(ctx, info.avatar);
                    }
                }
                d.invalidateLatestRecallSnapshot();
            };
            let outcome;
            try {
                outcome = await ctx.saveSettings();
            } catch (error) {
                await rollback();
                throw error;
            }
            if (outcome && typeof outcome === 'object' && outcome.ok === false) {
                await rollback();
                throw new SourceError('write-failed', i18n('Operation failed'));
            }
        },

        async clearCharacter() {
            const { ctx, api: mg } = resolveApi();
            const info = mg.getSchemaScopeInfo(ctx, d.getSettings());
            if (!info.hasAvatar) return false;
            const removed = Boolean(await mg.removeCharacterSchemaOverride(ctx, info.avatar));
            if (removed) d.invalidateLatestRecallSnapshot();
            return removed;
        },

        labels() {
            const { ctx } = resolveApi();
            return sanitizeMemoryLensLabels(labelStore(ctx));
        },

        async exportFile(types, labels = {}) {
            const { ctx, api: mg } = resolveApi();
            const info = mg.getSchemaScopeInfo(ctx, d.getSettings());
            const payload = buildSchemaExportPayload(types, info, d.normalizeNodeTypeSchema);
            const cleanLabels = sanitizeMemoryLensLabels(labels);
            if (Object.keys(cleanLabels).length) payload.memoryLensLabels = cleanLabels;
            const fileName = getSchemaExportFileName(info);
            ctx.download(JSON.stringify(payload, null, 2), fileName, 'application/json');
            return fileName;
        },

        async importFile() {
            const { ctx } = resolveApi();
            const file = await pickFile('.json,application/json');
            if (!file) return null;
            const text = await ctx.getFileText(file);
            let parsed;
            try { parsed = JSON.parse(text); } catch { throw new SourceError('bad-file', i18n('The file is not valid JSON')); }
            let types;
            try { types = parseSchemaImportPayload(parsed, d.normalizeNodeTypeSchema); } catch { throw new SourceError('bad-file', i18n('This is not a memory structure file')); }
            const labels = sanitizeMemoryLensLabels(parsed?.memoryLensLabels);
            return { types: structuredClone(types), labels };
        },
    };
}

/** Opens the system file picker; resolves the chosen file or null. */
function pickFile(accept) {
    return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = accept;
        let done = false;
        const finish = (file) => { if (!done) { done = true; resolve(file || null); } };
        input.addEventListener('change', () => finish(input.files?.[0]), { once: true });
        input.addEventListener('cancel', () => finish(null), { once: true });
        input.click();
    });
}
