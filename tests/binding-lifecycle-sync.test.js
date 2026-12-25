/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, afterEach, jest } from '@jest/globals';
import {
    parseConnectionProfileDeleted,
    parseConnectionProfileUpdated,
    parseOpenAiPresetDeleted,
    parseOpenAiPresetRenamed,
    subscribeBindingLifecycle,
    syncNamedBinding,
    syncNamedBindings,
} from '../public/scripts/lib/binding-lifecycle.js';
import { BUILTIN_PRESET_REFS, CURRENT_PRESET_SENTINEL } from '../public/scripts/lib/builtin-presets.js';
import { bindImpersonateLifecycleSync } from '../public/scripts/impersonate.js';
import { activate as activateWorkbench, deactivate as deactivateWorkbench } from '../public/scripts/extensions/workbench/index.js';
import { TEMPLATES } from '../public/scripts/extensions/memory-graph/lens/schema/templates.js';

let syncLibraryFieldReference;

beforeAll(async () => {
    globalThis.Luker = {
        getContext: () => ({
            constants: { promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 }, wiPosition: { before: 0, after: 1 } },
            lib: { yaml: {} },
            extensionSettings: {},
        }),
    };
    ({ syncLibraryFieldReference } = await import('../public/scripts/extensions/orchestrator/preset-lifecycle-hooks.js'));
    delete globalThis.Luker;
});

function createEventBus() {
    const map = new Map();
    const eventSource = {
        on(evt, fn) {
            if (!map.has(evt)) map.set(evt, new Set());
            map.get(evt).add(fn);
        },
        off(evt, fn) {
            map.get(evt)?.delete(fn);
        },
        removeListener(evt, fn) {
            map.get(evt)?.delete(fn);
        },
        async emit(evt, ...args) {
            for (const fn of [...(map.get(evt) || [])]) {
                await fn(...args);
            }
        },
    };
    const eventTypes = {
        APP_READY: 'app_ready',
        SETTINGS_UPDATED: 'settings_updated',
        CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
        CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
        PRESET_RENAMED: 'preset_renamed',
        PRESET_DELETED: 'preset_deleted',
    };
    return { eventSource, eventTypes };
}

afterEach(() => {
    deactivateWorkbench();
    delete globalThis.Luker;
    document.body.innerHTML = '';
});

