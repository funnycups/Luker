/**
 * @jest-environment jsdom
 */
import './_mocks/luker-zh.js';
import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { createSchemaView } from '../../../public/scripts/extensions/memory-graph/lens/schema/schema-view.js';
import { attachWorkbench } from '../../_wb-ctx.js';

const clone = (v) => JSON.parse(JSON.stringify(v));

function flushMicrotasks() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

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

describe('schema-view fixes & Workbench AI navigation', () => {
    let openSpy;

    beforeEach(() => {
        document.body.innerHTML = '';
        globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };
        globalThis.cancelAnimationFrame = () => {};
        openSpy = jest.fn();
        const prevGetContext = globalThis.Luker.getContext;
        const baseCtx = prevGetContext();
        globalThis.Luker = {
            getContext: () => (attachWorkbench({
                ...baseCtx,
                workbench: { open: openSpy },
            })),
        };
    });

    function mountSchemaView(writeSpy = jest.fn(async () => ({}))) {
        const app = {
            root: document.createElement('div'),
            model: () => ({ typeCounts: new Map([['event', 2], ['character_sheet', 1]]) }),
            isCompact: () => false,
            reload: jest.fn(),
            showToast: jest.fn(),
            openStatus: jest.fn(),
        };
        const source = {
            schema: {
                read: async () => ({
                    scope: 'global',
                    hasCharacter: true,
                    avatar: 'alice.png',
                    characterName: 'Alice',
                    types: clone(SCHEMA_TYPES),
                    defaults: clone(SCHEMA_TYPES),
                    labels: {},
                }),
                write: writeSpy,
                restore: jest.fn(async () => {}),
                clearCharacter: jest.fn(async () => true),
            },
        };
        const view = createSchemaView(app, source);
        app.root.appendChild(view.el);
        document.body.appendChild(app.root);
        return { app, source, view, writeSpy };
    }

    test('renders compression toggle unconditionally for non-event types', async () => {
        const { view } = mountSchemaView();
        view.render();
        await flushMicrotasks();

        const typeButtons = [...view.el.querySelectorAll('.ml-schema-type')];
        expect(typeButtons.length).toBe(2);
        typeButtons[1].click(); // select character_sheet (compression mode: none)
        await flushMicrotasks();

        const flagSwitches = [...view.el.querySelectorAll('.ml-schema-flag')];
        expect(flagSwitches.length).toBe(3);
    });

    test('renders primaryKeyColumns multi-select checkboxes and saves updated keys with expectedAvatar', async () => {
        const writeSpy = jest.fn(async () => ({}));
        const { app, view } = mountSchemaView(writeSpy);
        view.render();
        await flushMicrotasks();

        const typeButtons = [...view.el.querySelectorAll('.ml-schema-type')];
        typeButtons[1].click();
        await flushMicrotasks();

        const pkLabel = [...view.el.querySelectorAll('.ml-aiset-label')]
            .find(el => el.textContent.includes('主键') || el.textContent.includes('Primary Key'));
        expect(pkLabel).toBeTruthy();

        const pkField = pkLabel.closest('.ml-aiset-field');
        const checkboxes = [...pkField.querySelectorAll('[role="checkbox"]')];
        expect(checkboxes.length).toBe(3);
        expect(checkboxes[0].getAttribute('aria-checked')).toBe('true');
        expect(checkboxes[1].getAttribute('aria-checked')).toBe('false');

        // Toggle 'aliases' into primaryKeyColumns
        checkboxes[1].click();
        await flushMicrotasks();

        // Switch scope to character so expectedAvatar is passed
        const scopeButtons = [...view.el.querySelectorAll('.ml-schema-scope-seg [role="group"] button, .ml-schema-scope-seg button')];
        scopeButtons[1].click();
        await flushMicrotasks();

        const saveBtn = [...view.el.querySelectorAll('.ml-schema-actions button')].at(-1);
        expect(saveBtn.disabled).toBe(false);
        saveBtn.click();
        await flushMicrotasks();

        const confirmBtn = [...app.root.querySelectorAll('.ml-dialog-backdrop button')].at(-1);
        expect(confirmBtn).toBeTruthy();
        confirmBtn.click();
        await flushMicrotasks();

        expect(writeSpy).toHaveBeenCalledTimes(1);
        const [writtenTypes, writeOpts] = writeSpy.mock.calls[0];
        expect(writtenTypes[1].primaryKeyColumns).toEqual(['title', 'aliases']);
        expect(writeOpts.scope).toBe('character');
        expect(writeOpts.expectedAvatar).toBe('alice.png');
    });

    test('AI configure buttons navigate to Workbench AI page for memory', async () => {
        const { view } = mountSchemaView();
        view.render();
        await flushMicrotasks();

        const aiBtn = view.el.querySelector('.ml-schema-aibtn');
        expect(aiBtn).toBeTruthy();
        aiBtn.click();
        expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({ page: 'ask', ws: 'memory' }));

        const typeAiBtn = view.el.querySelector('.ml-schema-suggest');
        expect(typeAiBtn).toBeTruthy();
        typeAiBtn.click();
        expect(openSpy).toHaveBeenCalledTimes(2);
        expect(openSpy.mock.calls[1][0]).toEqual(expect.objectContaining({ page: 'ask', ws: 'memory' }));
    });

    test('disables extractEveryN when forceUpdate is checked and reflects primaryKeyColumns fallback immediately when latestOnly is true', async () => {
        const { view } = mountSchemaView();
        view.render();
        await flushMicrotasks();

        // Select character_sheet (forceUpdate: false, latestOnly: true, primaryKeyColumns: ['title'])
        const typeButtons = [...view.el.querySelectorAll('.ml-schema-type')];
        typeButtons[1].click();
        await flushMicrotasks();

        const findNumberInput = (labelSub) => [...view.el.querySelectorAll('.ml-aiset-field')]
            .find(el => el.querySelector('.ml-aiset-label')?.textContent.includes(labelSub))
            ?.querySelector('input[type="number"]');
        const findCheckbox = (labelSub) => [...view.el.querySelectorAll('[role="checkbox"]')]
            .find(el => el.textContent.includes(labelSub));

        const extractInputBefore = findNumberInput('间隔') || findNumberInput('每') || findNumberInput('Extract Every N');
        expect(extractInputBefore).toBeTruthy();
        expect(extractInputBefore.disabled).toBe(false);

        const forceCheck = findCheckbox('强制') || findCheckbox('Force Update');
        expect(forceCheck).toBeTruthy();
        forceCheck.click();
        await flushMicrotasks();

        const extractInputAfter = findNumberInput('间隔') || findNumberInput('每') || findNumberInput('Extract Every N');
        expect(extractInputAfter === null || extractInputAfter.disabled === true).toBe(true);

        // Unchecking the only primaryKeyColumn ('title') while latestOnly is true immediately reflects fallback ['title', 'aliases']
        const pkLabel = [...view.el.querySelectorAll('.ml-aiset-label')]
            .find(el => el.textContent.includes('主键') || el.textContent.includes('Primary Key'));
        const pkField = pkLabel.closest('.ml-aiset-field');
        const pkBoxes = [...pkField.querySelectorAll('[role="checkbox"]')];
        expect(pkBoxes[0].getAttribute('aria-checked')).toBe('true');
        expect(pkBoxes[1].getAttribute('aria-checked')).toBe('false');

        pkBoxes[0].click();
        await flushMicrotasks();

        const pkFieldAfter = [...view.el.querySelectorAll('.ml-aiset-label')]
            .find(el => el.textContent.includes('主键') || el.textContent.includes('Primary Key'))
            .closest('.ml-aiset-field');
        const pkBoxesAfter = [...pkFieldAfter.querySelectorAll('[role="checkbox"]')];
        expect(pkBoxesAfter[0].getAttribute('aria-checked')).toBe('true');
        expect(pkBoxesAfter[1].getAttribute('aria-checked')).toBe('true');
        expect(pkBoxesAfter[2].getAttribute('aria-checked')).toBe('false');
    });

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

    test('automatically syncs updated nodeTypeSchema on external settings change when clean, and preserves dirty local edits until discarded', async () => {
        let currentTypes = clone(SCHEMA_TYPES);
        const listeners = new Set();
        const app = {
            root: document.createElement('div'),
            model: () => ({ typeCounts: new Map([['event', 2], ['character_sheet', 1]]) }),
            isCompact: () => false,
            reload: jest.fn(),
            showToast: jest.fn(),
            openStatus: jest.fn(),
        };
        const source = {
            schema: {
                read: async () => ({
                    scope: 'global',
                    hasCharacter: true,
                    avatar: 'alice.png',
                    characterName: 'Alice',
                    types: clone(currentTypes),
                    defaults: clone(SCHEMA_TYPES),
                    labels: {},
                    globalSettings: {
                        autoCompressionEnabled: true,
                        persistentInjectionMaxSeqDistance: 0,
                        recallMethod: 'llm',
                        ragDefaultPerTypeK: 0,
                    },
                }),
                write: jest.fn(async () => ({})),
                restore: jest.fn(async () => {}),
                clearCharacter: jest.fn(async () => true),
            },
            settings: {
                read: () => ({
                    values: { autoCompressionEnabled: true, recallMethod: 'llm', ragDefaultPerTypeK: 0 },
                    advanced: { values: { persistentInjectionMaxSeqDistance: 0 } },
                }),
                subscribe: (fn) => {
                    listeners.add(fn);
                    return () => listeners.delete(fn);
                },
            },
        };
        const view = createSchemaView(app, source);
        app.root.appendChild(view.el);
        document.body.appendChild(app.root);

        try {
            view.render();
            await flushMicrotasks();
            expect([...view.el.querySelectorAll('.ml-schema-type')].map(el => el.textContent)).toHaveLength(2);

            // External pack / snapshot adds a new 'faction' type while view is clean
            currentTypes = [
                ...clone(SCHEMA_TYPES),
                {
                    id: 'faction',
                    label: 'Faction Ledger',
                    tableName: 'faction_table',
                    tableColumns: ['title', 'standing'],
                    embeddingColumns: ['title'],
                    columnHints: { title: 'Name', standing: 'Standing' },
                    requiredColumns: ['title'],
                    extractHint: 'Factions',
                    extractionInstructions: 'FACTION RULES',
                    alwaysInject: true,
                    latestOnly: true,
                    primaryKeyColumns: ['title'],
                    compression: { mode: 'none', threshold: 6, fanIn: 3, maxDepth: 6, keepRecentLeaves: 0, summarizeInstruction: '' },
                },
            ];
            for (const fn of [...listeners]) fn('SETTINGS_UPDATED');
            await flushMicrotasks();

            const syncedNames = [...view.el.querySelectorAll('.ml-schema-type-name')].map(el => el.textContent);
            expect(syncedNames).toContain('Faction Ledger');
            expect(view.isDirty()).toBe(false);

            // Now user makes a local unsaved edit -> external update MUST NOT clobber dirty drafts
            const typeBtns = [...view.el.querySelectorAll('.ml-schema-type')];
            typeBtns[1].click();
            await flushMicrotasks();
            const nameInput = view.el.querySelector('.ml-schema-typename');
            nameInput.value = 'My Unsaved Draft Title';
            nameInput.dispatchEvent(new Event('input', { bubbles: true }));
            expect(view.isDirty()).toBe(true);

            currentTypes = [
                ...currentTypes,
                {
                    id: 'quest_item',
                    label: 'Quest Item',
                    tableName: 'quest_item_table',
                    tableColumns: ['title'],
                    embeddingColumns: ['title'],
                    columnHints: { title: 'Item' },
                    requiredColumns: ['title'],
                    extractHint: 'Items',
                    extractionInstructions: '',
                    alwaysInject: false,
                    latestOnly: true,
                    primaryKeyColumns: ['title'],
                    compression: { mode: 'none', threshold: 6, fanIn: 3, maxDepth: 6, keepRecentLeaves: 0, summarizeInstruction: '' },
                },
            ];
            for (const fn of [...listeners]) fn('SETTINGS_UPDATED');
            await flushMicrotasks();

            expect(view.isDirty()).toBe(true);
            expect(view.el.querySelector('.ml-schema-typename').value).toBe('My Unsaved Draft Title');
            expect([...view.el.querySelectorAll('.ml-schema-type-name')].map(el => el.textContent)).not.toContain('Quest Item');

            // Clicking Discard changes clears dirty edits and pulls the pending external schema update
            const discardBtn = [...view.el.querySelectorAll('.ml-schema-actions button')]
                .find(b => b.textContent.includes('Discard') || b.textContent.includes('放弃'));
            expect(discardBtn).toBeTruthy();
            discardBtn.click();
            await flushMicrotasks();

            expect(view.isDirty()).toBe(false);
            expect([...view.el.querySelectorAll('.ml-schema-type-name')].map(el => el.textContent)).toContain('Quest Item');
        } finally {
            view.destroy();
        }
    });
});
