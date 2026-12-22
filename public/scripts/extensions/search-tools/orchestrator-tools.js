// SPDX-License-Identifier: AGPL-3.0-or-later
//
// search-tools/orchestrator-tools.js — registers search-tools' 2 read
// tools into the orchestrator's Layer-2 extension registry.
//
// search-tools publishes these tools so any of the four orchestration
// modes (loop / spec / agenda / director) can dispatch them through the
// same Layer-2 path third-party plugins use. The orchestrator does not
// know search-tools exists — coupling is one-directional and opt-in via
// `registerSearchToolsOrchestrationTools()`. When orchestrator is not
// loaded the register call is a silent no-op so search-tools stays
// independently functional.
//
// No session lifecycle: both tools are stateless adapters over
// `Luker.searchTools` (installed by search-tools/main.js at init).
// Each call resolves an adapter on demand — preferring
// `context.__searchAdapter` (test injection) and falling back to
// `globalThis.Luker.searchTools` for production.

// ---------------------------------------------------------------------------
// ToolError shim
//
// The original tools lived inside orchestrator and imported `ToolError`
// from `loop-runtime.js`. Inside search-tools we keep the same wire
// shape (the dispatcher inspects `err.code` / `err.hint`) but declare
// the class locally so search-tools does not depend on orchestrator's
// internal modules.
// ---------------------------------------------------------------------------

class ToolError extends Error {
    constructor(message, code, hint) {
        super(String(message || 'Tool error.'));
        this.name = 'ToolError';
        this.code = String(code || 'TOOL_ERROR');
        this.hint = String(hint || '');
    }
}

// ---------------------------------------------------------------------------
// Adapter resolution (ported from loop-tools/search.js)
// ---------------------------------------------------------------------------

function resolveAdapter(context) {
    if (context && typeof context === 'object' && context.__searchAdapter) {
        return context.__searchAdapter;
    }
    const root = typeof globalThis !== 'undefined' ? globalThis : null;
    return root?.Luker?.searchTools || null;
}

function assertAdapterReady(adapter) {
    if (!adapter || typeof adapter !== 'object') {
        throw new ToolError(
            'Web search is unavailable: the search-tools plugin is not loaded.',
            'SEARCH_UNAVAILABLE',
            'Ensure the search-tools extension is enabled, then retry.',
        );
    }
}

function buildOpts(context) {
    const abortSignal = (context && typeof context === 'object' && context.abortSignal) || null;
    return abortSignal ? { abortSignal } : {};
}

// ---------------------------------------------------------------------------
// Exec functions (ported verbatim from orchestrator/loop-tools/search.js)
// ---------------------------------------------------------------------------

async function execSearchSearch(args, context) {
    const queryRaw = String(args?.query ?? '');
    if (!queryRaw.trim()) {
        throw new ToolError(
            'search_search: query must be non-empty.',
            'SEARCH_QUERY_EMPTY',
            'Provide a non-empty query string.',
        );
    }
    const adapter = resolveAdapter(context);
    assertAdapterReady(adapter);
    if (typeof adapter.search !== 'function') {
        throw new ToolError(
            'search_search: search-tools adapter is missing a `search` function.',
            'SEARCH_UNAVAILABLE',
            'Ensure the search-tools extension is up to date.',
        );
    }
    try {
        return await adapter.search(args || {}, buildOpts(context));
    } catch (error) {
        if (error?.name === 'AbortError' || context?.abortSignal?.aborted) {
            throw error;
        }
        // Duck-typed instead of `instanceof ToolError` because the class
        // lives in this module — adapter implementations that throw their
        // own ToolError-shaped errors should propagate unwrapped.
        if (error && error.name === 'ToolError' && typeof error.code === 'string') {
            throw error;
        }
        throw new ToolError(
            `search_search failed: ${String(error?.message || error)}`,
            'SEARCH_FAILED',
            'The search provider returned an error. Try a different query, or pivot to a non-web tool.',
        );
    }
}