describe('binding-lifecycle helpers', () => {
    test('parses chat/embed/rerank profile renames and deletes accurately', () => {
        expect(parseConnectionProfileUpdated(
            { id: 'c1', mode: 'cc', name: 'Old' },
            { id: 'c1', mode: 'cc', name: 'Old' },
        )).toBeNull();
        expect(parseConnectionProfileUpdated(
            { id: 'c1', mode: 'cc', name: 'Old' },
            { id: 'c1', mode: 'cc', name: 'New' },
        )).toEqual({ mode: 'chat', id: 'c1', oldName: 'Old', newName: 'New' });
        expect(parseConnectionProfileUpdated(
            { id: 'e1', mode: 'embed', name: 'Old' },
            { id: 'e1', mode: 'embed', name: 'New' },
        )).toEqual({ mode: 'embed', id: 'e1', oldName: 'Old', newName: 'New' });

        expect(parseConnectionProfileDeleted({ id: 'r1', mode: 'rerank', name: 'Rerank A' })).toEqual({
            mode: 'rerank',
            id: 'r1',
            name: 'Rerank A',
            needles: ['r1', 'Rerank A'],
        });
    });

    test('filters OpenAI preset events and ignores non-OpenAI, builtin refs, and current sentinel', () => {
        expect(parseOpenAiPresetRenamed({ apiId: 'novel', oldName: 'A', newName: 'B' })).toBeNull();
        expect(parseOpenAiPresetRenamed({ apiId: 'openai', oldName: BUILTIN_PRESET_REFS.pluginOnly, newName: 'B' })).toBeNull();
        expect(parseOpenAiPresetRenamed({ apiId: 'openai', oldName: CURRENT_PRESET_SENTINEL, newName: 'B' })).toBeNull();
        expect(parseOpenAiPresetRenamed({ apiId: 'openai', oldName: 'Story', newName: 'Story v2' })).toEqual({
            oldName: 'Story',
            newName: 'Story v2',
        });

        expect(parseOpenAiPresetDeleted({ apiId: 'textgenerationwebui', name: 'Story' })).toBeNull();
        expect(parseOpenAiPresetDeleted({ apiId: 'openai', name: BUILTIN_PRESET_REFS.agentDirector })).toBeNull();
        expect(parseOpenAiPresetDeleted({ apiId: 'openai', name: 'Story v2' })).toEqual({ name: 'Story v2' });
    });

    test('routes lifecycle events strictly by profile mode and cleans up on unsubscribe', async () => {
        const { eventSource, eventTypes } = createEventBus();
        const calls = [];
        const unsub = subscribeBindingLifecycle(eventSource, eventTypes, {
            onChatConnectionRenamed: (p) => calls.push(['chat-rename', p.oldName, p.newName]),
            onChatConnectionDeleted: (p) => calls.push(['chat-delete', p.id, p.name]),
            onEmbedProfileDeleted: (p) => calls.push(['embed-delete', p.id]),
            onRerankProfileDeleted: (p) => calls.push(['rerank-delete', p.id]),
            onPresetRenamed: (p) => calls.push(['preset-rename', p.oldName, p.newName]),
            onPresetDeleted: (p) => calls.push(['preset-delete', p.name]),
        });

        await eventSource.emit(eventTypes.CONNECTION_PROFILE_UPDATED, { id: 'e1', mode: 'embed', name: 'A' }, { id: 'e1', mode: 'embed', name: 'B' });
        await eventSource.emit(eventTypes.CONNECTION_PROFILE_UPDATED, { id: 'c1', mode: 'cc', name: 'A' }, { id: 'c1', mode: 'cc', name: 'B' });
        await eventSource.emit(eventTypes.CONNECTION_PROFILE_DELETED, { id: 'e1', mode: 'embed', name: 'B' });
        await eventSource.emit(eventTypes.CONNECTION_PROFILE_DELETED, { id: 'r1', mode: 'rerank', name: 'R' });
        await eventSource.emit(eventTypes.CONNECTION_PROFILE_DELETED, { id: 'c1', mode: 'cc', name: 'B' });
        await eventSource.emit(eventTypes.PRESET_RENAMED, { apiId: 'openai', oldName: 'P1', newName: 'P2' });
        await eventSource.emit(eventTypes.PRESET_RENAMED, {
            apiId: 'openai',
            oldName: 'CardP1',
            newName: 'CardP2',
            origin: { kind: 'character', avatar: 'Alice.png' },
        });
        await eventSource.emit(eventTypes.PRESET_DELETED, { apiId: 'openai', name: 'P2' });
        await eventSource.emit(eventTypes.PRESET_DELETED, {
            apiId: 'openai',
            name: 'CardP2',
            origin: { kind: 'character', avatar: 'Alice.png' },
        });

        expect(calls).toEqual([
            ['chat-rename', 'A', 'B'],
            ['embed-delete', 'e1'],
            ['rerank-delete', 'r1'],
            ['chat-delete', 'c1', 'B'],
            ['preset-rename', 'P1', 'P2'],
            ['preset-delete', 'P2'],
        ]);

        calls.length = 0;
        unsub();
        await eventSource.emit(eventTypes.PRESET_RENAMED, { apiId: 'openai', oldName: 'P1', newName: 'P3' });
        expect(calls).toEqual([]);
    });

    test('syncNamedBinding and syncNamedBindings update only exact trimmed matches', () => {
        const obj = { a: 'Alpha', b: 'Beta', c: 'Alpha' };
        expect(syncNamedBinding(obj, 'a', 'Gamma', 'Delta')).toBe(false);
        expect(syncNamedBindings(obj, ['a', 'b', 'c'], 'Alpha', 'Alpha2')).toBe(true);
        expect(obj).toEqual({ a: 'Alpha2', b: 'Beta', c: 'Alpha2' });
    });
});

