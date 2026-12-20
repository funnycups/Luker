// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A5: orchestrator-tools translates a node's internal assistant-seq
// `floor_range` to chat[] indices for LLM-facing output across registered
// memory_* read tools (`memory_list_candidates`, `memory_keyword_search`,
// `memory_expand_seeds`, `memory_node_brief`) so agents can pass it
// directly to `chat_read_range`.

import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import {
    createExtensionRegistry,
    installBrowserModuleContext,
    loadOrchestratorToolRegistryApi,
} from '../util/browser-module-context.js';
import {
    registerMemoryGraphOrchestrationTools,
    unregisterMemoryGraphOrchestrationTools,
} from '../../public/scripts/extensions/memory-graph/orchestrator-tools.js';
import { executeLoopTool } from '../../public/scripts/extensions/orchestrator/loop-tools.js';
import {
    listExtensionTools,
    unregisterOrchestrationTool,
} from '../../public/scripts/extensions/orchestrator/register-custom-tool.js';

function makeContext(messages, session) {
    return {
        chat: messages,
        getExtensionApi: (name) => (name === 'memory-graph'
            ? { openSession: async () => session }
            : null),
    };
}

let browserEnv;

beforeAll(async () => {
    const orchestrator = await loadOrchestratorToolRegistryApi();
    const registry = createExtensionRegistry({ orchestrator });
    browserEnv = installBrowserModuleContext({ getExtensionApi: registry.getExtensionApi });
});

afterAll(async () => {
    await unregisterMemoryGraphOrchestrationTools();
    browserEnv?.restore();
});

beforeEach(async () => {
    for (const tool of listExtensionTools()) {
        unregisterOrchestrationTool(tool.name);
    }
    await registerMemoryGraphOrchestrationTools();
});