async function execSearchVisit(args, context) {
    const urlRaw = String(args?.url ?? '');
    if (!urlRaw.trim()) {
        throw new ToolError(
            'search_visit: url must be a non-empty HTTP/HTTPS URL.',
            'SEARCH_URL_INVALID',
            'Pass an http:// or https:// URL discovered via search_search.',
        );
    }
    const adapter = resolveAdapter(context);
    assertAdapterReady(adapter);
    if (typeof adapter.visit !== 'function') {
        throw new ToolError(
            'search_visit: search-tools adapter is missing a `visit` function.',
            'SEARCH_UNAVAILABLE',
            'Ensure the search-tools extension is up to date.',
        );
    }
    try {
        return await adapter.visit(args || {}, buildOpts(context));
    } catch (error) {
        if (error?.name === 'AbortError' || context?.abortSignal?.aborted) {
            throw error;
        }
        if (error && error.name === 'ToolError' && typeof error.code === 'string') {
            throw error;
        }
        throw new ToolError(
            `search_visit failed: ${String(error?.message || error)}`,
            'SEARCH_FAILED',
            'The page could not be fetched. Try a different URL, or fall back to the search summary.',
        );
    }
}

async function execImageSearch(args, context) {
    const queryRaw = String(args?.query ?? '');
    if (!queryRaw.trim()) {
        throw new ToolError(
            'luker_web_image_search: query must be non-empty.',
            'SEARCH_QUERY_EMPTY',
            'Provide a non-empty image search query string.',
        );
    }
    const adapter = resolveAdapter(context);
    assertAdapterReady(adapter);
    if (typeof adapter.searchImages !== 'function') {
        throw new ToolError(
            'luker_web_image_search: search-tools adapter is missing a `searchImages` function.',
            'SEARCH_UNAVAILABLE',
            'Ensure the search-tools extension is up to date.',
        );
    }
    try {
        return await adapter.searchImages(args || {}, buildOpts(context));
    } catch (error) {
        if (error?.name === 'AbortError' || context?.abortSignal?.aborted) {
            throw error;
        }
        if (error && error.name === 'ToolError' && typeof error.code === 'string') {
            throw error;
        }
        throw new ToolError(
            `luker_web_image_search failed: ${String(error?.message || error)}`,
            error?.code || 'SEARCH_FAILED',
            'The image search provider returned an error. Switch provider or inspect a specific page URL instead.',
        );
    }
}

async function execPageImages(args, context) {
    const urlRaw = String(args?.url ?? '');
    if (!urlRaw.trim()) {
        throw new ToolError(
            'luker_web_page_images: url must be a non-empty HTTP/HTTPS URL.',
            'SEARCH_URL_INVALID',
            'Pass an http:// or https:// webpage URL.',
        );
    }
    const adapter = resolveAdapter(context);
    assertAdapterReady(adapter);
    if (typeof adapter.extractPageImages !== 'function') {
        throw new ToolError(
            'luker_web_page_images: search-tools adapter is missing an `extractPageImages` function.',
            'SEARCH_UNAVAILABLE',
            'Ensure the search-tools extension is up to date.',
        );
    }
    try {
        return await adapter.extractPageImages(args || {}, buildOpts(context));
    } catch (error) {
        if (error?.name === 'AbortError' || context?.abortSignal?.aborted) {
            throw error;
        }
        if (error && error.name === 'ToolError' && typeof error.code === 'string') {
            throw error;
        }
        throw new ToolError(
            `luker_web_page_images failed: ${String(error?.message || error)}`,
            'SEARCH_FAILED',
            'The webpage images could not be extracted. Try another URL.',
        );
    }
}

// ---------------------------------------------------------------------------
// Schemas (copied verbatim from orchestrator/loop-tools.js's
// registerTool('search_*', ...) calls — only the `parameters` blob
// changes; the rest is wrapped by the registration loop below.)
// ---------------------------------------------------------------------------

