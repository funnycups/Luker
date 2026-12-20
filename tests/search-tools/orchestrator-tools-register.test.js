import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import {
    createExtensionRegistry,
    installBrowserModuleContext,
    loadOrchestratorToolRegistryApi,
} from '../util/browser-module-context.js';
import {
    registerSearchToolsOrchestrationTools,
    unregisterSearchToolsOrchestrationTools,
    SEARCH_TOOL_NAMES,
} from '../../public/scripts/extensions/search-tools/orchestrator-tools.js';
import {
    listExtensionTools,
    unregisterOrchestrationTool,
} from '../../public/scripts/extensions/orchestrator/register-custom-tool.js';
import { executeLoopTool } from '../../public/scripts/extensions/orchestrator/loop-tools.js';

function clearExtensionTools() {
    for (const tool of listExtensionTools()) {
        unregisterOrchestrationTool(tool.name);
    }
}

describe('search-tools orchestrator tools', () => {
    let browserEnv;

    beforeAll(async () => {
        const orchestrator = await loadOrchestratorToolRegistryApi();
        const registry = createExtensionRegistry({ orchestrator });
        browserEnv = installBrowserModuleContext({ getExtensionApi: registry.getExtensionApi });
    });

    afterAll(() => {
        browserEnv?.restore();
    });

    beforeEach(async () => {
        clearExtensionTools();
        // The register implementation is async (it dynamically imports
        // the orchestrator API). Tests await register/unregister.
        await unregisterSearchToolsOrchestrationTools();
    });

    test('exports the canonical list of 2 tool names', () => {
        expect(SEARCH_TOOL_NAMES).toEqual(['search_search', 'search_visit']);
    });

    test('register populates the orchestrator extension registry with both as read tools', async () => {
        await registerSearchToolsOrchestrationTools();
        const tools = listExtensionTools();
        expect(tools.find(t => t.name === 'search_search')?.mode).toBe('read');
        expect(tools.find(t => t.name === 'search_visit')?.mode).toBe('read');
    });

    test('neither registered entry carries a simulate hook (both are read tools)', async () => {
        await registerSearchToolsOrchestrationTools();
        const tools = listExtensionTools();
        expect(tools.find(t => t.name === 'search_search')?.hasSimulate).toBe(false);
        expect(tools.find(t => t.name === 'search_visit')?.hasSimulate).toBe(false);
    });

    test('unregister removes both', async () => {
        await registerSearchToolsOrchestrationTools();
        await unregisterSearchToolsOrchestrationTools();
        const names = listExtensionTools().map(t => t.name);
        expect(names).not.toContain('search_search');
        expect(names).not.toContain('search_visit');
    });

    test('exec forwards through context.__searchAdapter (test injection path)', async () => {
        await registerSearchToolsOrchestrationTools();
        const adapter = {
            getSettings: () => ({ enabled: true }),
            search: async (args) => ({ ok: true, query: args?.query }),
            visit: async (args) => ({ ok: true, url: args?.url }),
        };
        const ctx = { __searchAdapter: adapter };
        const searchOut = await executeLoopTool('search_search', { query: 'capybara' }, ctx);
        const visitOut = await executeLoopTool('search_visit', { url: 'https://example.com' }, ctx);
        expect(searchOut).toEqual({ ok: true, query: 'capybara' });
        expect(visitOut).toEqual({ ok: true, url: 'https://example.com' });
    });

    test('exec surfaces structured errors when the adapter is missing', async () => {
        await registerSearchToolsOrchestrationTools();
        await expect(executeLoopTool('search_search', { query: 'x' }, {})).rejects.toMatchObject({
            name: 'ToolError',
            code: 'SEARCH_UNAVAILABLE',
        });
    });

    test('search_search rejects empty / whitespace-only query with SEARCH_QUERY_EMPTY', async () => {
        await registerSearchToolsOrchestrationTools();
        const adapter = {
            getSettings: () => ({ enabled: true }),
            search: async () => ({ results: [] }),
        };
        const ctx = { __searchAdapter: adapter };
        for (const query of ['', '   \t  ']) {
            let caught = null;
            try {
                await executeLoopTool('search_search', { query }, ctx);
            } catch (err) {
                caught = err;
            }
            expect(caught).not.toBeNull();
            expect(caught.name).toBe('ToolError');
            expect(caught.code).toBe('SEARCH_QUERY_EMPTY');
            expect(typeof caught.hint).toBe('string');
            expect(caught.hint.length).toBeGreaterThan(0);
        }
    });

    test('search_visit rejects empty / missing url with SEARCH_URL_INVALID', async () => {
        await registerSearchToolsOrchestrationTools();
        const adapter = {
            getSettings: () => ({ enabled: true }),
            visit: async () => ({ content: '' }),
        };
        const ctx = { __searchAdapter: adapter };
        for (const args of [{ url: '' }, {}]) {
            let caught = null;
            try {
                await executeLoopTool('search_visit', args, ctx);
            } catch (err) {
                caught = err;
            }
            expect(caught).not.toBeNull();
            expect(caught.name).toBe('ToolError');
            expect(caught.code).toBe('SEARCH_URL_INVALID');
            expect(typeof caught.hint).toBe('string');
            expect(caught.hint.length).toBeGreaterThan(0);
        }
    });

    test('exec ignores the plugin enabled / preRequestEnabled flags (those gate unrelated internal surfaces)', async () => {
        await registerSearchToolsOrchestrationTools();
        const adapter = {
            getSettings: () => ({ enabled: false, preRequestEnabled: false }),
            search: async (args) => ({ ok: true, query: args?.query }),
            visit: async (args) => ({ ok: true, url: args?.url }),
        };
        const ctx = { __searchAdapter: adapter };
        const searchOut = await executeLoopTool('search_search', { query: 'capybara' }, ctx);
        const visitOut = await executeLoopTool('search_visit', { url: 'https://example.com' }, ctx);
        expect(searchOut).toEqual({ ok: true, query: 'capybara' });
        expect(visitOut).toEqual({ ok: true, url: 'https://example.com' });
    });

    test('exec wraps non-ToolError adapter failures as SEARCH_FAILED', async () => {
        await registerSearchToolsOrchestrationTools();
        const adapter = {
            getSettings: () => ({ enabled: true }),
            search: async () => { throw new Error('network blew up'); },
            visit: async () => { throw new Error('fetch denied'); },
        };
        const ctx = { __searchAdapter: adapter };
        for (const [name, args, needle] of [
            ['search_search', { query: 'capybara' }, /network blew up/],
            ['search_visit', { url: 'https://example.com' }, /fetch denied/],
        ]) {
            let caught = null;
            try {
                await executeLoopTool(name, args, ctx);
            } catch (err) {
                caught = err;
            }
            expect(caught).not.toBeNull();
            expect(caught.name).toBe('ToolError');
            expect(caught.code).toBe('SEARCH_FAILED');
            // The wrapper message should preserve the original error text.
            expect(caught.message).toMatch(needle);
            expect(typeof caught.hint).toBe('string');
            expect(caught.hint.length).toBeGreaterThan(0);
        }
    });
});
