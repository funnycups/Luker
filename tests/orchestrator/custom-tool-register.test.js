// tests/orchestrator/custom-tool-register.test.js
import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import {
    registerOrchestrationTool,
    unregisterOrchestrationTool,
    listExtensionTools,
} from '../../public/scripts/extensions/orchestrator/register-custom-tool.js';
import { executeLoopTool, beginSimulation, endSimulation, getEnabledToolSchemas } from '../../public/scripts/extensions/orchestrator/loop-tools.js';

function clearExtensionTools() {
    for (const tool of listExtensionTools()) {
        unregisterOrchestrationTool(tool.name);
    }
}

describe('registerOrchestrationTool basic registry', () => {
    beforeEach(() => {
        clearExtensionTools();
    });

    test('registers a read tool with full spec', async () => {
        const exec = async () => ({ ok: true });
        registerOrchestrationTool({
            name: 'demo_read',
            description: 'demo',
            parameters: { type: 'object', properties: {} },
            exec,
            mode: 'read',
        });
        const entry = listExtensionTools().find(t => t.name === 'demo_read');
        expect(entry).toMatchObject({
            name: 'demo_read',
            mode: 'read',
            hasSimulate: false,
            source: 'extension',
            description: 'demo',
        });
        const schema = getEnabledToolSchemas({ tools: { custom: {} } }, null)
            .find(s => s.function?.name === 'demo_read');
        expect(schema?.function?.name).toBe('demo_read');
        expect(schema?.function?.description).toBe('demo');
        expect(await executeLoopTool('demo_read', {}, {})).toEqual({ ok: true });
    });

    test('registers a write tool with simulate', () => {
        const simulate = async () => ({ ok: true, simulated: true });
        registerOrchestrationTool({
            name: 'demo_write',
            description: 'd',
            parameters: { type: 'object' },
            exec: async () => ({}),
            mode: 'write',
            simulate,
        });
        const entry = listExtensionTools().find(t => t.name === 'demo_write');
        expect(entry).toMatchObject({
            name: 'demo_write',
            mode: 'write',
            hasSimulate: true,
        });
    });

    test('unregister removes the entry', () => {
        registerOrchestrationTool({
            name: 'demo_x', description: 'd', parameters: {}, exec: async () => ({}), mode: 'read',
        });
        unregisterOrchestrationTool('demo_x');
        expect(listExtensionTools().find(t => t.name === 'demo_x')).toBeUndefined();
    });

    test('listExtensionTools returns shallow copies', () => {
        registerOrchestrationTool({
            name: 'demo_a', description: 'a', parameters: {}, exec: async () => ({}), mode: 'read',
        });
        const list = listExtensionTools();
        expect(list).toHaveLength(1);
        expect(list[0].name).toBe('demo_a');
        expect(list[0].mode).toBe('read');
    });

    test('rejects names that collide with Layer-1 builtins', () => {
        expect(() => registerOrchestrationTool({
            name: 'chat_read_range',
            description: 'rogue', parameters: {},
            exec: async () => ({}), mode: 'read',
        })).toThrow(/builtin|reserved|conflict/i);
    });
});

describe('executeLoopTool Layer-2 dispatch', () => {
    beforeEach(() => { clearExtensionTools(); });
    afterEach(() => { endSimulation(); });

    test('dispatches an extension read tool', async () => {
        registerOrchestrationTool({
            name: 'demo_read', description: 'd', parameters: {},
            exec: async (args, _ctx) => ({ echo: args.value }),
            mode: 'read',
        });
        const result = await executeLoopTool('demo_read', { value: 42 }, {});
        expect(result).toEqual({ echo: 42 });
    });

    test('extension write tool in sim returns simulate output when present', async () => {
        registerOrchestrationTool({
            name: 'demo_write', description: 'd', parameters: {},
            exec: async () => { throw new Error('should not run'); },
            mode: 'write',
            simulate: async (args) => ({ ok: true, simulated: true, args }),
        });
        beginSimulation('run-x');
        const result = await executeLoopTool('demo_write', { v: 1 }, {});
        expect(result).toEqual({ ok: true, simulated: true, args: { v: 1 } });
    });

    test('extension write tool in sim returns unvalidated noop when no simulate', async () => {
        registerOrchestrationTool({
            name: 'demo_write_no_sim', description: 'd', parameters: {},
            exec: async () => { throw new Error('should not run'); },
            mode: 'write',
        });
        beginSimulation('run-y');
        const result = await executeLoopTool('demo_write_no_sim', {}, {});
        expect(result).toEqual({ ok: true, simulated: true, unvalidated: true });
    });
});

describe('getEnabledToolSchemas Layer-2 merge', () => {
    beforeEach(() => { clearExtensionTools(); });

    test('includes extension tools when flag is missing (default-on)', () => {
        registerOrchestrationTool({
            name: 'ext_a', description: 'a', parameters: {},
            exec: async () => ({}), mode: 'read',
        });
        const schemas = getEnabledToolSchemas({ tools: { custom: {} } }, null);
        expect(schemas.map(s => s.function?.name)).toContain('ext_a');
    });

    test('respects explicit disable in profile.tools.custom', () => {
        registerOrchestrationTool({
            name: 'ext_b', description: 'b', parameters: {},
            exec: async () => ({}), mode: 'read',
        });
        const schemas = getEnabledToolSchemas({ tools: { custom: { ext_b: false } } }, null);
        expect(schemas.map(s => s.function?.name)).not.toContain('ext_b');
    });

    test('Layer-1 builtin schemas still surface', () => {
        const schemas = getEnabledToolSchemas({ tools: { chat: { read_range: true, search: true } } }, null);
        const names = schemas.map(s => s.function?.name);
        expect(names).toContain('chat_read_range');
        expect(names).toContain('chat_search');
        expect(names).toContain('finalize');
    });
});