const SCHEMAS = [
    {
        name: 'search_search',
        mode: 'read',
        exec: execSearchSearch,
        description: 'Web search via the search-tools plugin, using the provider configured in its settings. Use only when the user asks about current events, fresh facts, or external information not present in chat / lorebook / memory. Returns provider-shaped results (typically a list of {title, url, snippet}). Follow up with search_visit on a specific URL to read full readable text.',
        parameters: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Non-empty search query. Whitespace-only is rejected.',
                },
                max_results: {
                    type: 'integer',
                    description: 'Maximum number of results (1-20). Provider may cap further.',
                    minimum: 1,
                    maximum: 20,
                },
                safe_search: {
                    type: 'string',
                    enum: ['off', 'moderate', 'strict'],
                    description: 'Safe-search level. Defaults to plugin settings.',
                },
                time_range: {
                    type: 'string',
                    enum: ['day', 'week', 'month', 'year'],
                    description: 'Optional time filter. Omit for no filter.',
                },
                region: {
                    type: 'string',
                    description: 'Optional provider-specific locale or region hint.',
                },
            },
            required: ['query'],
            additionalProperties: false,
        },
    },
    {
        name: 'search_visit',
        mode: 'read',
        exec: execSearchVisit,
        description: 'Fetch one webpage discovered via search_search and return its readable text. Use sparingly: prefer the search snippet when it already answers the question.',
        parameters: {
            type: 'object',
            properties: {
                url: {
                    type: 'string',
                    description: 'HTTP/HTTPS page URL.',
                },
                max_chars: {
                    type: 'integer',
                    description: 'Maximum output characters (>= 0). 0 means no truncation.',
                    minimum: 0,
                },
            },
            required: ['url'],
            additionalProperties: false,
        },
    },
];

const IMAGE_SCHEMAS = [
    {
        name: 'luker_web_image_search',
        mode: 'read',
        exec: execImageSearch,
        description: 'Search the web for candidate images using the active search-tools provider.',
        parameters: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Non-empty image search query.',
                },
                max_results: {
                    type: 'integer',
                    description: 'Maximum number of results (1-20).',
                    minimum: 1,
                    maximum: 20,
                },
                safe_search: {
                    type: 'string',
                    enum: ['off', 'moderate', 'strict'],
                    description: 'Safe-search level.',
                },
                region: {
                    type: 'string',
                    description: 'Optional locale or region hint.',
                },
            },
            required: ['query'],
            additionalProperties: false,
        },
    },
    {
        name: 'luker_web_page_images',
        mode: 'read',
        exec: execPageImages,
        description: 'Extract candidate high-resolution image URLs and captions from a webpage.',
        parameters: {
            type: 'object',
            properties: {
                url: {
                    type: 'string',
                    description: 'HTTP/HTTPS webpage URL.',
                },
            },
            required: ['url'],
            additionalProperties: false,
        },
    },
];

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export const SEARCH_TOOL_NAMES = Object.freeze(SCHEMAS.map(s => s.name));
export const SEARCH_IMAGE_TOOL_NAMES = Object.freeze(IMAGE_SCHEMAS.map(s => s.name));

/**
 * Resolve the orchestrator's published extension API. Silent null when
 * orchestrator isn't installed, so the register / unregister functions
 * can no-op without throwing.
 */
function loadOrchestratorRegistrar() {
    const orch = Luker.getContext().getExtensionApi('orchestrator');
    if (!orch || typeof orch.registerOrchestrationTool !== 'function') return null;
    return orch;
}

/**
 * Publish search-tools' read tools into the orchestrator's Layer-2
 * extension registry. Tools are stateless adapters that resolve
 * `Luker.searchTools` (installed by main.js) at call time, so no per-ctx
 * session wrapping is needed.
 *
 * Silent no-op when orchestrator isn't loaded — search-tools remains
 * independently usable.
 */
export function registerSearchToolsOrchestrationTools() {
    const orch = loadOrchestratorRegistrar();
    if (!orch) return;
    for (const s of [...SCHEMAS, ...IMAGE_SCHEMAS]) {
        orch.registerOrchestrationTool({
            name: s.name,
            description: s.description,
            parameters: s.parameters,
            mode: s.mode,
            exec: s.exec,
        });
    }
}

/**
 * Remove search-tools' tools from the orchestrator's Layer-2
 * registry. Silent no-op when orchestrator isn't loaded.
 */
export function unregisterSearchToolsOrchestrationTools() {
    const orch = loadOrchestratorRegistrar();
    if (!orch || typeof orch.unregisterOrchestrationTool !== 'function') return;
    for (const name of [...SEARCH_TOOL_NAMES, ...SEARCH_IMAGE_TOOL_NAMES]) {
        orch.unregisterOrchestrationTool(name);
    }
}
