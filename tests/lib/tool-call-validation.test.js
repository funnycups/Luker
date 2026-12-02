// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import {
    buildToolSchemaMap,
    validateParsedToolCalls,
    validateToolCall,
} from '../../public/scripts/lib/tool-call-validation.js';

const READ_REQUEST_TOOL = {
    type: 'function',
    function: {
        name: 'wb_read_request',
        description: 'Read one request in detail.',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string' },
                part: { type: 'string', enum: ['messages', 'reply', 'both'] },
                include_tools: { type: 'boolean' },
            },
            required: ['id'],
            additionalProperties: false,
        },
    },
};

const WIDE_TOOL = {
    type: 'function',
    function: {
        name: 'wide_tool',
        description: 'Has 8 typed properties.',
        parameters: {
            type: 'object',
            properties: {
                f1: { type: 'string' },
                f2: { type: 'string' },
                f3: { type: 'string' },
                f4: { type: 'string' },
                f5: { type: 'string' },
                f6: { type: 'string' },
                f7: { type: 'string' },
                f8: { type: 'string' },
            },
            required: ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8'],
            additionalProperties: false,
        },
    },
};

describe('tool-call-validation', () => {
    test('returns null for a valid tool call', () => {
        expect(validateToolCall({ name: 'wb_read_request', args: { id: 'req-1', include_tools: false } }, [READ_REQUEST_TOOL]))
            .toBeNull();
    });

    test('rejects missing or blank tool name', () => {
        expect(validateToolCall({ name: '   ', args: {} }, [READ_REQUEST_TOOL]))
            .toBe('Tool call: missing tool name.');
    });

    test('rejects tool name outside allowedNames array or Set', () => {
        expect(validateToolCall({ name: 'wb_read_request', args: { id: 'req-1' } }, [READ_REQUEST_TOOL], { allowedNames: ['other'] }))
            .toBe('Tool \'wb_read_request\' is not allowed.');
        expect(validateToolCall({ name: 'wb_read_request', args: { id: 'req-1' } }, [READ_REQUEST_TOOL], { allowedNames: new Set(['other']) }))
            .toBe('Tool \'wb_read_request\' is not allowed.');
    });

    test('rejects unknown tool name not present in tools schema map', () => {
        expect(validateToolCall({ name: 'wb_unknown', args: {} }, [READ_REQUEST_TOOL]))
            .toBe('Unknown tool \'wb_unknown\'.');
    });

    test('rejects non-object arguments including null, arrays, strings, and numbers', () => {
        for (const badArgs of [null, [], 'raw', 123, true]) {
            expect(validateToolCall({ name: 'wb_read_request', args: badArgs }, [READ_REQUEST_TOOL]))
                .toBe('Tool \'wb_read_request\': arguments must be a JSON object.');
        }
    });

    test('rejects optional boolean set to null with exact path and type detail', () => {
        expect(validateToolCall({ name: 'wb_read_request', args: { id: 'req-1', include_tools: null } }, [READ_REQUEST_TOOL]))
            .toBe('Tool \'wb_read_request\': schema validation failed: wb_read_request.include_tools: expected type \'boolean\', got \'null\'');
    });

    test('reports all schema errors without arbitrary truncation when more than 6 properties fail', () => {
        const err = validateToolCall({ name: 'wide_tool', args: {} }, [WIDE_TOOL]);
        for (let i = 1; i <= 8; i += 1) {
            expect(err).toContain(`missing required property 'f${i}'`);
        }
    });

    test('accepts prebuilt Map from buildToolSchemaMap identically to tools array', () => {
        const map = buildToolSchemaMap([READ_REQUEST_TOOL]);
        expect(map.has('wb_read_request')).toBe(true);
        expect(validateToolCall({ name: 'wb_read_request', args: { id: 'req-1' } }, map)).toBeNull();
        expect(validateToolCall({ name: 'wb_read_request', args: { id: 'req-1', include_tools: null } }, map))
            .toBe('Tool \'wb_read_request\': schema validation failed: wb_read_request.include_tools: expected type \'boolean\', got \'null\'');
    });

    test('validateParsedToolCalls preserves Tool call #<n> format and stops at first failure', () => {
        const err = validateParsedToolCalls([
            { name: 'wb_read_request', args: { id: 'r1' } },
            { name: 'wb_read_request', args: { id: 'r2' } },
            { name: 'wb_read_request', args: { id: 'r3', include_tools: null } },
        ], [READ_REQUEST_TOOL]);
        expect(err).toBe('Tool call #3 \'wb_read_request\': schema validation failed: wb_read_request.include_tools: expected type \'boolean\', got \'null\'');
    });

    test('validates sibling properties alongside anyOf constraints (e.g. agenda planner schema)', () => {
        const plannerTool = {
            type: 'function',
            function: {
                name: 'luker_orch_planner_step',
                parameters: {
                    type: 'object',
                    anyOf: [{ required: ['dispatches'] }, { required: ['finalize'] }],
                    properties: {
                        dispatches: { type: 'array', minItems: 1 },
                        finalize: { type: 'object' },
                    },
                },
            },
        };
        expect(validateToolCall({ name: 'luker_orch_planner_step', args: { dispatches: null } }, [plannerTool]))
            .toContain('expected type \'array\', got \'null\'');
        expect(validateToolCall({ name: 'luker_orch_planner_step', args: { dispatches: [{ a: 1 }] } }, [plannerTool]))
            .toBeNull();
    });
});
