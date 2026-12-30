import './_mocks/luker-zh.js';
import { describe, test, expect, jest } from '@jest/globals';

const SCHEMA_TYPES = [
    {
        id: 'event',
        label: 'Event',
        tableName: 'event_table',
        tableColumns: ['summary'],
        embeddingColumns: ['summary'],
        columnHints: { summary: 'Event summary' },
        requiredColumns: ['summary'],
        extractHint: 'Critical plot events',
        extractionInstructions: 'EVENT RULES',
        alwaysInject: true,
        latestOnly: false,
        primaryKeyColumns: [],
        compression: { mode: 'hierarchical', threshold: 5, fanIn: 3, maxDepth: 10, keepRecentLeaves: 3, summarizeInstruction: 'COMPRESS' },
    },
    {
        id: 'character_sheet',
        label: 'Character Sheet',
        tableName: 'character_table',
        tableColumns: ['title', 'aliases', 'identity'],
        embeddingColumns: ['title', 'aliases'],
        columnHints: { title: 'Name', aliases: 'Nicknames', identity: 'Identity' },
        requiredColumns: ['title'],
        extractHint: 'Character facts',
        extractionInstructions: 'CHAR RULES',
        alwaysInject: false,
        latestOnly: true,
        primaryKeyColumns: ['title'],
        compression: { mode: 'none', threshold: 6, fanIn: 3, maxDepth: 6, keepRecentLeaves: 0, summarizeInstruction: '' },
    },
];

describe('schema-view templates & settings definition', () => {
    test('buildTemplate uses localized extractionInstructions without hardcoded Chinese in en locale and MEMORY_SETTINGS_DEF syncs template labels & lorebookEntryOrderBase bounds', async () => {
        const { TEMPLATES, buildTemplate } = await import('../../../public/scripts/extensions/memory-graph/lens/schema/templates.js');
        const { registerStandardPlugins } = await import('../../workbench/_plugin-defs.js');

        const prevLuker = globalThis.Luker;
        const testCtx = {
            getCurrentLocale: () => 'en',
            translate: s => String(s ?? ''),
            extensionSettings: { memory_graph: { enabled: true, updateEvery: 2, llmVisibleRecentMessages: 5 }, memory_lens: {} },
            saveSettingsDebounced: jest.fn(),
        };
        try {
            globalThis.Luker = { getContext: () => testCtx };
            const customEnTpl = {
                id: 'custom_en',
                name: 'Custom EN',
                note: 'English template',
                types: [{
                    id: 'bond',
                    label: 'Bond',
                    intro: 'Long-term bond between characters.',
                    columns: [
                        { key: 'title', label: 'Both sides', hint: 'Format A x B' },
                        { key: 'promise', label: 'Promises', hint: 'Unkept promises' },
                    ],
                    always: true,
                    latest: true,
                    required: ['title'],
                    keywords: ['bond'],
                }],
            };
            const builtEn = buildTemplate(customEnTpl, SCHEMA_TYPES, SCHEMA_TYPES);
            const bondSpec = builtEn.types.find(t => t.id === 'bond');
            expect(bondSpec.extractionInstructions).toContain('Field rules:');
            expect(bondSpec.extractionInstructions).toContain('(required)');
            expect(bondSpec.extractionInstructions).not.toMatch(/[\u4e00-\u9fff]/);
            expect(Object.keys(builtEn.labels)).toContain('bond');

            const romance = TEMPLATES.find(t => t.id === 'romance');
            expect(Object.keys(buildTemplate(romance, SCHEMA_TYPES, SCHEMA_TYPES).labels)).toContain('relationship');

            let mgDef = null;
            await registerStandardPlugins({
                registerSettings(def) {
                    if (def.id === 'memory-graph') mgDef = def;
                    return { unregister() {} };
                },
            }, { only: ['memory-graph'] });
            expect(mgDef).toBeTruthy();

            const allFields = mgDef.groups.flatMap(g => g.fields || []);
            const orderField = allFields.find(f => f.key === 'lorebookEntryOrderBase');
            expect(orderField).toMatchObject({ min: 100, max: 100000 });

            await mgDef.store.set('schemaTemplate', 'romance');
            expect(Object.keys(globalThis.Luker.getContext().extensionSettings.memory_lens.columnLabels || {})).toContain('relationship');
        } finally {
            globalThis.Luker = prevLuker;
        }
    });
});
