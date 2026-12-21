// SPDX-License-Identifier: AGPL-3.0-or-later

import { jest } from '@jest/globals';

describe('card-app settings declaration and legacy migration', () => {
    beforeEach(() => {
        jest.resetModules();
    });

    test('migrates legacy character_editor_assistant and workbench.ai.card settings idempotently', async () => {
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
        expect(extensionSettings.card_app.studioApiPresetName).toBe('WbCardConn');
        expect(extensionSettings.card_app.studioLlmPresetName).toBe('WbCardPreset');
        expect(extensionSettings.card_app.migratedFromLegacyCea).toBe(true);

        // User edits card_app settings later; re-running migration must be idempotent and never clobber edits.
        extensionSettings.card_app.autoApprove = false;
        extensionSettings.card_app.studioApiPresetName = 'UserNewConn';
        const second = migrateLegacyCardAppSettings(extensionSettings);
        expect(second.mutated).toBe(false);
        expect(extensionSettings.card_app.autoApprove).toBe(false);
        expect(extensionSettings.card_app.studioApiPresetName).toBe('UserNewConn');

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

    test('declares id "card-app" with hooks.aiSlots slot "card-app-studio" wired to store', async () => {
        const { createWorkbenchRegistry } = await import('../../public/scripts/extensions/workbench/registry.js');
        const { listAiSlots, writeAiSlot } = await import('../../public/scripts/extensions/workbench/model/modules.js');
        const { createCardAppSettingsDef } = await import('../../public/scripts/extensions/card-app/settings-ui.js');
        const { buildCardAppSummaryModel } = await import('../../public/scripts/extensions/card-app/behavior-summary-model.js');

        const saveSettingsDebounced = jest.fn();
        const extensionSettings = {
            card_app: {
                toolCallRetryMax: 3,
                autoApprove: true,
                studioApiPresetName: 'StudioConn',
                studioLlmPresetName: 'StudioPreset',
                cardAppStudioSystemPrompt: 'My prompt',
                migratedFromLegacyCea: true,
            },
        };
        const ctx = {
            extensionSettings,
            saveSettingsDebounced,
            eventSource: { on: jest.fn(), removeListener: jest.fn() },
            eventTypes: { SETTINGS_UPDATED: 'settings_updated' },
        };

        const def = createCardAppSettingsDef({ getContext: () => ctx });
        expect(def.id).toBe('card-app');
        expect(def.extension).toBe('card-app');
        expect(def.hooks?.aiSlots).toHaveLength(1);
        expect(def.hooks.aiSlots[0].id).toBe('card-app-studio');

        const registry = createWorkbenchRegistry();
        const handle = registry.registerSettings(def);
        expect(handle).not.toBeNull();

        const slots = listAiSlots(registry);
        const studioSlot = slots.find(s => s.id === 'card-app-studio');
        expect(studioSlot).toBeDefined();
        expect(studioSlot.connection.value).toBe('StudioConn');
        expect(studioSlot.preset.value).toBe('StudioPreset');

        await writeAiSlot('card-app-studio', 'connection', 'NextConn', registry);
        await writeAiSlot('card-app-studio', 'preset', 'NextPreset', registry);
        expect(extensionSettings.card_app.studioApiPresetName).toBe('NextConn');
        expect(extensionSettings.card_app.studioLlmPresetName).toBe('NextPreset');
        expect(saveSettingsDebounced).toHaveBeenCalled();

        const summary = buildCardAppSummaryModel({ toolCallRetryMax: 3, autoApprove: true });
        expect(summary.rows.length).toBeGreaterThan(0);
    });
});
