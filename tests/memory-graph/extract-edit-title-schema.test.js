// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeAll, describe, expect, test } from '@jest/globals';
import './_mocks/main-module-stack.js';
import { validateParsedToolCalls } from '../../public/scripts/lib/function-call-runtime.js';

describe('extract-edit-title-schema', () => {
    // SPDX-License-Identifier: AGPL-3.0-or-later


    let buildDynamicExtractTools;

    beforeAll(async () => {
        ({ buildDynamicExtractTools } = await import('../../public/scripts/extensions/memory-graph/main.js'));
    });

    const toolNamed = (tools, name) => tools.find(tool => tool.function.name === name);

    describe('extract edit tool schema excludes title from set_fields and clear_fields', () => {
        const THREAD_SCHEMA = [{
            id: 'thread',
            editable: true,
            tableColumns: ['title', 'status', 'note'],
            requiredColumns: ['title', 'status', 'note'],
            extractionInstructions: '',
        }];

        test('title is top-level only and absent from set_fields and clear_fields', () => {
            const { tools } = buildDynamicExtractTools(THREAD_SCHEMA, { activeTypes: new Set(['thread']) });
            const edit = toolNamed(tools, 'luker_rpg_extract_thread_edit');
            const props = edit.function.parameters.properties;

            expect(props.title).toEqual({ type: 'string' });
            expect(Object.keys(props.set_fields.properties)).toEqual(['status', 'note']);
            expect(props.set_fields.properties).not.toHaveProperty('title');
            expect(props.clear_fields.items.enum).toEqual(['status', 'note']);
            expect(props.clear_fields.items.enum).not.toContain('title');
        });

        test('real tool validator rejects set_fields.title and accepts top-level title', () => {
            const { tools } = buildDynamicExtractTools(THREAD_SCHEMA, { activeTypes: new Set(['thread']) });

            const badErr = validateParsedToolCalls([{
                name: 'luker_rpg_extract_thread_edit',
                args: { node_id: 'n1', set_fields: { title: 'Renamed' } },
            }], tools);
            expect(badErr).toMatch(/unexpected property/i);

            const okErr = validateParsedToolCalls([{
                name: 'luker_rpg_extract_thread_edit',
                args: { node_id: 'n1', title: 'Renamed', set_fields: { status: 'resolved' } },
            }], tools);
            expect(okErr).toBeNull();
        });

        test('title-only schema omits set_fields and clear_fields so enum is never empty', () => {
            const { tools } = buildDynamicExtractTools([{
                id: 'tag',
                editable: true,
                tableColumns: ['title'],
                requiredColumns: ['title'],
                extractionInstructions: '',
            }], { activeTypes: new Set(['tag']) });

            const edit = toolNamed(tools, 'luker_rpg_extract_tag_edit');
            const props = edit.function.parameters.properties;

            expect(props.title).toEqual({ type: 'string' });
            expect(props.set_fields).toBeUndefined();
            expect(props.clear_fields).toBeUndefined();

            const okErr = validateParsedToolCalls([{
                name: 'luker_rpg_extract_tag_edit',
                args: { node_id: 'n1', title: 'Renamed' },
            }], tools);
            expect(okErr).toBeNull();
        });
    });
});

