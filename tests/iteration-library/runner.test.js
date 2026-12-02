/**
 * iteration-library/runner is a thin re-export of lib/iter-tool-calling
 * and lib/abort-utils. The test asserts identity (same function references)
 * so a future rename or accidental drop of an export is caught.
 *
 * Behavioral coverage for `requestToolCallsWithRetry` lives here too,
 * covering the contract that downstream runtimes (spec / agenda / loop)
 * depend on — notably that `reasoning` (API reasoning_content, e.g.
 * Claude thinking or OpenAI o1) is surfaced alongside `assistantText`
 * so per-turn entries can capture both fields independently.
 */

import { describe, test, expect, jest } from '@jest/globals';
import * as runner from '../../public/scripts/iteration-library/runner.js';
import * as iterToolCalling from '../../public/scripts/lib/iter-tool-calling.js';
import * as abortUtils from '../../public/scripts/lib/abort-utils.js';

describe('iteration-library/runner — public surface', () => {
    test('LLM primitives identity-match lib/iter-tool-calling exports', () => {
        expect(typeof runner.requestToolTurn).toBe('function');
        expect(typeof runner.executeToolTurn).toBe('function');
        expect(typeof runner.buildAssistantTurnMessage).toBe('function');
        expect(typeof runner.validateToolCall).toBe('function');
        expect(runner.requestToolTurn).toBe(iterToolCalling.requestToolTurn);
        expect(runner.executeToolTurn).toBe(iterToolCalling.executeToolTurn);
        expect(runner.buildAssistantTurnMessage).toBe(iterToolCalling.buildAssistantTurnMessage);
        expect(runner.validateToolCall).toBe(iterToolCalling.validateToolCall);
        expect(runner.requestToolCallsWithRetry).toBe(iterToolCalling.requestToolCallsWithRetry);
        expect(runner.buildExecutionToolCalls).toBe(iterToolCalling.buildExecutionToolCalls);
        expect(runner.buildPendingToolResults).toBe(iterToolCalling.buildPendingToolResults);
        expect(runner.makeAiIterationMessageId).toBe(iterToolCalling.makeAiIterationMessageId);
        expect(runner.collectIterToolCallIds).toBe(iterToolCalling.collectIterToolCallIds);
    });

    test('abortUtils namespace re-exports lib/abort-utils', () => {
        // identity-check whatever the abort-utils module actually exports
        for (const key of Object.keys(abortUtils)) {
            expect(runner.abortUtils[key]).toBe(abortUtils[key]);
        }
        expect(Object.keys(runner.abortUtils).length).toBeGreaterThan(0);
    });
});

describe('requestToolCallsWithRetry — reasoning propagation', () => {
    // The simplest tool definition that satisfies the "tools are required"
    // guard. Tests below use `allowNoToolCalls: true` and stub generateTask
    // to return no tool calls so the wrapper takes the assistant-text
    // branch without engaging the JSON-schema validator.
    const dummyTools = [{
        type: 'function',
        function: {
            name: 'noop',
            description: 'Stub tool; never actually called.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    }];

    function makeContext(generateTaskResult) {
        return {
            generateTask: jest.fn().mockResolvedValue(generateTaskResult),
        };
    }

    test('propagates reasoning string from generateTask result', async () => {
        const context = makeContext({
            assistantText: 'hi',
            toolCalls: [],
            reasoning: 'I was thinking...',
        });
        const returned = await runner.requestToolCallsWithRetry(context, { rpmLimit: 0 }, {
            tools: dummyTools,
            allowNoToolCalls: true,
            includeAssistantText: true,
        });
        expect(returned).toEqual({
            toolCalls: [],
            assistantText: 'hi',
            rawAssistantText: 'hi',
            reasoning: 'I was thinking...',
            // Absent reasoningBlocks / reasoningDetails on the generateTask
            // result default to null (per iter-tool-calling contract). Pin
            // the default so we notice if it drifts to `[]` or `undefined`.
            reasoningBlocks: null,
            reasoningDetails: null,
        });
    });

    test('defaults reasoning to empty string when missing on result', async () => {
        const context = makeContext({
            assistantText: 'hi',
            toolCalls: [],
            // no reasoning field
        });
        const returned = await runner.requestToolCallsWithRetry(context, { rpmLimit: 0 }, {
            tools: dummyTools,
            allowNoToolCalls: true,
            includeAssistantText: true,
        });
        expect(returned).toEqual({
            toolCalls: [],
            assistantText: 'hi',
            rawAssistantText: 'hi',
            reasoning: '',
            reasoningBlocks: null,
            reasoningDetails: null,
        });
        // Explicit string-ness check — downstream consumers shouldn't
        // need to defend against undefined / null.
        expect(typeof returned.reasoning).toBe('string');
    });

    test('propagates non-empty reasoningBlocks / reasoningDetails arrays', async () => {
        // Claude multi-block reasoning + OpenRouter reasoning_details are
        // piped through generateTask → iter-tool-calling verbatim so
        // downstream consumers can replay them on later turns. Empty
        // arrays or non-array values collapse to null so consumers only
        // ever see "real array with data" or "null".
        const blocks = [{ type: 'thinking', text: 'step 1', signature: 'sig' }];
        const details = [{ type: 'reasoning.summary', summary: [{ type: 'text', text: 'sum' }] }];
        const context = makeContext({
            assistantText: 'hi',
            toolCalls: [],
            reasoningBlocks: blocks,
            reasoningDetails: details,
        });
        const returned = await runner.requestToolCallsWithRetry(context, { rpmLimit: 0 }, {
            tools: dummyTools,
            allowNoToolCalls: true,
            includeAssistantText: true,
        });
        expect(returned.reasoningBlocks).toEqual(blocks);
        expect(returned.reasoningDetails).toEqual(details);
    });

    test('collapses empty reasoningBlocks / reasoningDetails arrays to null', async () => {
        const context = makeContext({
            assistantText: 'hi',
            toolCalls: [],
            reasoningBlocks: [],
            reasoningDetails: [],
        });
        const returned = await runner.requestToolCallsWithRetry(context, { rpmLimit: 0 }, {
            tools: dummyTools,
            allowNoToolCalls: true,
            includeAssistantText: true,
        });
        expect(returned.reasoningBlocks).toBeNull();
        expect(returned.reasoningDetails).toBeNull();
    });
});
