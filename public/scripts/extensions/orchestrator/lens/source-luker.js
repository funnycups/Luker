// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Data source backed by Luker's orchestrator extension.
//
// Settings live in `extension_settings.orchestrator`; a character card may
// carry its own preset library under `data.extensions.orchestrator`. We
// resolve the effective profile the same way the orchestrator does
// (card preset > global preset > factory default). If a mode has no stored
// preset yet, the orchestrator's own default seeding fills it in memory so the
// profile can be edited; nothing is written until something is saved.
//
// The live run comes from the orchestrator's run-panel store, the instance
// the runtimes write to.

import { i18n, i18nFormat } from './i18n.js';
import runStore from '../run-state/store.js';
import { getActivePreset, getPreset } from '../preset-library.js';
import { getCharacterActivePresetId, getRuntimePresetScope } from '../character-overrides.js';
import { mountNotesPanel } from '../notes-panel.js';
import { openCustomToolEditor } from '../custom-tool-editor.js';
import { openBridgeStToolPicker } from '../bridge-st-tool-picker.js';
import { getBuiltinToolRegistry } from '../loop-tools.js';
import { importDefaultCustomTools } from '../seed-default-custom-tools.js';
import { DEFAULT_CUSTOM_TOOLS } from '../default-custom-tools.js';
import { mountSkillChips } from '../../../skills/skill-chips.js';
import { createFactoryPresetForMode } from '../defaults.js';
import { getLoadedAnchorMap } from '../snapshot-cache.js';
import { normalizeAnchorChatIndex } from '../anchors.js';
import { invalidateSkillInventory } from '../skill-resolution.js';
import { syncOrchestratorMemoryHandoff } from '../memory-handoff.js';
import { createProfileAccess, createPresetAccess, createSettingsAccess, persistHostSettings } from './source-write.js';
import { getWorkbenchApi } from '../../../lens-shared/workbench-api.js';

const MODES = ['loop', 'director', 'agenda', 'spec', 'single'];
const CHAT_EVENTS = ['CHAT_CHANGED', 'CHAT_DELETED', 'GROUP_CHAT_DELETED'];
const CONFIG_EVENTS = ['SETTINGS_UPDATED', 'CHARACTER_EDITED', 'CHARACTER_REPLACED', 'CHARACTER_FIELDS_UPDATED'];
const PRESET_EVENTS = ['PRESET_CHANGED', 'PRESET_DELETED', 'PRESET_RENAMED', 'PRESET_GROUPS_CHANGED', 'OAI_PRESET_CHANGED_AFTER'];
const MESSAGE_EVENTS = ['MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED'];
const RESULT_EVENT = 'luker.orchestrator.result';
const CONFIG_CHANGED_EVENT = 'luker.orchestrator.config-changed';

export class SourceError extends Error {
    constructor(code, message) {
        super(message || code);
        this.code = code;
    }
}

const defaultGetContext = () => Luker.getContext();

function settingsOf(ctx) {
    const settings = ctx.extensionSettings?.orchestrator;
    if (!settings || typeof settings !== 'object') throw new SourceError('no-extension');
    return settings;
}

const normalizeMode = (value) => (MODES.includes(String(value)) ? String(value) : 'loop');

function currentCharacter(ctx) {
    if (ctx.groupId) return null;
    return ctx.characters?.[ctx.characterId] || null;
}

function chatKeyOf(ctx) {
    if (ctx.groupId) return `group:${ctx.groupId}`;
    const avatar = String(currentCharacter(ctx)?.avatar || '').trim();
    const chatId = String(ctx.chatId || ctx.getCurrentChatId?.() || '').trim();
    return avatar && chatId ? `char:${avatar}:${chatId}` : '';
}

function chatLabelOf(ctx) {
    if (ctx.groupId) return (ctx.groups || []).find(g => String(g.id) === String(ctx.groupId))?.name || '';
    return ctx.name2 || currentCharacter(ctx)?.name || '';
}