describe('extract-ops-rejected', () => {
    /**
     * Verifies that a rejected extraction operation is surfaced as a batch
     * failure instead of being silently dropped.
     *
     * Contract:
     *   - `applyExtractionOpsImpl` still returns `{ applied, rejected }` and
     *     never throws on an individual op failure (public write-api depends
     *     on that report shape).
     *   - `assertExtractionOpsApplied(result)` throws when `rejected` is
     *     non-empty, naming the count and the first rejection; it returns
     *     normally when nothing was rejected.
     *   - `processPendingMessageBatchWithLLM` calls it right after applying, so
     *     the throw reaches the batch loop's rollback-and-retry path.
     */


    let createEmptyStore;
    let applyExtractionOpsImpl;
    let assertExtractionOpsApplied;

    beforeAll(async () => {
        const persistence = await import('../../public/scripts/extensions/memory-graph/persistence.js');
        createEmptyStore = persistence.createEmptyStore;
        const main = await import('../../public/scripts/extensions/memory-graph/main.js');
        applyExtractionOpsImpl = main.applyExtractionOpsImpl;
        assertExtractionOpsApplied = main.assertExtractionOpsApplied;
    });

    describe('assertExtractionOpsApplied', () => {
        test('throws when an operation was rejected', () => {
            const store = createEmptyStore();
            const result = applyExtractionOpsImpl(store, [
                { op: 'edit', nodeId: 'nope', setFields: {} },
            ]);
            expect(result.rejected.length).toBeGreaterThan(0);
            expect(() => assertExtractionOpsApplied(result)).toThrow(/rejected/);
        });

        test('names the first rejection in the error message', () => {
            const store = createEmptyStore();
            const result = applyExtractionOpsImpl(store, [
                { op: 'edit', nodeId: 'nope', setFields: {} },
            ]);
            expect(() => assertExtractionOpsApplied(result))
                .toThrow(/Extraction operations rejected: 1 \(first: NODE_NOT_FOUND /);
        });

        test('does not throw when nothing was rejected', () => {
            const result = { applied: [], rejected: [] };
            expect(() => assertExtractionOpsApplied(result)).not.toThrow();
        });
    });
});

describe('extract-tools-links', () => {
    let buildDynamicExtractTools;

    beforeAll(async () => {
        ({ buildDynamicExtractTools } = await import('../../public/scripts/extensions/memory-graph/main.js'));
    });

    const SCHEMA = [{
        id: 'event',
        editable: true,
        tableColumns: ['title', 'summary'],
        requiredColumns: ['title'],
        extractionInstructions: '',
    }];

    const toolNames = (tools) => tools.map(tool => tool.function.name);
    const toolNamed = (tools, name) => tools.find(tool => tool.function.name === name);

    test('links on by default', () => {
        const { tools, specByToolName } = buildDynamicExtractTools(SCHEMA, { activeTypes: new Set(['event']) });
        expect(toolNames(tools)).toEqual(expect.arrayContaining([
            'luker_rpg_extract_event_create',
            'luker_rpg_extract_link_upsert',
            'luker_rpg_extract_link_delete',
            'luker_rpg_extract_done',
        ]));
        expect(specByToolName.has('luker_rpg_extract_link_upsert')).toBe(true);
        const create = toolNamed(tools, 'luker_rpg_extract_event_create');
        expect(Object.keys(create.function.parameters.properties)).toEqual(expect.arrayContaining(['ref', 'links', 'no_link_reason']));
        expect(create.function.parameters.required).toContain('links');
        expect(create.function.parameters.properties.links.items.properties.direction.type).toBe('string');
        expect(create.function.parameters.properties.links.items.properties.direction.enum).toEqual(['outgoing', 'incoming', 'bidirectional']);
        const linkUpsert = toolNamed(tools, 'luker_rpg_extract_link_upsert');
        expect(linkUpsert.function.parameters.properties.links.items.properties.direction.type).toBe('string');
        expect(linkUpsert.function.parameters.properties.links.items.properties.direction.enum).toEqual(['outgoing', 'incoming', 'bidirectional']);
    });

    test('allowLinks false drops the link face', () => {
        const { tools, specByToolName } = buildDynamicExtractTools(SCHEMA, {
            activeTypes: new Set(['event']),
            allowLinks: false,
        });
        expect(toolNames(tools)).toContain('luker_rpg_extract_event_create');
        expect(toolNames(tools)).toContain('luker_rpg_extract_done');
        expect(toolNames(tools)).not.toContain('luker_rpg_extract_link_upsert');
        expect(toolNames(tools)).not.toContain('luker_rpg_extract_link_delete');
        expect(specByToolName.has('luker_rpg_extract_link_upsert')).toBe(false);
        expect(specByToolName.has('luker_rpg_extract_link_delete')).toBe(false);
        const create = toolNamed(tools, 'luker_rpg_extract_event_create');
        const props = Object.keys(create.function.parameters.properties);
        expect(props).toContain('ref');
        expect(props).not.toContain('links');
        expect(props).not.toContain('no_link_reason');
        expect(create.function.parameters.required).not.toContain('links');
    });
});

describe('schema-card-cadence', () => {
    /**
     * Verifies that force-update node types do not carry an extraction cadence:
     *   - the default `event` type (force-update) ships without `extractEveryN`
     *   - `normalizeNodeTypeSchema` does not synthesize `extractEveryN` for
     *     force-update types, but leaves an already-persisted value untouched
     *
     * main.js transitively pulls script.js / lib.js / popup.js etc. at module
     * load. The shared mock stack at `./_mocks/main-module-stack.js` registers
     * the jest.unstable_mockModule calls at import time so main.js loads under
     * jest. That side-effect import MUST come before any SUT import.
     */


    let normalizeNodeTypeSchema;
    let getDefaultNodeTypeSchema;

    beforeAll(async () => {
        const mod = await import('../../public/scripts/extensions/memory-graph/main.js');
        normalizeNodeTypeSchema = mod.normalizeNodeTypeSchema;
        getDefaultNodeTypeSchema = mod.getDefaultNodeTypeSchema;
    });

    describe('default node-type schema — event carries no cadence', () => {
        test('event ships without extractEveryN', () => {
            const event = getDefaultNodeTypeSchema().find(t => t.id === 'event');
            expect(event).toBeDefined();
            expect('extractEveryN' in event).toBe(false);
        });
    });

    describe('normalizeNodeTypeSchema — cadence guard for force-update types', () => {
        test('force-update entry without extractEveryN comes out without the key', () => {
            const out = normalizeNodeTypeSchema([
                { id: 'event', forceUpdate: true, tableName: 'event_table' },
            ]);
            const event = out.find(t => t.id === 'event');
            expect(event).toBeDefined();
            expect('extractEveryN' in event).toBe(false);
        });

        test('force-update entry with a persisted extractEveryN keeps its value', () => {
            const out = normalizeNodeTypeSchema([
                { id: 'event', forceUpdate: true, extractEveryN: 4, tableName: 'event_table' },
            ]);
            const event = out.find(t => t.id === 'event');
            expect(event.extractEveryN).toBe(4);
        });

        test('non-force-update entry still gets extractEveryN filled', () => {
            const out = normalizeNodeTypeSchema([
                { id: 'custom', forceUpdate: false, tableName: 'custom_table' },
            ]);
            const custom = out.find(t => t.id === 'custom');
            expect(custom.extractEveryN).toBe(1);
        });
    });
});
