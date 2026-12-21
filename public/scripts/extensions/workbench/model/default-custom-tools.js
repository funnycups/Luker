// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Default user custom tools seeded once into
 * `extension_settings.workbench.customTools` when `seededDefaultCustomTools`
 * is not yet true.
 *
 * Also backs the "Restore built-in example tools" action in Workbench Settings.
 * Bodies are async JavaScript strings compiled at turn start into
 * `new AsyncFunction('args', 'ctx', body)` with a run-scoped `ctx` inheriting
 * `Luker.getContext()` plus `{ signal, sessionId, turnId, invokeTool }`.
 */

/**
 * @type {ReadonlyArray<{
 *   name: string,
 *   displayName: string,
 *   description: string,
 *   enabled: boolean,
 *   parameters: object,
 *   body: string,
 * }>}
 */
export const DEFAULT_WORKBENCH_CUSTOM_TOOLS = Object.freeze([
    {
        name: 'web_search',
        displayName: 'Web Search & Page Reader',
        description: 'Search the web via "query" or fetch readable full text from a specific "url" using Luker\'s built-in Search Tools plugin. Ideal for researching canon/fandom lore, character wikis, or technical references before authoring character cards or worldbooks.',
        enabled: true,
        parameters: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Web search query text.',
                },
                url: {
                    type: 'string',
                    description: 'HTTP/HTTPS webpage URL to visit and extract readable text from.',
                },
                max_results: {
                    type: 'integer',
                    description: 'Maximum search results when "query" is used (default 5).',
                },
                max_chars: {
                    type: 'integer',
                    description: 'Maximum characters to extract when "url" is used (0 = no truncation, default 20000).',
                },
                time_range: {
                    type: 'string',
                    enum: ['day', 'week', 'month', 'year'],
                    description: 'Optional recency filter when "query" is used.',
                },
                region: {
                    type: 'string',
                    description: 'Optional locale or region hint when "query" is used.',
                },
            },
            additionalProperties: false,
        },
        body: [
            'const searchApi = ctx.getExtensionApi?.(\'search-tools\');',
            'if (!searchApi) {',
            '    return {',
            '        ok: false,',
            '        error: \'Search Tools extension API is unavailable. Ensure the built-in Search Tools extension is loaded.\',',
            '    };',
            '}',
            'const query = typeof args?.query === \'string\' ? args.query.trim() : \'\';',
            'const url = typeof args?.url === \'string\' ? args.url.trim() : \'\';',
            'if (!query && !url) {',
            '    return {',
            '        ok: false,',
            '        error: \'Provide either "query" to search the web or "url" to read a webpage.\',',
            '    };',
            '}',
            'const callOpts = { abortSignal: ctx.signal };',
            'if (url && !query) {',
            '    const page = await searchApi.visit({',
            '        url,',
            '        max_chars: Number.isInteger(args?.max_chars) ? args.max_chars : 20000,',
            '    }, callOpts);',
            '    return { ok: true, mode: \'visit\', ...page };',
            '}',
            'const searchArgs = {',
            '    query,',
            '    max_results: Number.isInteger(args?.max_results) ? args.max_results : 5,',
            '};',
            'if (args?.time_range) searchArgs.time_range = String(args.time_range);',
            'if (args?.region) searchArgs.region = String(args.region);',
            'if (query && !url) {',
            '    const res = await searchApi.search(searchArgs, callOpts);',
            '    return { ok: true, mode: \'search\', ...res };',
            '}',
            'const [search, visit] = await Promise.all([',
            '    searchApi.search(searchArgs, callOpts),',
            '    searchApi.visit({ url, max_chars: Number.isInteger(args?.max_chars) ? args.max_chars : 20000 }, callOpts),',
            ']);',
            'return { ok: true, mode: \'search_and_visit\', search, visit };',
        ].join('\n'),
    },
]);