describe('subsystem autonomous binding sync', () => {
    test('Workbench activate() syncs workbench.ai (including Ask) even when window is never opened, and never mutates plugin settings', async () => {
        const { eventSource, eventTypes } = createEventBus();
        const saveSettingsDebounced = jest.fn();
        const ctx = {
            eventSource,
            eventTypes,
            saveSettingsDebounced,
            registerExtensionApi: jest.fn(),
            extensionSettings: {
                workbench: {
                    entryMode: 'topbar',
                    ai: {
                        default: { connection: 'Helper API', preset: 'Helper Preset' },
                        ask: { connection: 'Helper API', preset: 'Helper Preset' },
                        card: { connection: 'Helper API', preset: 'Helper Preset' },
                        targets: { world: { connection: 'Helper API', preset: 'Helper Preset' } },
                    },
                },
                memory_graph: {
                    ragRewriteApiPresetName: 'Helper API',
                    ragRewriteLlmPresetName: 'Helper Preset',
                },
            },
        };
        globalThis.Luker = { getContext: () => ctx };

        activateWorkbench();
        saveSettingsDebounced.mockClear();

        await eventSource.emit(
            eventTypes.CONNECTION_PROFILE_UPDATED,
            { id: 'chat-1', mode: 'cc', name: 'Helper API' },
            { id: 'chat-1', mode: 'cc', name: 'Helper API Renamed' },
        );
        await eventSource.emit(
            eventTypes.PRESET_RENAMED,
            { apiId: 'openai', oldName: 'Helper Preset', newName: 'Helper Preset Renamed' },
        );

        expect(ctx.extensionSettings.workbench.ai).toEqual({
            default: { connection: 'Helper API Renamed', preset: 'Helper Preset Renamed' },
            ask: { connection: 'Helper API Renamed', preset: 'Helper Preset Renamed' },
            'card-app-studio': { connection: 'Helper API Renamed', preset: 'Helper Preset Renamed' },
            targets: { world: { connection: 'Helper API Renamed', preset: 'Helper Preset Renamed' } },
        });
        expect(ctx.extensionSettings.workbench.ai.card).toBeUndefined();
        // Workbench must not touch memory_graph settings
        expect(ctx.extensionSettings.memory_graph).toEqual({
            ragRewriteApiPresetName: 'Helper API',
            ragRewriteLlmPresetName: 'Helper Preset',
        });
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(2);
    });

    test('Impersonate lifecycle sync updates api_preset and llm_preset on rename and preserves them on delete', async () => {
        const { eventSource, eventTypes } = createEventBus();
        const powerUser = {
            impersonate: { api_preset: 'FastChat', llm_preset: 'CleanPreset', prompt: '' },
        };
        const saveSettingsDebounced = jest.fn();
        const unsub = bindImpersonateLifecycleSync({
            powerUser,
            saveSettingsDebounced,
            eventSource,
            eventTypes,
        });

        await eventSource.emit(
            eventTypes.CONNECTION_PROFILE_UPDATED,
            { id: 'p1', mode: 'cc', name: 'FastChat' },
            { id: 'p1', mode: 'cc', name: 'FastChat v2' },
        );
        await eventSource.emit(
            eventTypes.PRESET_RENAMED,
            { apiId: 'openai', oldName: 'CleanPreset', newName: 'CleanPreset v2' },
        );
        expect(powerUser.impersonate.api_preset).toBe('FastChat v2');
        expect(powerUser.impersonate.llm_preset).toBe('CleanPreset v2');

        await eventSource.emit(eventTypes.CONNECTION_PROFILE_DELETED, { id: 'p1', mode: 'cc', name: 'FastChat v2' });
        await eventSource.emit(eventTypes.PRESET_DELETED, { apiId: 'openai', name: 'CleanPreset v2' });
        expect(powerUser.impersonate.api_preset).toBe('FastChat v2');
        expect(powerUser.impersonate.llm_preset).toBe('CleanPreset v2');
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(2);
        unsub();
    });

    test('Orchestrator syncLibraryFieldReference updates apiPresetName and promptPresetName across all modes', () => {
        const libs = {
            loop: { l1: { apiPresetName: 'ConnA', promptPresetName: 'PreA' } },
            agenda: {
                a1: {
                    planner: { apiPresetName: 'ConnA', promptPresetName: 'PreA' },
                    agents: {
                        scout: { apiPresetName: 'ConnA', promptPresetName: 'PreA' },
                        other: { apiPresetName: 'ConnB', promptPresetName: 'PreB' },
                    },
                },
            },
            director: {
                d1: {
                    mainAgent: { apiPresetName: 'ConnA', promptPresetName: 'PreA' },
                    subAgents: [{ id: 's1', apiPresetName: 'ConnA', promptPresetName: 'PreA' }],
                },
            },
            spec: {
                sp1: {
                    presets: { p1: { apiPresetName: 'ConnA', promptPresetName: 'PreA' } },
                },
            },
        };

        expect(syncLibraryFieldReference(libs, 'apiPresetName', 'ConnA', 'ConnA-New')).toBe(true);
        expect(syncLibraryFieldReference(libs, 'promptPresetName', 'PreA', 'PreA-New')).toBe(true);

        expect(libs.loop.l1).toEqual({ apiPresetName: 'ConnA-New', promptPresetName: 'PreA-New' });
        expect(libs.agenda.a1.planner).toEqual({ apiPresetName: 'ConnA-New', promptPresetName: 'PreA-New' });
        expect(libs.agenda.a1.agents.scout).toEqual({ apiPresetName: 'ConnA-New', promptPresetName: 'PreA-New' });
        expect(libs.agenda.a1.agents.other).toEqual({ apiPresetName: 'ConnB', promptPresetName: 'PreB' });
        expect(libs.director.d1.mainAgent).toEqual({ apiPresetName: 'ConnA-New', promptPresetName: 'PreA-New' });
        expect(libs.director.d1.subAgents[0]).toEqual({ id: 's1', apiPresetName: 'ConnA-New', promptPresetName: 'PreA-New' });
        expect(libs.spec.sp1.presets.p1).toEqual({ apiPresetName: 'ConnA-New', promptPresetName: 'PreA-New' });
    });

    test('Memory Graph TEMPLATES resolves labels lazily when locale becomes available after module import', () => {
        const simple = TEMPLATES.find(t => t.id === 'simple');
        expect(simple).toBeTruthy();
        expect(simple.name).toBe('Streamlined');

        globalThis.Luker = {
            getContext: () => ({
                createScopedI18n: (tables) => ({
                    translate: (key) => tables['zh-cn']?.[key] ?? key,
                    format: (key) => tables['zh-cn']?.[key] ?? key,
                    t: (s) => String(s[0] || ''),
                    has: (key) => Boolean(tables['zh-cn']?.[key]),
                }),
            }),
        };
        expect(simple.name).toBe('精简');
    });
});