/** Translates the "Default" and "Default (...)" names of shipped presets. */
export function presetDisplayName(name) {
    const value = String(name || '').trim();
    const match = /^Default\b\s*(.*)$/i.exec(value);
    if (!match) return value;
    const rest = match[1];
    if (!rest) return i18n('Default profile');
    const inner = /^\((.*)\)$/.exec(rest);
    return inner ? i18nFormat('Default profile (${0})', inner[1]) : i18nFormat('Default profile ${0}', rest);
}

function resolveProfile(ctx, settings, seeded = false, overrides = {}) {
    const mode = normalizeMode(settings.executionMode);
    const character = currentCharacter(ctx);
    const readPreset = overrides.getPreset || getPreset;
    const readActivePreset = overrides.getActivePreset || getActivePreset;
    const resolveScope = overrides.getRuntimePresetScope || getRuntimePresetScope;
    const readCardActiveId = overrides.getCharacterActivePresetId || getCharacterActivePresetId;

    if (mode === 'single') {
        return {
            mode,
            source: 'global',
            presetId: '',
            presetName: '',
            profile: {
                spec: { stages: [{ id: 'single', mode: 'serial', nodes: ['single_agent'] }] },
                presets: { single_agent: { systemPrompt: settings.singleAgentSystemPrompt, userPromptTemplate: settings.singleAgentUserPromptTemplate } },
            },
        };
    }

    if (mode === 'agenda') {
        const override = settings.chatOverrides?.[chatKeyOf(ctx)]?.agenda;
        if (override?.enabled) return { mode, source: 'chat', presetId: '', presetName: '', profile: override };
    }

    const sanitizeStrict = (scope, id) => {
        const clean = readPreset(settings, mode, scope, id, { context: ctx, avatar: character?.avatar });
        if (!clean || typeof clean !== 'object') {
            throw new SourceError('corrupt', i18n('The orchestration preset could not be read cleanly'));
        }
        return clean;
    };

    if (character?.avatar) {
        const runtimeScope = resolveScope(ctx, character.avatar, mode);
        if (runtimeScope === 'character') {
            const cardId = readCardActiveId(ctx, character.avatar, mode);
            const ext = character?.data?.extensions?.orchestrator;
            const cardRaw = cardId ? ext?.presetLibraries?.[mode]?.[cardId] : null;
            if (cardId && cardRaw) {
                return {
                    mode,
                    source: 'character',
                    presetId: cardId,
                    presetName: presetDisplayName(cardRaw.name),
                    profile: sanitizeStrict('character', cardId),
                };
            }
        }
    }

    const library = settings.presetLibraries?.[mode] || {};
    let id = String(settings.activePresetIds?.[mode] || '');
    if (!library[id]) id = Object.keys(library)[0] || '';
    if (id && library[id]) {
        return {
            mode,
            source: 'global',
            presetId: id,
            presetName: presetDisplayName(library[id].name),
            profile: sanitizeStrict('global', id),
        };
    }

    if (readActivePreset(settings, mode, { scope: 'global', context: ctx }).state && !seeded) {
        return resolveProfile(ctx, settings, true, overrides);
    }

    let factory = createFactoryPresetForMode(mode) || null;
    if (Array.isArray(factory)) factory = factory[0];
    return { mode, source: 'factory', presetId: '', presetName: presetDisplayName(factory?.name || 'Default'), profile: factory || {} };
}

/** Message index (mesid) of the last user message — the floor a run belongs to. */
function lastUserFloor(ctx) {
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    for (let i = chat.length - 1; i >= 0; i--) {
        if (chat[i]?.is_user) return i;
    }
    return -1;
}

