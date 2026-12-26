// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sanitizer, one-time default seeder, restore helper, and runtime compiler for
 * Workbench Agent user custom tools (`extension_settings.workbench.customTools[]`)
 * and programmatic extension tools (`registerAgentTool`).
 *
 * Pure module (no DOM dependencies). Compile is intentionally deferred to turn
 * start so malformed persisted JS skips only that entry with a warning instead
 * of breaking settings load, while the UI editor validates before saving.
 */

import { DEFAULT_WORKBENCH_CUSTOM_TOOLS } from './default-custom-tools.js';

export const CUSTOM_TOOL_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

export const BUILTIN_AGENT_TOOL_NAMES = Object.freeze([
    'wb_bash',
    'wb_read',
    'wb_edit',
    'wb_write',
    'wb_prompt_simulate',
    'wb_regex_test',
    'wb_app_snapshot',
    'wb_app_interact',
    'wb_app_capture',
    'wb_app_evaluate',
    'wb_perf_report',
]);

const BUILTIN_AGENT_TOOL_NAME_SET = new Set(BUILTIN_AGENT_TOOL_NAMES);

const AsyncFunction = (async () => {}).constructor;

function cloneJson(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
}

export function isValidCustomToolName(name) {
    return CUSTOM_TOOL_NAME_PATTERN.test(String(name ?? ''));
}

export function isBuiltinAgentToolName(name) {
    return BUILTIN_AGENT_TOOL_NAME_SET.has(String(name ?? ''));
}

/**
 * Compile a custom tool body into `async (args, ctx) => { <body> }`.
 * Throws `SyntaxError` on invalid JavaScript source.
 *
 * @param {string} body
 * @returns {(args: object, ctx: object) => Promise<any>}
 */
export function compileCustomToolBody(body) {
    return new AsyncFunction('args', 'ctx', String(body ?? ''));
}

export function sanitizeCustomToolParameters(raw) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        try {
            return cloneJson(raw);
        } catch {
            return { type: 'object' };
        }
    }
    return { type: 'object' };
}

/**
 * Sanitize persisted `customTools[]` without truncating user content.
 * Invalid names or built-in `wb_*` collisions are skipped with a warning.
 * Duplicate names resolve with last-definition-wins.
 *
 * @param {unknown} input
 * @returns {Array<{ name: string, displayName: string, description: string, enabled: boolean, parameters: object, body: string }>}
 */
export function sanitizeCustomTools(input) {
    if (!Array.isArray(input)) return [];
    const out = [];
    const byName = new Map();
    for (const raw of input) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const name = String(raw.name ?? '').trim();
        if (!isValidCustomToolName(name)) {
            console.warn(`[workbench] sanitizeCustomTools: skipping invalid tool name '${name}'.`);
            continue;
        }
        if (isBuiltinAgentToolName(name)) {
            console.warn(`[workbench] sanitizeCustomTools: skipping tool '${name}' because it conflicts with a built-in Workbench tool.`);
            continue;
        }
        const entry = {
            name,
            displayName: typeof raw.displayName === 'string' ? raw.displayName : '',
            description: typeof raw.description === 'string' ? raw.description : '',
            enabled: raw.enabled !== false,
            parameters: sanitizeCustomToolParameters(raw.parameters),
            body: typeof raw.body === 'string' ? raw.body : '',
        };
        if (byName.has(name)) {
            console.warn(`[workbench] sanitizeCustomTools: duplicate name '${name}' — later definition wins.`);
            out[byName.get(name)] = entry;
        } else {
            byName.set(name, out.length);
            out.push(entry);
        }
    }
    return out;
}

/**
 * One-time seeder for `DEFAULT_WORKBENCH_CUSTOM_TOOLS`.
 * - When `source.seededDefaultCustomTools === true`: never re-seeds.
 * - When `source.customTools` already has entries: preserves them and marks
 *   `seededDefaultCustomTools: true`.
 * - Otherwise seeds `DEFAULT_WORKBENCH_CUSTOM_TOOLS` once and marks
 *   `seededDefaultCustomTools: true`.
 *
 * @param {object | null | undefined} source
 * @returns {{ customTools: Array<object>, seededDefaultCustomTools: boolean, seeded: boolean }}
 */
export function seedDefaultCustomToolsIfNeeded(source) {
    const alreadySeeded = source?.seededDefaultCustomTools === true;
    const safeTools = sanitizeCustomTools(source?.customTools);
    if (alreadySeeded) {
        return { customTools: safeTools, seededDefaultCustomTools: true, seeded: false };
    }
    if (safeTools.length > 0) {
        return { customTools: safeTools, seededDefaultCustomTools: true, seeded: false };
    }
    const seededTools = sanitizeCustomTools(DEFAULT_WORKBENCH_CUSTOM_TOOLS.map(t => cloneJson(t)));
    return { customTools: seededTools, seededDefaultCustomTools: true, seeded: true };
}

/**
 * Merge `DEFAULT_WORKBENCH_CUSTOM_TOOLS` back into an existing list by name.
 * Preserves all non-default user tools. When `overwrite` is true (default),
 * replaces existing entries matching a default tool name with the clean
 * built-in definition.
 *
 * @param {Array<object>} existingTools
 * @param {{ overwrite?: boolean }} [opts]
 * @returns {{ customTools: Array<object>, added: string[], restored: string[], skipped: string[] }}
 */
