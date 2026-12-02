// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest, beforeAll, beforeEach } from '@jest/globals';
import './_mocks/main-module-stack.js';
import { extensionSettingsMock } from './_mocks/main-module-stack.js';

const toastrInfos = [];
const toastrErrors = [];

globalThis.toastr = {
    info: (msg) => { toastrInfos.push(String(msg || '')); return null; },
    success: () => null,
    warning: () => null,
    error: (msg) => { toastrErrors.push(String(msg || '')); return null; },
    clear: () => {},
};

let createEmptyStore;
let defaultSettings;
let getDefaultNodeTypeSchema;
let createNode;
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
    createNode = main._createNodeForTest;
    normalizeNodeTypeSchema = main.normalizeNodeTypeSchema;
    runExtractionForStore = main.runExtractionForStore;
});

function makeSettings(extra = {}) {
    return {
        ...structuredClone(defaultSettings),
        enabled: true,
        extractIncludeWorldInfo: false,
        autoCompressionEnabled: false,
        extractBatchTurns: 1,
        extractContextTurns: 1,
        extractExcludeRecentTurns: 0,
        nodeTypeSchema: getDefaultNodeTypeSchema(),
        ...extra,
    };
}

function makeChatContext(generateTaskImpl, turns = 1) {
    const chat = [];
    for (let i = 1; i <= turns; i += 1) {
        chat.push({ is_user: true, name: 'User', mes: `User action ${i}` });
        chat.push({ is_user: false, name: 'Guide', mes: `Guide reply ${i}` });
    }
    return {
        chat,
        characters: [],
        characterId: null,
        worldNames: [],
        generateTask: jest.fn(generateTaskImpl),
    };
}

beforeEach(() => {
    toastrInfos.length = 0;
    toastrErrors.length = 0;
    extensionSettingsMock.memory_graph = makeSettings();
    configureOverrides({
        MODULE_NAME: 'memory_graph',
        defaultSettings,
        normalizeNodeTypeSchema,
        normalizeAdvancedSettings,
        getSettings: () => extensionSettingsMock.memory_graph,
    });
});