function readAnchors(ctx, readAnchorMap = getLoadedAnchorMap) {
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const map = readAnchorMap(ctx) || {};
    return Object.entries(map)
        .map(([key, entry]) => ({ floor: normalizeAnchorChatIndex(key), capsuleText: String(entry?.capsuleText || ''), stageOutputs: Array.isArray(entry?.stageOutputs) ? entry.stageOutputs : [] }))
        .filter(item => item.floor >= 0 && item.floor < chat.length && item.capsuleText)
        .sort((a, b) => b.floor - a.floor);
}

export function createLukerSource(opts = {}) {
    const getContext = typeof opts.getContext === 'function' ? opts.getContext : defaultGetContext;
    let lastPresetName = '';
    let notesHost = null;
    const api = () => getContext().getExtensionApi('orchestrator');
    const host = () => {
        const ctx = getContext();
        return { ctx, settings: settingsOf(ctx) };
    };
    return {
        kind: 'luker',
        edit: createProfileAccess(host),
        presets: createPresetAccess(host),
        settings: createSettingsAccess(host),
        openSkillManager: () => api()?.openSkillManager?.(),
        editLastResult: () => api()?.editLastResult?.(),
        lastRunSummary: () => api()?.getLastRunSummary?.() || '',
        searchRunStore: () => getContext().getExtensionApi('search-tools')?.getRunStore?.() || null,

        /** One notes panel per page: its listeners live as long as the page. */
        async mountNotes(parent) {
            if (!notesHost) notesHost = document.createElement('div');
            parent.appendChild(notesHost);
            await mountNotesPanel(notesHost, getContext());
        },

        customToolEditor: {
            registry: () => api()?.listExtensionTools?.() || [],
            open: (options) => openCustomToolEditor({ ...options, nameConflictsBuiltin: (name) => getBuiltinToolRegistry().has(name), t: i18n }),
            bridge: () => {
                const { ctx, settings } = host();
                return openBridgeStToolPicker({ settings, t: i18n, persist: () => ctx.saveSettingsDebounced() });
            },
            importDefaults: importDefaultCustomTools,
            defaults: () => DEFAULT_CUSTOM_TOOLS,
        },

        skills: {
            inventory: (invOpts) => api()?.loadSkillInventory?.(invOpts) || [],
            mount: (el, options) => mountSkillChips(el, { ...options, t: i18n }),
        },
        locale() {
            return getContext().getCurrentLocale() || navigator.language;
        },

        async load() {
            const ctx = getContext();
            const settings = settingsOf(ctx);
            const resolved = resolveProfile(ctx, settings, false, opts);
            lastPresetName = resolved.presetName;
            const character = currentCharacter(ctx);
            return {
                chatKey: chatKeyOf(ctx),
                chatId: String(ctx.chatId || ''),
                chatLabel: chatLabelOf(ctx),
                characterName: String(character?.name || ''),
                enabled: Boolean(settings.enabled),
                mode: resolved.mode,
                source: resolved.source === 'factory' ? 'global' : resolved.source,
                target: { mode: resolved.mode, scope: resolved.source, presetId: resolved.presetId, avatar: String(character?.avatar || ''), chatKey: chatKeyOf(ctx) },
                presetName: resolved.presetName,
                profile: resolved.profile,
                cardPinnedMode: character?.data?.extensions?.orchestrator?.override?.mode || '',
                settings: { reviewRerunMaxRounds: settings.reviewRerunMaxRounds },
                anchors: readAnchors(ctx, opts.getLoadedAnchorMap || getLoadedAnchorMap),
            };
        },

        runStore() {
            return runStore;
        },

        /** Captured when a run starts, so history entries know their chat. */
        runContext(from = 'orchestrator') {
            const ctx = getContext();
            return { chatId: String(ctx.chatId || ''), chatLabel: chatLabelOf(ctx), floor: lastUserFloor(ctx), presetName: from === 'orchestrator' ? lastPresetName : '' };
        },

        subscribe(onChange) {
            const offs = [];
            try {
                const ctx = getContext();
                const events = ctx.eventSource;
                const types = ctx.eventTypes;
                const on = (name, kind) => {
                    if (!name) return;
                    const handler = () => onChange(kind);
                    events.on(name, handler);
                    offs.push(() => events.removeListener(name, handler));
                };
                for (const key of CHAT_EVENTS) on(types[key], 'chat');
                for (const key of CONFIG_EVENTS) on(types[key], 'config');
                for (const key of PRESET_EVENTS) on(types[key], 'presets');
                for (const key of MESSAGE_EVENTS) on(types[key], 'message');
                on(RESULT_EVENT, 'result');
                on(CONFIG_CHANGED_EVENT, 'config');
            } catch { /* host gone: nothing to unsubscribe */ }
            return () => offs.forEach(off => { try { off(); } catch { /* ignore */ } });
        },

        async setEnabled(value, { onBeforeNotify = null } = {}) {
            const ctx = getContext();
            const settings = settingsOf(ctx);
            const prevEnabled = settings.enabled;
            settings.enabled = Boolean(value);
            if (!settings.enabled) {
                onBeforeNotify?.();
            }
            let persisted = false;
            try {
                await persistHostSettings(ctx);
                persisted = true;
                if (!settings.enabled) {
                    await syncOrchestratorMemoryHandoff(ctx);
                }
            } catch (err) {
                settings.enabled = prevEnabled;
                if (persisted) {
                    await persistHostSettings(ctx).catch((rollbackErr) => {
                        console.error('[orchestrator/lens] Failed to persist rollback state for setEnabled:', rollbackErr);
                    });
                }
                throw err;
            }
            try { ctx?.eventSource?.emit?.(CONFIG_CHANGED_EVENT); } catch { /* 忽略事件派发异常 */ }
            getWorkbenchApi(ctx)?.notify?.();
        },

        async setMode(mode, { smartDirectorPreset = false } = {}) {
            const next = normalizeMode(mode);
            const ctx = getContext();
            const settings = settingsOf(ctx);
            const prevMode = settings.executionMode;
            const prevSingle = settings.singleAgentModeEnabled;
            const prevDirectorActive = settings.activePresetIds?.director;
            settings.executionMode = next;
            settings.singleAgentModeEnabled = next === 'single';
            // 切换到导演模式时：首次初始化按记忆图开关智能选择 Full / Minimal；
            // 从快速场景卡切入且当前仍是出厂预设槽位时，同步对齐记忆图开关状态
            if (next === 'director') {
                getActivePreset(settings, 'director', { scope: 'global', context: ctx });
                if (smartDirectorPreset) {
                    const currentId = String(settings.activePresetIds?.director || '');
                    const lib = settings.presetLibraries?.director || {};
                    if (!currentId || currentId === 'default' || currentId === 'default-full') {
                        const preferredId = ctx?.getExtensionApi?.('memory-graph')?.isEnabled?.() ? 'default-full' : 'default';
                        if (lib[preferredId]) {
                            settings.activePresetIds.director = preferredId;
                        }
                    }
                }
            }
            invalidateSkillInventory();
            let persisted = false;
            try {
                await persistHostSettings(ctx);
                persisted = true;
                if (next !== 'director') {
                    await syncOrchestratorMemoryHandoff(ctx);
                }
            } catch (err) {
                settings.executionMode = prevMode;
                settings.singleAgentModeEnabled = prevSingle;
                if (settings.activePresetIds && prevDirectorActive !== undefined) {
                    settings.activePresetIds.director = prevDirectorActive;
                }
                invalidateSkillInventory();
                if (persisted) {
                    await persistHostSettings(ctx).catch((rollbackErr) => {
                        console.error('[orchestrator/lens] Failed to persist rollback state for setMode:', rollbackErr);
                    });
                }
                throw err;
            }
            try { ctx?.eventSource?.emit?.(CONFIG_CHANGED_EVENT); } catch { /* 忽略事件派发异常 */ }
            getWorkbenchApi(ctx)?.notify?.();
        },
    };
}
