/**
 * Verifies that role-split chat messages built for extraction / recall /
 * rewrite LLM inputs carry the plugin-floor provenance marker
 * (`sourceFloorIndex`) equal to each frame's `source_index`, so the
 * request dispatcher (`applyPluginLaneRegex`) skips re-cooking texts that
 * were already cooked once at build time (exactly-once contract).
 */

import { describe, test, expect, beforeAll } from '@jest/globals';
import './_mocks/main-module-stack.js';
import { extensionSettingsMock } from './_mocks/main-module-stack.js';

let createEmptyStore;
let defaultSettings;
let getDefaultNodeTypeSchema;
let normalizeNodeTypeSchema;
let normalizeAdvancedSettings;
let configureOverrides;
let runExtractionForStore;

beforeAll(async () => {
    const persistence = await import('../../public/scripts/extensions/memory-graph/persistence.js');
    createEmptyStore = persistence.createEmptyStore;
    const overrides = await import('../../public/scripts/extensions/memory-graph/character-overrides.js');
    configureOverrides = overrides.configure;
    const adv = await import('../../public/scripts/extensions/memory-graph/config-iteration/advanced-settings.js');
    normalizeAdvancedSettings = adv.normalizeAdvancedSettings;
    const main = await import('../../public/scripts/extensions/memory-graph/main.js');
    defaultSettings = main.defaultSettings;
    getDefaultNodeTypeSchema = main.getDefaultNodeTypeSchema;
    normalizeNodeTypeSchema = main.normalizeNodeTypeSchema;
    runExtractionForStore = main.runExtractionForStore;
});

describe('role-split chat message floor provenance', () => {
    test('extraction dialogue turns carry numeric sourceFloorIndex equal to chat[] index while envelope turns leave it unset', async () => {
        const settings = {
            ...structuredClone(defaultSettings),
            enabled: true,
            extractIncludeWorldInfo: false,
            autoCompressionEnabled: false,
            extractBatchTurns: 1,
            extractContextTurns: 1,
            extractExcludeRecentTurns: 0,
            nodeTypeSchema: getDefaultNodeTypeSchema(),
        };
        extensionSettingsMock.memory_graph = settings;
        configureOverrides({
            MODULE_NAME: 'memory_graph',
            defaultSettings,
            normalizeNodeTypeSchema,
            normalizeAdvancedSettings,
            getSettings: () => extensionSettingsMock.memory_graph,
        });

        let capturedTaskMessages = [];
        const context = {
            chat: [
                { mes: 'hello', is_user: true, name: 'User' },
                { mes: 'hi there', is_user: false, name: 'Guide' },
            ],
            characters: [],
            characterId: null,
            worldNames: [],
            generateTask: async (opts) => {
                capturedTaskMessages = opts.taskMessages;
                return {
                    toolCalls: [
                        {
                            name: 'luker_rpg_extract_event_create',
                            args: { summary: 'Greeted the guide.', links: [], no_link_reason: 'No entities mentioned' },
                        },
                        { name: 'luker_rpg_extract_done', args: {} },
                    ],
                };
            },
        };

        await runExtractionForStore(context, createEmptyStore(), { force: true });

        const floorTagged = capturedTaskMessages.filter(m => Number.isFinite(m.sourceFloorIndex));
        expect(floorTagged).toHaveLength(2);
        expect(floorTagged[0].role).toBe('user');
        expect(floorTagged[0].sourceFloorIndex).toBe(0);
        expect(floorTagged[0].content).toContain('hello');
        expect(floorTagged[1].role).toBe('assistant');
        expect(floorTagged[1].sourceFloorIndex).toBe(1);
        expect(floorTagged[1].content).toContain('hi there');

        const envelopeMsgs = capturedTaskMessages.filter(m => !Number.isFinite(m.sourceFloorIndex));
        expect(envelopeMsgs.length).toBeGreaterThan(0);
    });
});
