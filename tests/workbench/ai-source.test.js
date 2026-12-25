// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, afterEach, jest } from '@jest/globals';
import { resolveAiField, resolveAiRow } from '../../public/scripts/extensions/workbench/model/ai-source.js';
import {
    DEFAULT_SETTINGS,
    aiRequest,
    aiTarget,
    listAiChoices,
    loadSnapshot,
    readApiState,
    readSettings,
    writeSettings,
} from '../../public/scripts/extensions/workbench/source-luker.js';
import {
    BUILTIN_PRESET_IDS,
    BUILTIN_PRESET_REFS,
    CURRENT_PRESET_SENTINEL,
    isCurrentPresetSentinel,
    resolvePluginPresetRef,
} from '../../public/scripts/lib/builtin-presets.js';

describe('workbench AI source resolution (3-tier chain)', () => {
    afterEach(() => {
        delete globalThis.Luker;
    });

    test('a per-target value wins over shared, auxiliary, and fallback', () => {
        expect(resolveAiField({
            own: 'OwnPreset',
            shared: 'SharedPreset',
            auxiliary: 'AuxPreset',
            fallback: { scope: 'current' },
        })).toEqual({ scope: 'target', value: 'OwnPreset' });
    });

    test('falls back to shared setting when target is empty', () => {
        expect(resolveAiField({
            shared: 'SharedPreset',
            auxiliary: 'AuxPreset',
            fallback: { scope: 'current' },
        })).toEqual({ scope: 'shared', value: 'SharedPreset' });
    });

    test('falls back to auxiliary setting when target and shared are empty', () => {
        expect(resolveAiField({
            auxiliary: 'AuxPreset',
            fallback: { scope: 'current' },
        })).toEqual({ scope: 'auxiliary', value: 'AuxPreset' });
    });

    test('returns builtin or current fallback when nothing is selected', () => {
        expect(resolveAiField({
            fallback: { scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly },
        })).toEqual({ scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly });
        expect(resolveAiField({ fallback: { scope: 'current' } }))
            .toEqual({ scope: 'current', value: '' });
    });

    test('returns null when there is no value and no fallback', () => {
        expect(resolveAiField({})).toBeNull();
    });

    test('resolves connection and preset independently across target, shared, and auxiliary tiers', () => {
        expect(resolveAiRow({
            own: { connection: 'OwnConn' },
            shared: { connection: 'SharedConn', preset: 'SharedPreset' },
            auxiliary: { connection: 'AuxConn', preset: 'AuxPreset' },
        })).toEqual({
            connection: { scope: 'target', value: 'OwnConn' },
            preset: { scope: 'shared', value: 'SharedPreset' },
        });

        expect(resolveAiRow({
            own: {},
            shared: { connection: 'SharedConn' },
            auxiliary: { connection: 'AuxConn', preset: 'AuxPreset' },
        })).toEqual({
            connection: { scope: 'shared', value: 'SharedConn' },
            preset: { scope: 'auxiliary', value: 'AuxPreset' },
        });
    });

    test('resolveAiRow supports scope: builtin and preserves CURRENT_PRESET_SENTINEL', () => {
        expect(resolveAiRow({
            own: {},
            shared: {},
            auxiliary: {},
            fallbackConnection: { scope: 'current' },
            fallbackPreset: { scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly },
        })).toEqual({
            connection: { scope: 'current', value: '' },
            preset: { scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly },
        });

        expect(resolveAiRow({
            own: {},
            shared: { preset: CURRENT_PRESET_SENTINEL },
            fallbackPreset: { scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly },
        }).preset).toEqual({ scope: 'shared', value: CURRENT_PRESET_SENTINEL });

        expect(resolveAiRow({
            own: { preset: CURRENT_PRESET_SENTINEL },
            shared: { preset: 'SharedPreset' },
            fallbackPreset: { scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly },
        }).preset).toEqual({ scope: 'target', value: CURRENT_PRESET_SENTINEL });

        expect(resolveAiRow({
            own: { preset: BUILTIN_PRESET_REFS.pluginOnly },
            shared: { preset: CURRENT_PRESET_SENTINEL },
            fallbackPreset: { scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly },
        }).preset).toEqual({ scope: 'target', value: BUILTIN_PRESET_REFS.pluginOnly });
    });

    test('listAiChoices returns connections, presets, auxiliary, currentConnection, builtinToolCleanId, and errors', async () => {
        globalThis.Luker = {
            getContext: () => ({
                connectionProfiles: { list: () => [{ name: 'ConnA' }] },
                presets: { list: () => [{ collection: 'openai', name: 'PresetA' }] },
                chatCompletionSettings: { chat_completion_source: 'openai' },
                getExtensionApi: (name) => (name === 'connection-manager'
                    ? { getState: () => ({ auxiliaryProfile: 'AuxConn', auxiliaryPreset: 'AuxPreset' }) }
                    : null),
            }),
        };

        const choices = await listAiChoices();
        expect(choices).toEqual({
            connections: ['ConnA'],
            presets: ['PresetA'],
            auxiliary: { connection: 'AuxConn', preset: 'AuxPreset' },
            currentConnection: 'openai',
            builtinToolCleanId: BUILTIN_PRESET_REFS.pluginOnly,
            errors: {},
        });
    });

    test('aiTarget calls ctx.resolveTaskAi with the three-tier connection and preset arguments', () => {
        const resolveTaskAi = jest.fn(() => ({ apiPresetName: 'ResolvedConn', llmPresetName: 'ResolvedPreset' }));
        globalThis.Luker = {
            getContext: () => ({ resolveTaskAi }),
        };

        expect(aiTarget('orch', {
            ai: {
                default: { connection: 'SharedConn', preset: 'SharedPreset' },
                orch: { connection: 'OwnConn', preset: '' },
            },
        })).toEqual({
            apiPresetName: 'ResolvedConn',
            llmPresetName: 'ResolvedPreset',
        });

        expect(resolveTaskAi).toHaveBeenCalledWith({
            role: 'auxiliary',
            ownConnection: 'OwnConn',
            ownPreset: '',
            fallbackConnection: 'SharedConn',
            fallbackPreset: 'SharedPreset',
        });
        expect(Object.keys(resolveTaskAi.mock.calls[0][0]).sort()).toEqual([
            'fallbackConnection',
            'fallbackPreset',
            'ownConnection',
            'ownPreset',
            'role',
        ]);
    });

    test('aiTarget defaults unconditionally to built-in plugin-only and maps CURRENT_PRESET_SENTINEL to empty string', () => {
        const coreResolveTaskAi = ({
            ownConnection = '',
            ownPreset = '',
            fallbackConnection = '',
            fallbackPreset = '',
        } = {}) => {
            const pick = (v) => String(v || '').trim();
            const rawPre = pick(ownPreset) || pick(fallbackPreset);
            const llmPresetName = rawPre
                ? (isCurrentPresetSentinel(rawPre)
                    ? ''
                    : resolvePluginPresetRef(rawPre, { defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly }))
                : resolvePluginPresetRef('', { defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly });
            return {
                apiPresetName: pick(ownConnection) || pick(fallbackConnection),
                llmPresetName,
            };
        };

        globalThis.Luker = {
            getContext: () => ({
                resolveTaskAi: coreResolveTaskAi,
                presets: { list: () => [] },
                getPresetManager: () => ({ getAllPresets: () => [] }),
            }),
        };

        expect(aiTarget('ask', { ai: {} })).toEqual({
            apiPresetName: '',
            llmPresetName: BUILTIN_PRESET_REFS.pluginOnly,
        });

        expect(aiTarget('ask', {
            ai: { default: { preset: CURRENT_PRESET_SENTINEL } },
        })).toEqual({
            apiPresetName: '',
            llmPresetName: '',
        });

        expect(aiTarget('ask', {
            ai: {
                default: { preset: CURRENT_PRESET_SENTINEL },
                ask: { preset: BUILTIN_PRESET_REFS.pluginOnly },
            },
        })).toEqual({
            apiPresetName: '',
            llmPresetName: BUILTIN_PRESET_REFS.pluginOnly,
        });

        globalThis.Luker = {
            getContext: () => ({
                resolveTaskAi: coreResolveTaskAi,
                presets: { list: () => [{ collection: 'openai', name: 'plugin-only' }] },
                getPresetManager: () => ({ getAllPresets: () => ['plugin-only'] }),
            }),
        };
        expect(aiTarget('ask', { ai: {} }).llmPresetName).toBe(BUILTIN_PRESET_REFS.pluginOnly);
        expect(aiTarget('ask', { ai: { default: { preset: 'plugin-only' } } }).llmPresetName).toBe('plugin-only');
    });

    test('readSettings migrates legacy plugin iteration AI keys once and debounces save only when mutated', () => {
        const saveSettingsDebounced = jest.fn();
        const ctx = {
            extensionSettings: {
                character_editor_assistant: {
                    requestApiPresetName: 'LegacyCeaConn',
                    requestLlmPresetName: 'LegacyCeaPreset',
                },
                memory_graph: {
                    requestApiPresetName: 'LegacyMgConn',
                    requestLlmPresetName: 'LegacyMgPreset',
                },
            },
            saveSettingsDebounced,
        };

        const first = readSettings(ctx);
        expect(first.ai['card-app-studio']).toEqual({ connection: 'LegacyCeaConn', preset: 'LegacyCeaPreset' });
        expect(ctx.extensionSettings.character_editor_assistant).toEqual({});
        expect(ctx.extensionSettings.memory_graph).toEqual({});
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(1);

        const second = readSettings(ctx);
        expect(second.ai['card-app-studio']).toEqual({ connection: 'LegacyCeaConn', preset: 'LegacyCeaPreset' });
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(1);
    });

    test('readSettings and writeSettings migrate legacy luker_workbench and pill once without dual-writing copy.pill', () => {
        expect(Object.hasOwn(DEFAULT_SETTINGS, 'pill')).toBe(false);

        const saveSettingsDebounced = jest.fn();
        const ctx = {
            extensionSettings: {
                luker_workbench: {
                    pill: true,
                    hotkey: 'alt+w',
                },
            },
            saveSettingsDebounced,
        };

        const migrated = readSettings(ctx);
        expect(migrated.entryMode).toBe('pill');
        expect(Object.hasOwn(migrated, 'pill')).toBe(false);
        expect(Object.hasOwn(ctx.extensionSettings, 'luker_workbench')).toBe(false);
        expect(ctx.extensionSettings.workbench.entryMode).toBe('pill');
        expect(Object.hasOwn(ctx.extensionSettings.workbench, 'pill')).toBe(false);
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(1);

        writeSettings({ ...migrated, entryMode: 'topbar' }, ctx);
        expect(ctx.extensionSettings.workbench.entryMode).toBe('topbar');
        expect(Object.hasOwn(ctx.extensionSettings.workbench, 'pill')).toBe(false);
    });

    test('readApiState propagates errors thrown by connection-manager.getState instead of disguising as uninstalled', () => {
        const ctx = {
            getExtensionApi: (name) => (name === 'connection-manager'
                ? { getState: () => { throw new Error('corrupted connection state'); } }
                : null),
        };
        expect(() => readApiState(ctx)).toThrow('corrupted connection state');
    });

    test('aiRequest forwards target extension toolCallRetryMax and rpmLimit to requestToolTurn', async () => {
        const requestToolTurn = jest.fn(async () => ({ assistantText: 'ok', toolCalls: [] }));
        const ctx = {
            extensionSettings: {
                orchestrator: {
                    toolCallRetryMax: 5,
                    rpmLimit: 12,
                },
            },
            resolveTaskAi: () => ({ apiPresetName: 'OrchConn', llmPresetName: 'OrchPreset' }),
            iterationLibrary: {
                runner: { requestToolTurn },
            },
        };
        globalThis.Luker = { getContext: () => ctx };

        await aiRequest('orch', {
            messages: [{ role: 'user', content: 'hi' }],
            tools: [{ type: 'function', function: { name: 'noop', parameters: { type: 'object' } } }],
        });

        expect(requestToolTurn).toHaveBeenCalledTimes(1);
        expect(requestToolTurn.mock.calls[0][1]).toEqual({
            toolCallRetryMax: 5,
            rpmLimit: 12,
        });
    });

    test('loadSnapshot cardPart expands single string and multi-book array chatMetadata.world_info without joining into comma strings', async () => {
        const makeCtx = ({ worldInfo, chatWorldNames = null }) => ({
            characterId: 0,
            groupId: null,
            characters: [{
                avatar: 'Alice.png',
                name: 'Alice',
                data: { extensions: { world: 'CharPrimary' } },
            }],
            chat: [],
            getCurrentChatId: () => 'chat-1',
            chatMetadata: worldInfo !== undefined ? { world_info: worldInfo } : {},
            ...(chatWorldNames ? { chatWorldInfo: { getNames: () => chatWorldNames, globalSelection: [] } } : {}),
        });

        const emptyRegistry = { getAskProviders: () => [] };

        // Single string chatMetadata.world_info
        globalThis.Luker = { getContext: () => makeCtx({ worldInfo: 'SingleChatBook' }) };
        const singleSnap = await loadSnapshot(emptyRegistry);
        expect(singleSnap.card.books).toEqual(['CharPrimary', 'SingleChatBook']);

        // Multi-book array chatMetadata.world_info
        globalThis.Luker = { getContext: () => makeCtx({ worldInfo: ['BookA', '  BookB  ', '', 'BookA'] }) };
        const arraySnap = await loadSnapshot(emptyRegistry);
        expect(arraySnap.card.books).toEqual(['CharPrimary', 'BookA', 'BookB']);
        expect(arraySnap.card.books).not.toContain('BookA,BookB');

        // Prefers ctx.chatWorldInfo.getNames() when available
        globalThis.Luker = {
            getContext: () => makeCtx({
                worldInfo: ['StaleBook'],
                chatWorldNames: ['BookA', 'BookB'],
            }),
        };
        const apiSnap = await loadSnapshot(emptyRegistry);
        expect(apiSnap.card.books).toEqual(['CharPrimary', 'BookA', 'BookB']);
    });
});