export function restoreDefaultCustomTools(existingTools, { overwrite = true } = {}) {
    const next = sanitizeCustomTools(existingTools);
    const byName = new Map(next.map((t, idx) => [t.name, idx]));
    const added = [];
    const restored = [];
    const skipped = [];

    for (const def of DEFAULT_WORKBENCH_CUSTOM_TOOLS) {
        const cloned = cloneJson(def);
        const existingIdx = byName.get(cloned.name);
        if (existingIdx === undefined) {
            byName.set(cloned.name, next.length);
            next.push(cloned);
            added.push(cloned.name);
        } else if (overwrite) {
            next[existingIdx] = cloned;
            restored.push(cloned.name);
        } else {
            skipped.push(cloned.name);
        }
    }

    return {
        customTools: sanitizeCustomTools(next),
        added,
        restored,
        skipped,
    };
}

/**
 * Validate a programmatic extension tool spec passed to `registerAgentTool`.
 *
 * @param {object} spec
 * @returns {{ name: string, displayName: string, description: string, parameters: object, exec: Function, source: 'extension', schema: object }}
 */
export function validateAgentToolSpec(spec) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        throw new TypeError('workbench.registerAgentTool: spec must be an object.');
    }
    const name = String(spec.name ?? '').trim();
    if (!isValidCustomToolName(name)) {
        throw new Error(`workbench.registerAgentTool: invalid tool name '${name}'.`);
    }
    if (isBuiltinAgentToolName(name)) {
        throw new Error(`workbench.registerAgentTool: name '${name}' conflicts with a built-in Workbench tool.`);
    }
    if (typeof spec.exec !== 'function') {
        throw new TypeError(`workbench.registerAgentTool: spec.exec must be a function (tool '${name}').`);
    }
    if (spec.parameters !== undefined && (spec.parameters === null || typeof spec.parameters !== 'object' || Array.isArray(spec.parameters))) {
        throw new TypeError(`workbench.registerAgentTool: spec.parameters must be a JSON Schema object (tool '${name}').`);
    }
    const parameters = sanitizeCustomToolParameters(spec.parameters);
    const description = typeof spec.description === 'string' ? spec.description : '';
    const displayName = typeof spec.displayName === 'string' ? spec.displayName : '';
    return {
        name,
        displayName,
        description,
        parameters,
        exec: spec.exec,
        source: 'extension',
        schema: {
            type: 'function',
            function: {
                name,
                description,
                parameters,
            },
        },
    };
}

/**
 * Compile enabled user-authored custom tools into executable entries keyed by
 * tool name. Entries that are disabled, collide with built-in tools, or fail
 * JS compilation are skipped with a warning so sibling tools keep running.
 *
 * @param {Array<object>} customTools
 * @returns {Map<string, { name: string, displayName: string, description: string, source: 'user', exec: Function, schema: object }>}
 */
export function compileUserCustomTools(customTools) {
    const out = new Map();
    if (!Array.isArray(customTools)) return out;
    for (const raw of customTools) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        if (raw.enabled === false) continue;
        const name = String(raw.name ?? '').trim();
        if (!isValidCustomToolName(name)) {
            console.warn(`[workbench] custom tool skipped due to invalid name '${name}'.`);
            continue;
        }
        if (isBuiltinAgentToolName(name)) {
            console.warn(`[workbench] custom tool '${name}' skipped because it conflicts with a built-in Workbench tool.`);
            continue;
        }
        let exec;
        try {
            exec = compileCustomToolBody(raw.body);
        } catch (err) {
            console.warn(`[workbench] custom tool '${name}' failed to compile:`, err);
            continue;
        }
        const parameters = sanitizeCustomToolParameters(raw.parameters);
        const description = typeof raw.description === 'string' ? raw.description : '';
        const displayName = typeof raw.displayName === 'string' ? raw.displayName : '';
        out.set(name, {
            name,
            displayName,
            description,
            source: 'user',
            exec,
            schema: {
                type: 'function',
                function: {
                    name,
                    description,
                    parameters,
                },
            },
        });
    }
    return out;
}

/**
 * Build the run-scoped execution context passed to custom/extension tools.
 * Inherits all properties and getters from `baseCtx` via `Object.create(baseCtx)`
 * and attaches `{ signal, sessionId, turnId, invokeTool }` as own properties.
 *
 * @param {object | null | undefined} baseCtx
 * @param {{ signal?: AbortSignal | null, sessionId: string, turnId: string, invokeTool: Function }} runScope
 * @returns {object}
 */
export function buildCustomToolContext(baseCtx, { signal = null, sessionId = '', turnId = '', invokeTool }) {
    const toolCtx = baseCtx && typeof baseCtx === 'object' ? Object.create(baseCtx) : {};
    Object.defineProperties(toolCtx, {
        signal: { value: signal, enumerable: true, configurable: true, writable: false },
        sessionId: { value: String(sessionId || ''), enumerable: true, configurable: true, writable: false },
        turnId: { value: String(turnId || ''), enumerable: true, configurable: true, writable: false },
        invokeTool: { value: invokeTool, enumerable: true, configurable: true, writable: false },
    });
    return toolCtx;
}