describe('memory_* orchestration tools floor_range translation', () => {
    test('translates {start:1, end:2} to chat[] indices for u-a-u-a-u-a chat', async () => {
        const ctx = makeContext([
            { is_user: true, mes: 'u0' },
            { is_user: false, mes: 'a0' },
            { is_user: true, mes: 'u1' },
            { is_user: false, mes: 'a1' },
            { is_user: true, mes: 'u2' },
            { is_user: false, mes: 'a2' },
        ], {
            listVisibleCandidates: () => [{
                id: 'n1', type: 'event', level: 'semantic', title: 'T',
                seq_to: 2, semantic_depth: 0, floor_range: { start: 1, end: 2 },
            }],
        });
        const out = await executeLoopTool('memory_list_candidates', {}, ctx);
        expect(out.candidates[0].floor_range).toEqual({ start: 0, end: 3 });
        expect(out.candidates[0].seq_to).toBeUndefined();
    });

    test('returns floor_range:null when end ordinal exceeds available assistants', async () => {
        const ctx = makeContext([
            { is_user: true, mes: 'u' },
            { is_user: false, mes: 'a' },
        ], {
            listVisibleCandidates: () => [{
                id: 'n3', type: 'event', level: 'semantic', title: 'T',
                seq_to: 99, semantic_depth: 0, floor_range: { start: 1, end: 5 },
            }],
        });
        const out = await executeLoopTool('memory_list_candidates', {}, ctx);
        expect(out.candidates[0].floor_range).toBeNull();
        expect(out.candidates[0].seq_to).toBeUndefined();
    });

    test('falls back to assistant index when no preceding user (opening greeting)', async () => {
        const ctx = makeContext([
            { is_user: false, mes: 'greeting' },
            { is_user: true, mes: 'u' },
            { is_user: false, mes: 'a' },
        ], {
            listVisibleCandidates: () => [{
                id: 'n1', type: 'event', level: 'semantic', title: 'Greeting',
                seq_to: 1, semantic_depth: 0, floor_range: { start: 1, end: 1 },
            }],
        });
        const out = await executeLoopTool('memory_list_candidates', {}, ctx);
        expect(out.candidates[0].floor_range).toEqual({ start: 0, end: 0 });
    });

    test('skips empty and whitespace-only mes messages when counting assistant ordinals', async () => {
        const ctx = makeContext([
            { is_user: true, mes: 'u0' },
            { is_user: false, mes: 'a0' },
            { is_user: false, mes: '' },
            { is_user: false, mes: '   \n\t' },
            { is_user: true, mes: 'u1' },
            { is_user: false, mes: 'a1' },
        ], {
            listVisibleCandidates: () => [{
                id: 'n2', type: 'event', level: 'semantic', title: 'T2',
                seq_to: 2, semantic_depth: 0, floor_range: { start: 2, end: 2 },
            }],
        });
        const out = await executeLoopTool('memory_list_candidates', {}, ctx);
        expect(out.candidates[0].floor_range).toEqual({ start: 4, end: 5 });
    });

    test('counts is_system assistant messages (hidden via /hide) per extraction predicate', async () => {
        const ctx = makeContext([
            { is_user: true, mes: 'u0' },
            { is_user: false, is_system: true, mes: 'hidden' },
            { is_user: true, mes: 'u1' },
            { is_user: false, mes: 'a1' },
        ], {
            listVisibleCandidates: () => [{
                id: 'n1', type: 'event', level: 'semantic', title: 'T',
                seq_to: 2, semantic_depth: 0, floor_range: { start: 1, end: 2 },
            }],
        });
        const out = await executeLoopTool('memory_list_candidates', {}, ctx);
        expect(out.candidates[0].floor_range).toEqual({ start: 0, end: 3 });
    });

    test('falls back to seq_to when floor_range is absent or partial/malformed', async () => {
        const chat = [
            { is_user: true, mes: 'u0' },
            { is_user: false, mes: 'a0' },
        ];
        const ctx = makeContext(chat, {
            listVisibleCandidates: () => [
                {
                    id: 'n-none', type: 'character_sheet', level: 'semantic',
                    title: 'Alice', seq_to: 5, semantic_depth: 0,
                },
                {
                    id: 'n-partial', type: 'event', level: 'semantic',
                    title: 'Partial', seq_to: 2, semantic_depth: 0, floor_range: { start: 1 },
                },
                {
                    id: 'n-bad-type', type: 'event', level: 'semantic',
                    title: 'Bad', seq_to: 3, semantic_depth: 0, floor_range: { start: 'x', end: 1 },
                },
            ],
        });
        const out = await executeLoopTool('memory_list_candidates', {}, ctx);
        expect(out.candidates[0].seq_to).toBe(5);
        expect(out.candidates[0].floor_range).toBeUndefined();
        expect(out.candidates[1].seq_to).toBe(2);
        expect(out.candidates[1].floor_range).toBeUndefined();
        expect(out.candidates[2].seq_to).toBe(3);
        expect(out.candidates[2].floor_range).toBeUndefined();
    });

    test('returns floor_range:null when context has no chat array', async () => {
        const ctx = makeContext(undefined, {
            listVisibleCandidates: () => [{
                id: 'n1', type: 'event', level: 'semantic', title: 'T',
                seq_to: 2, semantic_depth: 0, floor_range: { start: 1, end: 1 },
            }],
        });
        const out = await executeLoopTool('memory_list_candidates', {}, ctx);
        expect(out.candidates[0].floor_range).toBeNull();
        expect(out.candidates[0].seq_to).toBeUndefined();
    });

    test('memory_keyword_search, memory_expand_seeds, and memory_node_brief translate floor_range and filter null entries', async () => {
        const chat = [
            { is_user: true, mes: 'u0' },
            { is_user: false, mes: 'a0' },
            { is_user: true, mes: 'u1' },
            { is_user: false, mes: 'a1' },
        ];
        const ctx = makeContext(chat, {
            keywordSearch: () => [
                null,
                {
                    id: 'n1', type: 'event', title: 'T', seq_to: 2,
                    score: 0.7, score_mode: 'keyword', floor_range: { start: 1, end: 2 },
                },
                {
                    id: 'n2', type: 'character_sheet', title: 'Alice', seq_to: 5,
                    score: 0.4, score_mode: 'vector',
                },
            ],
            expandFromSeeds: () => [
                null,
                {
                    id: 'e1', type: 'event', level: 'semantic', title: 'Expanded',
                    seq_to: 2, floor_range: { start: 1, end: 2 },
                },
                {
                    id: 'e2', type: 'character_sheet', level: 'semantic', title: 'Sheet',
                    seq_to: 5,
                },
            ],
            getNodeBrief: () => Object.freeze({
                id: 'b1', type: 'event', level: 'semantic', title: 'Brief',
                to_seq: 2, floor_range: { start: 1, end: 2 },
            }),
        });

        const kw = await executeLoopTool('memory_keyword_search', { query: 'T' }, ctx);
        expect(kw.results).toHaveLength(2);
        expect(kw.results[0]).toMatchObject({
            id: 'n1', score: 0.7, score_mode: 'keyword', floor_range: { start: 0, end: 3 },
        });
        expect(kw.results[0].seq_to).toBeUndefined();
        expect(kw.results[1]).toMatchObject({ id: 'n2', seq_to: 5 });
        expect(kw.results[1].floor_range).toBeUndefined();

        const exp = await executeLoopTool('memory_expand_seeds', { seed_ids: ['e1'] }, ctx);
        expect(exp.nodes).toHaveLength(2);
        expect(exp.nodes[0].floor_range).toEqual({ start: 0, end: 3 });
        expect(exp.nodes[0].seq_to).toBeUndefined();
        expect(exp.nodes[1].seq_to).toBe(5);
        expect(exp.nodes[1].floor_range).toBeUndefined();

        const briefOut = await executeLoopTool('memory_node_brief', { node_id: 'b1' }, ctx);
        expect(briefOut.brief.floor_range).toEqual({ start: 0, end: 3 });
        expect(briefOut.brief.to_seq).toBeUndefined();
    });
});
