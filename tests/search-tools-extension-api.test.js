// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest, beforeEach } from '@jest/globals';

describe('search-tools orchestrator image tools', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('orchestrator-tools registers luker_web_image_search and luker_web_page_images as read tools', async () => {
        const registered = new Map();
        globalThis.Luker = {
            getContext: () => ({
                getExtensionApi: (name) => {
                    if (name === 'orchestrator') {
                        return {
                            registerOrchestrationTool: (spec) => registered.set(spec.name, spec),
                            unregisterOrchestrationTool: (toolName) => registered.delete(toolName),
                        };
                    }
                    return null;
                },
            }),
        };

        const {
            registerSearchToolsOrchestrationTools,
            unregisterSearchToolsOrchestrationTools,
            SEARCH_TOOL_NAMES,
        } = await import('../public/scripts/extensions/search-tools/orchestrator-tools.js');

        expect(SEARCH_TOOL_NAMES).toEqual(['search_search', 'search_visit']);
        registerSearchToolsOrchestrationTools();
        expect(registered.get('luker_web_image_search')?.mode).toBe('read');
        expect(registered.get('luker_web_page_images')?.mode).toBe('read');

        const adapter = {
            searchImages: jest.fn(async (args) => ({ results: [{ imageUrl: 'https://a.test/1.png', query: args.query }] })),
            extractPageImages: jest.fn(async (args) => ({ images: [{ imageUrl: 'https://a.test/2.png', page: args.url }] })),
        };
        const imgRes = await registered.get('luker_web_image_search').exec({ query: 'hero' }, { __searchAdapter: adapter });
        expect(imgRes.results[0].query).toBe('hero');
        const pageRes = await registered.get('luker_web_page_images').exec({ url: 'https://a.test/page' }, { __searchAdapter: adapter });
        expect(pageRes.images[0].page).toBe('https://a.test/page');

        unregisterSearchToolsOrchestrationTools();
        expect(registered.has('luker_web_image_search')).toBe(false);
        expect(registered.has('luker_web_page_images')).toBe(false);
    });
});
