// SPDX-License-Identifier: AGPL-3.0-or-later

import { jest } from '@jest/globals';

describe('card-app settings declaration, legacy migration, and unified card-app-studio AI slot', () => {
    const prevLuker = globalThis.Luker;

    beforeEach(() => {
        jest.resetModules();
    });

    afterEach(() => {
        globalThis.Luker = prevLuker;
    });

    test('migrates legacy character_editor_assistant, workbench.ai.card, and duplicate card_app slot fields into workbench.ai["card-app-studio"] idempotently', async () => {
        const {
            MODULE_NAME,
            DEFAULT_CARDAPP_STUDIO_SYSTEM_PROMPT,
            defaultSettings,
            migrateLegacyCardAppSettings,
            ensureCardAppSettings,
        } = await import('../../public/scripts/extensions/card-app/defaults.js');

        expect(MODULE_NAME).toBe('card_app');
        expect(typeof DEFAULT_CARDAPP_STUDIO_SYSTEM_PROMPT).toBe('string');
        expect(DEFAULT_CARDAPP_STUDIO_SYSTEM_PROMPT.length).toBeGreaterThan(100);
        expect(defaultSettings.toolCallRetryMax).toBe(2);
        expect(defaultSettings.autoApprove).toBe(false);
        expect(Object.hasOwn(defaultSettings, 'studioApiPresetName')).toBe(false);
        expect(Object.hasOwn(defaultSettings, 'studioLlmPresetName')).toBe(false);

        const extensionSettings = {
            character_editor_assistant: {
                cardAppStudioSystemPrompt: 'Custom studio prompt from CEA',
                autoApprove: true,
                toolCallRetryMax: 4,
                requestApiPresetName: 'LegacyConn',
                requestLlmPresetName: 'LegacyPreset',
            },
            workbench: {
                ai: {
                    card: {
                        connection: 'WbCardConn',
                        preset: 'WbCardPreset',
                    },
                },
            },
        };

        const first = migrateLegacyCardAppSettings(extensionSettings);
        expect(first.mutated).toBe(true);
        expect(extensionSettings.card_app.cardAppStudioSystemPrompt).toBe('Custom studio prompt from CEA');
        expect(extensionSettings.card_app.autoApprove).toBe(true);
        expect(extensionSettings.card_app.toolCallRetryMax).toBe(4);
        // workbench.ai.card takes precedence over older character_editor_assistant.request* fields
        // and lands directly in the single source of truth workbench.ai['card-app-studio']
        expect(extensionSettings.workbench.ai['card-app-studio']).toEqual({
            connection: 'WbCardConn',
            preset: 'WbCardPreset',
        });
        expect(Object.hasOwn(extensionSettings.card_app, 'studioApiPresetName')).toBe(false);
        expect(Object.hasOwn(extensionSettings.card_app, 'studioLlmPresetName')).toBe(false);
        expect(extensionSettings.card_app.migratedFromLegacyCea).toBe(true);

        // User edits settings later; re-running migration must be idempotent and never clobber edits.
        extensionSettings.card_app.autoApprove = false;
        extensionSettings.workbench.ai['card-app-studio'].connection = 'UserNewConn';
        const second = migrateLegacyCardAppSettings(extensionSettings);
        expect(second.mutated).toBe(false);
        expect(extensionSettings.card_app.autoApprove).toBe(false);
        expect(extensionSettings.workbench.ai['card-app-studio'].connection).toBe('UserNewConn');

        // Deprecated duplicate card_app.studioApiPresetName / studioLlmPresetName keys are consolidated & removed.
        const splitExt = {
            card_app: {
                toolCallRetryMax: 2,
                autoApprove: false,
                studioApiPresetName: 'SplitConn',
                studioLlmPresetName: 'SplitPreset',
                migratedFromLegacyCea: true,
            },
        };
        const splitMigrated = migrateLegacyCardAppSettings(splitExt);
        expect(splitMigrated.mutated).toBe(true);
        expect(splitExt.workbench.ai['card-app-studio']).toEqual({
            connection: 'SplitConn',
            preset: 'SplitPreset',
        });
        expect(Object.hasOwn(splitExt.card_app, 'studioApiPresetName')).toBe(false);
        expect(Object.hasOwn(splitExt.card_app, 'studioLlmPresetName')).toBe(false);

        // ensureCardAppSettings initializes defaults and calls saveSettingsDebounced when mutated.
        const freshCtx = {
            extensionSettings: {},
            saveSettingsDebounced: jest.fn(),
        };
        const ensured = ensureCardAppSettings(freshCtx);
        expect(ensured.toolCallRetryMax).toBe(2);
        expect(ensured.autoApprove).toBe(false);
        expect(ensured.cardAppStudioSystemPrompt).toBe(DEFAULT_CARDAPP_STUDIO_SYSTEM_PROMPT);
        expect(freshCtx.saveSettingsDebounced).toHaveBeenCalled();
    });

    test('Workbench writeAiSlot and studio resolution share workbench.ai["card-app-studio"]', async () => {
        const { createWorkbenchRegistry } = await import('../../public/scripts/extensions/workbench/registry.js');
        const { listAiSlots, writeAiSlot } = await import('../../public/scripts/extensions/workbench/model/modules.js');
        const { createCardAppSettingsDef } = await import('../../public/scripts/extensions/card-app/settings-ui.js');
        const { buildCardAppSummaryModel } = await import('../../public/scripts/extensions/card-app/behavior-summary-model.js');
        const { resolveTaskAiForRole } = await import('../../public/scripts/lens-shared/model/task-ai-assignment.js');

        const saveSettingsDebounced = jest.fn();
        const extensionSettings = {
            card_app: {
                toolCallRetryMax: 3,
                autoApprove: true,
                cardAppStudioSystemPrompt: 'My prompt',
                migratedFromLegacyCea: true,
            },
            workbench: {
                ai: {
                    'card-app-studio': {
                        connection: 'InitialConn',
                        preset: 'InitialPreset',
                    },
                },
            },
        };
        const ctx = {
            extensionSettings,
            saveSettingsDebounced,
            connectionProfiles: {
                list: () => [{ name: 'InitialConn' }, { name: 'WorkbenchConn' }],
            },
            getPresetManager: (api) => (api === 'openai'
                ? { getAllPresets: () => ['InitialPreset', 'WorkbenchPreset'] }
                : null),
            getExtensionApi: () => null,
            eventSource: { on: jest.fn(), removeListener: jest.fn() },
            eventTypes: { SETTINGS_UPDATED: 'settings_updated' },
        };
        globalThis.Luker = { getContext: () => ctx };

        const def = createCardAppSettingsDef({ getContext: () => ctx });
        expect(def.id).toBe('card-app');
        expect(def.extension).toBe('card-app');
        expect(def.hooks?.aiSlots).toHaveLength(1);
        expect(def.hooks.aiSlots[0].id).toBe('card-app-studio');

        expect(Object.hasOwn(extensionSettings.card_app, 'studioApiPresetName')).toBe(false);
        expect(Object.hasOwn(extensionSettings.card_app, 'studioLlmPresetName')).toBe(false);
        expect(resolveTaskAiForRole('card-app-studio', {}, ctx)).toMatchObject({
            apiPresetName: 'InitialConn',
            llmPresetName: 'InitialPreset',
        });

        // Workbench hooks.aiSlots reads the slot and writes back to the exact same slot
        const registry = createWorkbenchRegistry();
        const handle = registry.registerSettings(def);
        expect(handle).not.toBeNull();

        const slots = listAiSlots(registry);
        const studioSlot = slots.find(s => s.id === 'card-app-studio');
        expect(studioSlot).toBeDefined();
        expect(studioSlot.connection.value).toBe('InitialConn');
        expect(studioSlot.preset.value).toBe('InitialPreset');

        await writeAiSlot('card-app-studio', 'connection', 'WorkbenchConn', registry);
        await writeAiSlot('card-app-studio', 'preset', 'WorkbenchPreset', registry);
        expect(extensionSettings.workbench.ai['card-app-studio']).toEqual({
            connection: 'WorkbenchConn',
            preset: 'WorkbenchPreset',
        });
        expect(resolveTaskAiForRole('card-app-studio', {}, ctx)).toMatchObject({
            apiPresetName: 'WorkbenchConn',
            llmPresetName: 'WorkbenchPreset',
        });
        expect(saveSettingsDebounced).toHaveBeenCalled();

        const summary = buildCardAppSummaryModel({ toolCallRetryMax: 3, autoApprove: true });
        expect(summary.rows.length).toBeGreaterThan(0);
    });
});
