// tests/orchestrator/custom-tool-bridge-st.test.js
//
// ST's ToolManager is mocked here on purpose: the production
// `public/scripts/tool-calling.js` ToolManager is bound to the
// SillyTavern browser shell (it registers UI handlers, talks to the
// chat/completions middleware, owns generation lifecycle). It cannot
// be instantiated under Node — the contract under test is "does
// register-custom-tool's BRIDGE plumbing wrap whatever ToolManager
// surfaces?", not "does ToolManager itself work" (that is e2e turf).
// End-to-end coverage of the real bridge → real ToolManager → real
// generation lives in `tests/e2e/orchestrator/`.
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

const mockTools = [
    { name: 'GenerateImage', description: 'SD', parameters: { type: 'object', properties: { prompt: { type: 'string' } } } },
    { name: 'WebSearch', description: 'search', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
];
const mockInvoke = jest.fn(async (name, params) => JSON.stringify({ called: name, params }));

// register-custom-tool.js reads `Luker.getContext().ToolManager`
// (post upstream 571c529c2). Surface the same mock via the shim so the
// bridge resolves the live tool registry.
const mockToolManager = {
    get tools() { return mockTools; },
    invokeFunctionTool: mockInvoke,
};
globalThis.Luker = {
    getContext: () => ({
        ToolManager: mockToolManager,
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        },
        lib: {
            yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) },
        },
    }),
};

jest.unstable_mockModule('../../public/scripts/tool-calling.js', () => ({
    ToolManager: mockToolManager,
}));

const {
    bridgeSillyTavernTool,
    unbridgeSillyTavernTool,
    listAvailableSillyTavernTools,
    rehydrateBridgedSillyTavernTools,
    listExtensionTools,
    unregisterOrchestrationTool,
} = await import('../../public/scripts/extensions/orchestrator/register-custom-tool.js');
const { executeLoopTool, getEnabledToolSchemas } = await import('../../public/scripts/extensions/orchestrator/loop-tools.js');

function clearExtensionTools() {
    for (const tool of listExtensionTools()) {
        unregisterOrchestrationTool(tool.name);
    }
}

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