describe('Memory Graph multi-turn extraction continuation', () => {
    test('single-round regression: [event_create, done] completes in 1 generateTask call and commits the event node', async () => {
        const store = createEmptyStore();
        const context = makeChatContext(async () => ({
            toolCalls: [
                {
                    name: 'luker_rpg_extract_event_create',
                    args: {
                        summary: '时间: Day 1 08:00\n地点: Gate\n\nMet at the northern gate.',
                        links: [],
                        no_link_reason: 'standalone opening event',
                    },
                },
                { name: 'luker_rpg_extract_done', args: {} },
            ],
        }));

        const extracted = await runExtractionForStore(context, store, { force: true });

        expect(extracted).toBe(true);
        expect(context.generateTask).toHaveBeenCalledTimes(1);
        expect(toastrInfos).toEqual([]);
        expect(toastrErrors).toEqual([]);
        const events = Object.values(store.nodes).filter(n => n.type === 'event' && !n.archived);
        expect(events).toHaveLength(1);
        expect(events[0].fields.summary).toContain('Met at the northern gate.');
    });

    test('multi-turn continuation replays assistant CoT/native blocks and tool results with opt-out flags and resolves cross-round ref links', async () => {
        extensionSettingsMock.memory_graph = makeSettings({
            extractMaxContinuations: 3,
            toolCallRetryMax: 0,
        });
        const store = createEmptyStore();
        const capturedRounds = [];
        let round = 0;

        const context = makeChatContext(async (opts) => {
            capturedRounds.push(opts.taskMessages.map(m => structuredClone(m)));
            const currentRound = round++;
            if (currentRound === 0) {
                return {
                    assistantText: '<thought>Plan: create char {{user}} then event</thought>',
                    reasoning: 'chain',
                    signature: 'sig-1',
                    nativeParts: [{ thought: true, text: 'p' }],
                    nativeContentBlocks: [{ type: 'thinking', thinking: 'c' }],
                    responsesOutputItems: [{ type: 'reasoning', id: 'rs_1' }],
                    toolCalls: [
                        {
                            id: 'call_char_1',
                            name: 'luker_rpg_extract_character_sheet_create',
                            args: { ref: 'c1', title: 'Elena', identity: 'Scout' },
                        },
                    ],
                };
            }
            if (currentRound === 1) {
                return {
                    assistantText: '<thought>Now record event linked to c1</thought>',
                    toolCalls: [
                        {
                            id: 'call_event_1',
                            name: 'luker_rpg_extract_event_create',
                            args: {
                                summary: '时间: Day 1 09:00\n地点: Harbor\n\nElena scouted the harbor.',
                                links: [{ target_ref: 'c1', relation: 'mentions', direction: 'outgoing' }],
                            },
                        },
                    ],
                };
            }
            return {
                toolCalls: [
                    { id: 'call_done_1', name: 'luker_rpg_extract_done', args: {} },
                ],
            };
        });

        const extracted = await runExtractionForStore(context, store, { force: true });

        expect(extracted).toBe(true);
        expect(context.generateTask).toHaveBeenCalledTimes(3);
        expect(toastrInfos).toEqual([]);

        const round1Messages = capturedRounds[1];
        const round1Assistant = round1Messages[round1Messages.length - 2];
        const round1Tool = round1Messages[round1Messages.length - 1];

        expect(round1Assistant).toMatchObject({
            role: 'assistant',
            content: '<thought>Plan: create char {{user}} then event</thought>',
            reasoning: 'chain',
            signature: 'sig-1',
            native_parts: [{ thought: true, text: 'p' }],
            native_content_blocks: [{ type: 'thinking', thinking: 'c' }],
            responses_output_items: [{ type: 'reasoning', id: 'rs_1' }],
            substituteMacros: false,
            applyPluginRegex: false,
        });
        expect(round1Assistant.tool_calls).toHaveLength(1);
        expect(round1Assistant.tool_calls[0].id).toBe('call_char_1');
        expect(round1Assistant.tool_calls[0].function.name).toBe('luker_rpg_extract_character_sheet_create');

        expect(round1Tool).toMatchObject({
            role: 'tool',
            tool_call_id: 'call_char_1',
            substituteMacros: false,
            applyPluginRegex: false,
        });
        expect(round1Tool.content).toContain('Recorded create character_sheet (ref: c1).');
        expect(round1Tool.content).toContain('Missing required type(s): event');
        expect(round1Tool.content).toContain('luker_rpg_extract_done');

        const round2Messages = capturedRounds[2];
        const round2Tool = round2Messages[round2Messages.length - 1];
        expect(round2Messages[round2Messages.length - 2].substituteMacros).toBe(false);
        expect(round2Messages[round2Messages.length - 2].applyPluginRegex).toBe(false);
        expect(round2Tool.substituteMacros).toBe(false);
        expect(round2Tool.applyPluginRegex).toBe(false);
        expect(round2Tool.content).toContain('Recorded create event.');
        expect(round2Tool.content).not.toContain('Missing required type(s)');
        expect(round2Tool.content).toContain('luker_rpg_extract_done');

        const charNode = Object.values(store.nodes).find(n => n.type === 'character_sheet' && n.title === 'Elena');
        const eventNode = Object.values(store.nodes).find(n => n.type === 'event');
        expect(charNode).toBeDefined();
        expect(eventNode).toBeDefined();
        expect(store.edges).toEqual(expect.arrayContaining([
            expect.objectContaining({
                from: eventNode.id,
                to: charNode.id,
                type: 'mentions',
            }),
        ]));
    });

    test('duplicate tool call IDs across rounds are rewritten by reservedToolCallIds', async () => {
        extensionSettingsMock.memory_graph = makeSettings({
            extractMaxContinuations: 3,
            toolCallRetryMax: 0,
        });
        const store = createEmptyStore();
        let round2Messages = null;
        let round = 0;

        const context = makeChatContext(async (opts) => {
            const currentRound = round++;
            if (currentRound === 0) {
                return {
                    toolCalls: [
                        {
                            id: 'call_1',
                            name: 'luker_rpg_extract_character_sheet_create',
                            args: { ref: 'c1', title: 'Elena' },
                        },
                    ],
                };
            }
            if (currentRound === 1) {
                return {
                    toolCalls: [
                        {
                            id: 'call_1',
                            name: 'luker_rpg_extract_event_create',
                            args: {
                                summary: '时间: Day 1 10:00\n地点: Wharf\n\nEvent recorded.',
                                links: [],
                                no_link_reason: 'standalone',
                            },
                        },
                    ],
                };
            }
            round2Messages = opts.taskMessages.map(m => structuredClone(m));
            return {
                toolCalls: [
                    { id: 'call_done', name: 'luker_rpg_extract_done', args: {} },
                ],
            };
        });

        const extracted = await runExtractionForStore(context, store, { force: true });
        expect(extracted).toBe(true);
        expect(context.generateTask).toHaveBeenCalledTimes(3);

        const toolResultIds = round2Messages
            .filter(m => m.role === 'tool')
            .map(m => m.tool_call_id);
        expect(toolResultIds).toHaveLength(2);
        expect(toolResultIds[0]).toBe('call_1');
        expect(toolResultIds[1]).not.toBe('call_1');
        expect(new Set(toolResultIds).size).toBe(2);

        const assistantCallIds = round2Messages
            .filter(m => m.role === 'assistant' && Array.isArray(m.tool_calls))
            .flatMap(m => m.tool_calls.map(tc => tc.id));
        expect(assistantCallIds).toEqual(toolResultIds);
    });

    test('in-place validation repair across rounds resets per-round error state on the next round', async () => {
        extensionSettingsMock.memory_graph = makeSettings({
            extractMaxContinuations: 3,
            toolCallRetryMax: 0,
        });
        const store = createEmptyStore();
        const existingChar = createNode(store, {
            type: 'character_sheet',
            title: 'Elena',
            fields: { title: 'Elena', identity: 'Scout' },
            seqTo: 0,
        });
        const capturedRounds = [];
        let round = 0;

        const context = makeChatContext(async (opts) => {
            capturedRounds.push(opts.taskMessages.map(m => structuredClone(m)));
            const currentRound = round++;
            if (currentRound === 0) {
                return {
                    toolCalls: [
                        {
                            id: 'r0_ev',
                            name: 'luker_rpg_extract_event_create',
                            args: {
                                summary: '时间: Day 1 11:00\n地点: Tower\n\nElena accepted the watch.',
                                links: [],
                                no_link_reason: 'standalone',
                            },
                        },
                        {
                            id: 'r0_edit',
                            name: 'luker_rpg_extract_character_sheet_edit',
                            args: { node_id: 'unknown_id', set_fields: { goal: 'Guard the tower' } },
                        },
                        { id: 'r0_done', name: 'luker_rpg_extract_done', args: {} },
                    ],
                };
            }
            return {
                toolCalls: [
                    {
                        id: 'r1_edit',
                        name: 'luker_rpg_extract_character_sheet_edit',
                        args: { node_id: existingChar.id, set_fields: { goal: 'Guard the tower' } },
                    },
                    { id: 'r1_done', name: 'luker_rpg_extract_done', args: {} },
                ],
            };
        });

        const extracted = await runExtractionForStore(context, store, { force: true });

        expect(extracted).toBe(true);
        expect(context.generateTask).toHaveBeenCalledTimes(2);
        expect(toastrInfos).toEqual([]);

        const round1Tools = capturedRounds[1].filter(m => m.role === 'tool');
        expect(round1Tools).toHaveLength(3);
        expect(round1Tools[0].content).toBe('Recorded create event.');
        expect(round1Tools[1].content).toContain('Error: Unknown node_id "unknown_id"');
        expect(round1Tools[2].content).toContain('Error: Cannot complete because earlier tool call(s) in this turn failed validation');

        expect(store.nodes[existingChar.id].fields.goal).toBe('Guard the tower');
        const events = Object.values(store.nodes).filter(n => n.type === 'event' && !n.archived);
        expect(events).toHaveLength(1);
    });

    test('missing requiredTypes gate rejects done, continues, then commits both nodes', async () => {
        extensionSettingsMock.memory_graph = makeSettings({
            extractMaxContinuations: 3,
            toolCallRetryMax: 0,
        });
        const store = createEmptyStore();
        const capturedRounds = [];
        let round = 0;

        const context = makeChatContext(async (opts) => {
            capturedRounds.push(opts.taskMessages.map(m => structuredClone(m)));
            const currentRound = round++;
            if (currentRound === 0) {
                return {
                    toolCalls: [
                        {
                            id: 'r0_char',
                            name: 'luker_rpg_extract_character_sheet_create',
                            args: { title: 'Elena', identity: 'Scout' },
                        },
                        { id: 'r0_done', name: 'luker_rpg_extract_done', args: {} },
                    ],
                };
            }
            return {
                toolCalls: [
                    {
                        id: 'r1_ev',
                        name: 'luker_rpg_extract_event_create',
                        args: {
                            summary: '时间: Day 1 12:00\n地点: Dock\n\nElena arrived.',
                            links: [],
                            no_link_reason: 'standalone',
                        },
                    },
                    { id: 'r1_done', name: 'luker_rpg_extract_done', args: {} },
                ],
            };
        });

        const extracted = await runExtractionForStore(context, store, { force: true });

        expect(extracted).toBe(true);
        expect(context.generateTask).toHaveBeenCalledTimes(2);
        expect(toastrInfos).toEqual([]);

        const round1Tools = capturedRounds[1].filter(m => m.role === 'tool');
        expect(round1Tools[0].content).toBe('Recorded create character_sheet.');
        expect(round1Tools[1].content).toContain('Error: Missing required type tool call(s): event');

        expect(Object.values(store.nodes).some(n => n.type === 'character_sheet' && n.title === 'Elena')).toBe(true);
        expect(Object.values(store.nodes).some(n => n.type === 'event')).toBe(true);
    });

    test('cross-round deletedNodeIds guard rejects editing a node deleted in an earlier round', async () => {
        extensionSettingsMock.memory_graph = makeSettings({
            extractMaxContinuations: 3,
            toolCallRetryMax: 0,
        });
        const store = createEmptyStore();
        const oldChar = createNode(store, {
            type: 'character_sheet',
            title: 'Phantom',
            fields: { title: 'Phantom' },
            seqTo: 0,
        });
        const capturedRounds = [];
        let round = 0;

        const context = makeChatContext(async (opts) => {
            capturedRounds.push(opts.taskMessages.map(m => structuredClone(m)));
            const currentRound = round++;
            if (currentRound === 0) {
                return {
                    toolCalls: [
                        {
                            id: 'r0_del',
                            name: 'luker_rpg_extract_character_sheet_delete',
                            args: { node_id: oldChar.id, reason: 'obsolete' },
                        },
                        {
                            id: 'r0_ev',
                            name: 'luker_rpg_extract_event_create',
                            args: {
                                summary: '时间: Day 1 13:00\n地点: Ruins\n\nRemoved obsolete entry.',
                                links: [],
                                no_link_reason: 'standalone',
                            },
                        },
                    ],
                };
            }
            if (currentRound === 1) {
                return {
                    toolCalls: [
                        {
                            id: 'r1_edit',
                            name: 'luker_rpg_extract_character_sheet_edit',
                            args: { node_id: oldChar.id, set_fields: { goal: 'Revive' } },
                        },
                        { id: 'r1_done', name: 'luker_rpg_extract_done', args: {} },
                    ],
                };
            }
            return {
                toolCalls: [
                    { id: 'r2_done', name: 'luker_rpg_extract_done', args: {} },
                ],
            };
        });

        const extracted = await runExtractionForStore(context, store, { force: true });

        expect(extracted).toBe(true);
        expect(context.generateTask).toHaveBeenCalledTimes(3);

        const round2Tools = capturedRounds[2].filter(m => m.role === 'tool').slice(-2);
        expect(round2Tools[0].content).toContain(oldChar.id);
        expect(round2Tools[0].content).toContain('already deleted in an earlier round');
        expect(round2Tools[1].content).toContain('Error: Cannot complete because earlier tool call(s) in this turn failed validation');

        expect(store.nodes[oldChar.id]).toBeUndefined();
    });

    test('zero tool calls on round 0 immediately aborts attempt and retries fresh', async () => {
        extensionSettingsMock.memory_graph = makeSettings({
            extractMaxContinuations: 3,
            toolCallRetryMax: 1,
        });
        const store = createEmptyStore();
        const capturedCalls = [];
        let callIndex = 0;

        const context = makeChatContext(async (opts) => {
            capturedCalls.push(opts.taskMessages.map(m => structuredClone(m)));
            const idx = callIndex++;
            if (idx === 0) {
                return { toolCalls: [], assistantText: 'I cannot comply.' };
            }
            return {
                toolCalls: [
                    {
                        name: 'luker_rpg_extract_event_create',
                        args: {
                            summary: '时间: Day 1 14:00\n地点: Camp\n\nRecovered on retry.',
                            links: [],
                            no_link_reason: 'standalone',
                        },
                    },
                    { name: 'luker_rpg_extract_done', args: {} },
                ],
            };
        });

        const extracted = await runExtractionForStore(context, store, { force: true });

        expect(extracted).toBe(true);
        expect(context.generateTask).toHaveBeenCalledTimes(2);
        expect(toastrInfos).toHaveLength(1);
        expect(capturedCalls[1]).toHaveLength(capturedCalls[0].length);
        const allText = capturedCalls[1].map(m => String(m.content || '')).join('\n');
        expect(allText).not.toContain('I cannot comply.');
        expect(capturedCalls[1][capturedCalls[1].length - 1].content).toContain('Model returned no tool calls.');
    });

    test('zero tool calls on continuation round immediately aborts attempt, discards staged ops, and retries fresh', async () => {
        extensionSettingsMock.memory_graph = makeSettings({
            extractMaxContinuations: 3,
            toolCallRetryMax: 1,
        });
        const store = createEmptyStore();
        const capturedCalls = [];
        let callIndex = 0;

        const context = makeChatContext(async (opts) => {
            capturedCalls.push(opts.taskMessages.map(m => structuredClone(m)));
            const idx = callIndex++;
            if (idx === 0) {
                return {
                    toolCalls: [
                        {
                            id: 'ghost_call',
                            name: 'luker_rpg_extract_character_sheet_create',
                            args: { title: 'Ghost', identity: 'Phantom' },
                        },
                    ],
                };
            }
            if (idx === 1) {
                return { toolCalls: [], assistantText: 'Sorry!' };
            }
            return {
                toolCalls: [
                    {
                        name: 'luker_rpg_extract_event_create',
                        args: {
                            summary: '时间: Day 1 15:00\n地点: Bridge\n\nClean retry pass.',
                            links: [],
                            no_link_reason: 'standalone',
                        },
                    },
                    { name: 'luker_rpg_extract_done', args: {} },
                ],
            };
        });

        const extracted = await runExtractionForStore(context, store, { force: true });

        expect(extracted).toBe(true);
        expect(context.generateTask).toHaveBeenCalledTimes(3);
        expect(toastrInfos).toHaveLength(1);

        expect(capturedCalls[2]).toHaveLength(capturedCalls[0].length);
        const retryPromptText = capturedCalls[2].map(m => String(m.content || '')).join('\n');
        expect(retryPromptText).not.toContain('Ghost');
        expect(retryPromptText).not.toContain('Sorry!');
        expect(capturedCalls[2][capturedCalls[2].length - 1].content).toContain('Model returned no tool calls.');

        const ghostNodes = Object.values(store.nodes).filter(n => n.title === 'Ghost');
        expect(ghostNodes).toHaveLength(0);
        const eventNodes = Object.values(store.nodes).filter(n => n.type === 'event');
        expect(eventNodes).toHaveLength(1);
    });

    test('continuation exhaustion avoids (N+1)^2 retry multiplication: 6 calls for maxCont=1, retries=2', async () => {
        extensionSettingsMock.memory_graph = makeSettings({
            extractMaxContinuations: 1,
            toolCallRetryMax: 2,
        });
        const store = createEmptyStore();
        const context = makeChatContext(async () => ({
            toolCalls: [
                {
                    name: 'luker_rpg_extract_event_create',
                    args: {
                        summary: '时间: Day 1 16:00\n地点: Hall\n\nPartial event without done.',
                        links: [],
                        no_link_reason: 'standalone',
                    },
                },
            ],
        }));

        let caughtError = null;
        try {
            await runExtractionForStore(context, store, { force: true });
        } catch (err) {
            caughtError = err;
        }

        expect(caughtError).toBeInstanceOf(Error);
        expect(caughtError.message).toContain('luker_rpg_extract_done was not called.');
        expect(caughtError.__extractionRetriesExhausted).toBe(true);
        expect(context.generateTask).toHaveBeenCalledTimes(6);
        expect(toastrInfos).toHaveLength(2);
        expect(Object.keys(store.nodes)).toHaveLength(0);
    });

    test('persistent request error avoids (N+1)^2 retry multiplication: 3 calls for retries=2', async () => {
        extensionSettingsMock.memory_graph = makeSettings({
            extractMaxContinuations: 3,
            toolCallRetryMax: 2,
        });
        const store = createEmptyStore();
        const context = makeChatContext(async () => {
            throw new Error('Upstream 502');
        });

        let caughtError = null;
        try {
            await runExtractionForStore(context, store, { force: true });
        } catch (err) {
            caughtError = err;
        }

        expect(caughtError).toBeInstanceOf(Error);
        expect(caughtError.message).toContain('Upstream 502');
        expect(caughtError.__extractionRetriesExhausted).toBe(true);
        expect(context.generateTask).toHaveBeenCalledTimes(3);
        expect(toastrInfos).toHaveLength(2);
        expect(toastrInfos[0]).toContain('request failed');
    });

    test('per-round failure precedence reports invalid reason when final round has invalid call and omitted done', async () => {
        extensionSettingsMock.memory_graph = makeSettings({
            extractMaxContinuations: 1,
            toolCallRetryMax: 0,
        });
        const store = createEmptyStore();
        let round = 0;

        const context = makeChatContext(async () => {
            const currentRound = round++;
            if (currentRound === 0) {
                return {
                    toolCalls: [
                        {
                            name: 'luker_rpg_extract_event_create',
                            args: {
                                summary: '时间: Day 1 17:00\n地点: Courtyard\n\nValid event first round.',
                                links: [],
                                no_link_reason: 'standalone',
                            },
                        },
                    ],
                };
            }
            return {
                toolCalls: [
                    {
                        name: 'luker_rpg_extract_character_sheet_edit',
                        args: { node_id: 'missing_node', set_fields: { goal: 'Unknown' } },
                    },
                ],
            };
        });

        let caughtError = null;
        try {
            await runExtractionForStore(context, store, { force: true });
        } catch (err) {
            caughtError = err;
        }

        expect(caughtError).toBeInstanceOf(Error);
        expect(caughtError.message).toContain('Unknown node_id "missing_node"');
        expect(caughtError.message).not.toContain('luker_rpg_extract_done was not called');
        expect(caughtError.__extractionRetriesExhausted).toBe(true);
        expect(context.generateTask).toHaveBeenCalledTimes(2);
        expect(Object.keys(store.nodes)).toHaveLength(0);
    });

    test('premature done fails incomplete unless terminal done follows, and [done, invalid] reports invalid', async () => {
        extensionSettingsMock.memory_graph = makeSettings({
            extractMaxContinuations: 0,
            toolCallRetryMax: 2,
        });
        const store = createEmptyStore();
        const capturedCalls = [];
        let attempt = 0;

        const context = makeChatContext(async (opts) => {
            capturedCalls.push(opts.taskMessages.map(m => structuredClone(m)));
            const cur = attempt++;
            if (cur === 0) {
                return {
                    toolCalls: [
                        { id: 'd1', name: 'luker_rpg_extract_done', args: {} },
                        {
                            id: 'e1',
                            name: 'luker_rpg_extract_character_sheet_edit',
                            args: { node_id: 'missing_x', set_fields: { goal: 'X' } },
                        },
                    ],
                };
            }
            if (cur === 1) {
                return {
                    toolCalls: [
                        { id: 'd2', name: 'luker_rpg_extract_done', args: {} },
                        {
                            id: 'ev_mid',
                            name: 'luker_rpg_extract_event_create',
                            args: {
                                summary: '时间: Day 1 17:20\n地点: Hall\n\nPremature done with valid op.',
                                links: [],
                                no_link_reason: 'standalone',
                            },
                        },
                    ],
                };
            }
            return {
                toolCalls: [
                    { id: 'd_early', name: 'luker_rpg_extract_done', args: {} },
                    {
                        id: 'ev_final',
                        name: 'luker_rpg_extract_event_create',
                        args: {
                            summary: '时间: Day 1 17:30\n地点: Hall\n\nFinal event.',
                            links: [],
                            no_link_reason: 'standalone',
                        },
                    },
                    { id: 'd_final', name: 'luker_rpg_extract_done', args: {} },
                ],
            };
        });

        const extracted = await runExtractionForStore(context, store, { force: true });

        expect(extracted).toBe(true);
        expect(context.generateTask).toHaveBeenCalledTimes(3);
        expect(toastrInfos).toHaveLength(2);
        expect(toastrInfos[0]).toContain('invalid');
        expect(toastrInfos[1]).toContain('incomplete');
        expect(capturedCalls[2][capturedCalls[2].length - 1].content).toContain('luker_rpg_extract_done must be the last call.');
    });

    test('extractMaxContinuations = 0 strict single-round mode triggers attempt retry without continuation on missing done', async () => {
        extensionSettingsMock.memory_graph = makeSettings({
            extractMaxContinuations: 0,
            toolCallRetryMax: 1,
        });
        const store = createEmptyStore();
        const capturedCalls = [];
        let callIndex = 0;

        const context = makeChatContext(async (opts) => {
            capturedCalls.push(opts.taskMessages.map(m => structuredClone(m)));
            const idx = callIndex++;
            if (idx === 0) {
                return {
                    toolCalls: [
                        {
                            name: 'luker_rpg_extract_event_create',
                            args: {
                                summary: '时间: Day 1 18:00\n地点: Gate\n\nNo done on first call.',
                                links: [],
                                no_link_reason: 'standalone',
                            },
                        },
                    ],
                };
            }
            return {
                toolCalls: [
                    {
                        name: 'luker_rpg_extract_event_create',
                        args: {
                            summary: '时间: Day 1 18:00\n地点: Gate\n\nComplete single round on retry.',
                            links: [],
                            no_link_reason: 'standalone',
                        },
                    },
                    { name: 'luker_rpg_extract_done', args: {} },
                ],
            };
        });

        const extracted = await runExtractionForStore(context, store, { force: true });

        expect(extracted).toBe(true);
        expect(context.generateTask).toHaveBeenCalledTimes(2);
        expect(toastrInfos).toHaveLength(1);
        expect(capturedCalls[1]).toHaveLength(capturedCalls[0].length);
        expect(capturedCalls[1].some(m => m.role === 'tool')).toBe(false);
        expect(capturedCalls[1][capturedCalls[1].length - 1].content).toContain('luker_rpg_extract_done was not called.');
    });

    test('outer frameErrorRetries still retries post-extraction assertExtractionOpsApplied rejections', async () => {
        extensionSettingsMock.memory_graph = makeSettings({
            extractMaxContinuations: 3,
            toolCallRetryMax: 1,
        });
        const store = createEmptyStore();
        // Two unarchived character_sheet nodes with identical title: latestOnly
        // create merges into the newer one and archives the older one, so a
        // subsequent edit on the archived node inside the same batch triggers
        // NODE_ARCHIVED in applyExtractionOpsImpl -> assertExtractionOpsApplied.
        const olderChar = createNode(store, {
            type: 'character_sheet',
            title: 'Elena',
            fields: { title: 'Elena', identity: 'Old scout' },
            seqTo: 0,
        });
        const newerChar = createNode(store, {
            type: 'character_sheet',
            title: 'Elena',
            fields: { title: 'Elena', identity: 'Current scout' },
            seqTo: 1,
        });
        let attempt = 0;

        const context = makeChatContext(async () => {
            const cur = attempt++;
            if (cur === 0) {
                return {
                    toolCalls: [
                        {
                            name: 'luker_rpg_extract_character_sheet_create',
                            args: { title: 'Elena', identity: 'Updated scout' },
                        },
                        {
                            name: 'luker_rpg_extract_character_sheet_edit',
                            args: { node_id: olderChar.id, set_fields: { goal: 'Should fail on archived' } },
                        },
                        {
                            name: 'luker_rpg_extract_event_create',
                            args: {
                                summary: '时间: Day 1 19:00\n地点: Outpost\n\nBatch 0 triggers post-apply rejection.',
                                links: [],
                                no_link_reason: 'standalone',
                            },
                        },
                        { name: 'luker_rpg_extract_done', args: {} },
                    ],
                };
            }
            return {
                toolCalls: [
                    {
                        name: 'luker_rpg_extract_event_create',
                        args: {
                            summary: '时间: Day 1 19:00\n地点: Outpost\n\nOuter retry succeeded cleanly.',
                            links: [],
                            no_link_reason: 'standalone',
                        },
                    },
                    { name: 'luker_rpg_extract_done', args: {} },
                ],
            };
        }, 2);

        const extracted = await runExtractionForStore(context, store, { force: true });

        expect(extracted).toBe(true);
        expect(context.generateTask).toHaveBeenCalledTimes(2);
        // Rollback restored olderChar before outer retry, and newerChar was not mutated by failed batch
        expect(store.nodes[olderChar.id].archived).toBe(false);
        expect(store.nodes[newerChar.id].fields.identity).toBe('Current scout');
        const events = Object.values(store.nodes).filter(n => n.type === 'event' && !n.archived);
        expect(events).toHaveLength(1);
        expect(events[0].fields.summary).toContain('Outer retry succeeded cleanly.');
    });

    test('per-call schema validation keeps valid sibling calls and feeds schema error back via role:tool in continuation', async () => {
        extensionSettingsMock.memory_graph = makeSettings({
            extractMaxContinuations: 3,
            toolCallRetryMax: 0,
        });
        const store = createEmptyStore();
        const capturedRounds = [];
        let round = 0;

        const context = makeChatContext(async (opts) => {
            capturedRounds.push(opts.taskMessages.map(m => structuredClone(m)));
            const currentRound = round++;
            if (currentRound === 0) {
                return {
                    assistantText: '',
                    toolCalls: [
                        {
                            id: 'char_ok',
                            name: 'luker_rpg_extract_character_sheet_create',
                            args: { ref: 'c1', title: 'Elena', identity: 'Scout' },
                        },
                        {
                            id: 'ev_bad',
                            name: 'luker_rpg_extract_event_create',
                            args: { summary: null, links: [], no_link_reason: 'none' },
                        },
                        {
                            id: 'done_early',
                            name: 'luker_rpg_extract_done',
                            args: {},
                        },
                    ],
                };
            }
            return {
                assistantText: '',
                toolCalls: [
                    {
                        id: 'ev_fixed',
                        name: 'luker_rpg_extract_event_create',
                        args: {
                            summary: '时间: Day 1 10:00\n地点: Gate\n\nElena arrived.',
                            links: [{ target_ref: 'c1', relation: 'involves' }],
                        },
                    },
                    {
                        id: 'done_ok',
                        name: 'luker_rpg_extract_done',
                        args: {},
                    },
                ],
            };
        });

        const extracted = await runExtractionForStore(context, store, { force: true });

        expect(extracted).toBe(true);
        // Completed inside continuation (toolCallRetryMax is 0, so outer semantic retry could NOT have rescued it).
        expect(context.generateTask).toHaveBeenCalledTimes(2);
        const r2ToolMsgs = capturedRounds[1].filter(m => m.role === 'tool');
        const charMsg = r2ToolMsgs.find(m => m.tool_call_id === 'char_ok');
        const badEvMsg = r2ToolMsgs.find(m => m.tool_call_id === 'ev_bad');
        expect(charMsg?.content).toContain('Recorded create character_sheet');
        expect(badEvMsg?.content).toContain('expected type \'string\', got \'null\'');
        // Valid sibling from round 1 persisted alongside fixed event from round 2.
        const chars = Object.values(store.nodes).filter(n => n.type === 'character_sheet' && !n.archived);
        const events = Object.values(store.nodes).filter(n => n.type === 'event' && !n.archived);
        expect(chars).toHaveLength(1);
        expect(chars[0].title).toBe('Elena');
        expect(events).toHaveLength(1);
    });
});
