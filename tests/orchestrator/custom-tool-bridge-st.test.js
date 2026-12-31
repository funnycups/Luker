// tests/orchestrator/custom-tool-bridge-st.test.js
//
// `register-custom-tool.js` reads `Luker.getContext().ToolManager` at bridge
// and dispatch time. Provide an explicit `ToolManager` boundary double via
// `installBrowserModuleContext` so the real custom-tool registry and loop-tools
// execution layer run without module-level host mocks.
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import yaml from 'yaml';
import { installBrowserModuleContext } from '../util/browser-module-context.js';

const mockTools = [
    { name: 'GenerateImage', description: 'SD', parameters: { type: 'object', properties: { prompt: { type: 'string' } } } },
    { name: 'WebSearch', description: 'search', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
];
const mockInvoke = jest.fn(async (name, params) => JSON.stringify({ called: name, params }));

const mockToolManager = {
    get tools() { return mockTools; },
    invokeFunctionTool: mockInvoke,
};

let browserEnv;
let bridgeSillyTavernTool;
let unbridgeSillyTavernTool;
let listAvailableSillyTavernTools;
let rehydrateBridgedSillyTavernTools;
let listExtensionTools;
let unregisterOrchestrationTool;
let executeLoopTool;
let getEnabledToolSchemas;

function clearExtensionTools() {
    if (typeof listExtensionTools !== 'function') return;
    for (const tool of listExtensionTools()) {
        unregisterOrchestrationTool(tool.name);
    }
}

beforeAll(async () => {
    browserEnv = installBrowserModuleContext({
        ToolManager: mockToolManager,
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        },
        extensionSettings: { orchestrator: {} },
        lib: { yaml },
    });
    ({
        bridgeSillyTavernTool,
        unbridgeSillyTavernTool,
        listAvailableSillyTavernTools,
        rehydrateBridgedSillyTavernTools,
        listExtensionTools,
        unregisterOrchestrationTool,
    } = await import('../../public/scripts/extensions/orchestrator/register-custom-tool.js'));
    ({ executeLoopTool, getEnabledToolSchemas } = await import('../../public/scripts/extensions/orchestrator/loop-tools.js'));
});

afterAll(() => {
    clearExtensionTools();
    browserEnv?.restore();
});

describe('ST bridge', () => {
    beforeEach(() => {
        clearExtensionTools();
        mockInvoke.mockClear();
    });

    test('bridges a ST tool with st_ prefix', async () => {
        await bridgeSillyTavernTool('GenerateImage', { mode: 'write' });
        const entry = listExtensionTools().find(t => t.name === 'st_GenerateImage');
        expect(entry).toMatchObject({
            name: 'st_GenerateImage',
            mode: 'write',
            description: 'SD',
            source: 'st-bridge',
        });
        const schema = getEnabledToolSchemas({ tools: { custom: {} } }, null)
            .find(s => s.function?.name === 'st_GenerateImage');
        expect(schema?.function?.name).toBe('st_GenerateImage');
        expect(schema?.function?.description).toBe('SD');
    });

    test('default mode is write', async () => {
        await bridgeSillyTavernTool('WebSearch');
        expect(listExtensionTools().find(t => t.name === 'st_WebSearch')?.mode).toBe('write');
    });

    test('exec proxies to ToolManager.invokeFunctionTool', async () => {
        await bridgeSillyTavernTool('GenerateImage', { mode: 'write' });
        const result = await executeLoopTool('st_GenerateImage', { prompt: 'a cat' }, {});
        expect(mockInvoke).toHaveBeenCalledWith('GenerateImage', { prompt: 'a cat' });
        const parsed = JSON.parse(result);
        expect(parsed.called).toBe('GenerateImage');
    });

    test('unbridge removes the entry', async () => {
        await bridgeSillyTavernTool('GenerateImage');
        unbridgeSillyTavernTool('GenerateImage');
        expect(listExtensionTools().find(t => t.name === 'st_GenerateImage')).toBeUndefined();
    });

    test('bridging an unknown ST tool throws', async () => {
        await expect(bridgeSillyTavernTool('DoesNotExist')).rejects.toThrow(/not found/i);
    });

    test('listAvailableSillyTavernTools excludes already-bridged', async () => {
        await bridgeSillyTavernTool('GenerateImage');
        const available = await listAvailableSillyTavernTools();
        const names = available.map(t => t.name);
        expect(names).not.toContain('GenerateImage');
        expect(names).toContain('WebSearch');
    });
});

describe('ST bridge rehydration', () => {
    beforeEach(() => { clearExtensionTools(); });

    test('replays settings.bridgedSillyTavernTools[] into the registry', async () => {
        await rehydrateBridgedSillyTavernTools({
            bridgedSillyTavernTools: [
                { name: 'GenerateImage', mode: 'write' },
                { name: 'WebSearch', mode: 'read' },
            ],
        });
        expect(listExtensionTools().find(t => t.name === 'st_GenerateImage')?.mode).toBe('write');
        expect(listExtensionTools().find(t => t.name === 'st_WebSearch')?.mode).toBe('read');
    });

    test('skips entries whose ST tool is no longer registered', async () => {
        await rehydrateBridgedSillyTavernTools({
            bridgedSillyTavernTools: [
                { name: 'GenerateImage', mode: 'write' },
                { name: 'GhostTool', mode: 'read' },
            ],
        });
        expect(listExtensionTools().find(t => t.name === 'st_GenerateImage')).toBeTruthy();
        expect(listExtensionTools().find(t => t.name === 'st_GhostTool')).toBeUndefined();
    });

    test('missing settings field is a no-op', async () => {
        await rehydrateBridgedSillyTavernTools({});
        await rehydrateBridgedSillyTavernTools(null);
        expect(listExtensionTools()).toHaveLength(0);
    });
});
