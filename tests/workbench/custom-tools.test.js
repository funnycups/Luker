/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { createWorkbenchApi } from '../../public/scripts/extensions/workbench/api.js';
import { askTools, askSystemPrompt, runAsk } from '../../public/scripts/extensions/workbench/model/ask.js';
import { readSettings, writeSettings } from '../../public/scripts/extensions/workbench/source-luker.js';
import {
    BACKUP_FILE_FORMAT,
    BACKUP_SCHEMA_VERSION,
    applyBackupPayload,
    createConfigBackupManager,
    validateBackupEnvelope,
} from '../../public/scripts/extensions/workbench/model/config-backups.js';
import { DEFAULT_WORKBENCH_CUSTOM_TOOLS } from '../../public/scripts/extensions/workbench/model/default-custom-tools.js';
import {
    CUSTOM_TOOL_NAME_PATTERN,
    compileUserCustomTools,
    isBuiltinAgentToolName,
    isValidCustomToolName,
    restoreDefaultCustomTools,
    sanitizeCustomTools,
    seedDefaultCustomToolsIfNeeded,
} from '../../public/scripts/extensions/workbench/model/custom-tools.js';

let popupInstances = [];
let mockEditors = [];

class FakePopup {
    constructor(content, type, inputValue, options = {}) {
        this.content = content;
        this.type = type;
        this.inputValue = inputValue;
        this.options = options;
        this.result = null;
        this.dlg = document.createElement('dialog');
        this.dlg.innerHTML = typeof content === 'string' ? content : '';
        document.body.appendChild(this.dlg);
        popupInstances.push(this);
    }

    async show() {
        return new Promise((resolve) => {
            this._resolve = resolve;
            this.options.onOpen?.(this);
        });
    }

    async attemptClose(result) {
        this.result = result;
        if (typeof this.options.onClosing === 'function') {
            const allow = await this.options.onClosing(this);
            if (allow === false) {
                return false;
            }
        }
        this.options.onClose?.(this);
        this.dlg.remove();
        this._resolve?.(result);
        return true;
    }
}

const fakeCreateCodeEditor = jest.fn(async (container, opts = {}) => {
    let value = String(opts.value ?? '');
    const host = document.createElement('div');
    host.dataset.fakeCm = opts.language || 'text';
    container.replaceChildren(host);
    const handle = {
        language: opts.language,
        destroyed: false,
        getValue: () => value,
        setValue: (next) => { value = String(next ?? ''); },
        destroy: jest.fn(() => { handle.destroyed = true; host.remove(); }),
    };
    mockEditors.push(handle);
    return handle;
});

let openCustomToolEditor;
let createSettingsPage;

function flushMicrotasks() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

function makeFakeContext(overrides = {}) {
    const extSettings = overrides.extensionSettings || {};
    return {
        extensionSettings: extSettings,
        saveSettings: jest.fn(async () => ({ ok: true, status: 'saved' })),
        saveSettingsDebounced: jest.fn(),
        getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-test' }),
        aiBridge: {
            getTabId: () => 'tab_ct_1',
            flushPendingWrites: jest.fn(async () => {}),
        },
        Popup: FakePopup,
        POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3 },
        POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null },
        getExtensionApi: overrides.getExtensionApi || (() => null),
        ...overrides,
    };
}

function makeTurnFetch({ onWrite = null } = {}) {
    return jest.fn(async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        if (url === '/api/ai/turns/begin') {
            return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
        }
        if (url === '/api/ai/vfs/write') {
            const payload = onWrite ? await onWrite(body) : { ok: true, path: body.path, created: true };
            return { ok: true, status: 200, json: async () => payload };
        }
        if (url === '/api/ai/turns/finalize') {
            return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
        }
        throw new Error(`Unexpected fetch ${url}`);
    });
}

beforeAll(async () => {
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    }
    jest.unstable_mockModule('../../public/scripts/lib/code-editor.js', () => ({
        createCodeEditor: fakeCreateCodeEditor,
    }));
    ({ openCustomToolEditor } = await import('../../public/scripts/extensions/workbench/ui/custom-tool-editor.js'));
    ({ createSettingsPage } = await import('../../public/scripts/extensions/workbench/pages/settings.js'));
});

beforeEach(() => {
    document.body.innerHTML = '';
    popupInstances = [];
    mockEditors = [];
    fakeCreateCodeEditor.mockClear();
});

afterEach(() => {
    delete globalThis.Luker;
    jest.restoreAllMocks();
});

describe('Workbench Custom Tools: seeding, sanitization, and restore', () => {
    test('seeds DEFAULT_WORKBENCH_CUSTOM_TOOLS (web_search) once and never re-inserts after user deletion', () => {
        expect(DEFAULT_WORKBENCH_CUSTOM_TOOLS.map(t => t.name)).toContain('web_search');

        const first = seedDefaultCustomToolsIfNeeded({});
        expect(first.seededDefaultCustomTools).toBe(true);
        expect(first.seeded).toBe(true);
        expect(first.customTools).toHaveLength(1);
        expect(first.customTools[0].name).toBe('web_search');
        expect(first.customTools[0].enabled).toBe(true);

        // Via readSettings on a fresh context
        const ctx = makeFakeContext({ extensionSettings: {} });
        const loaded1 = readSettings(ctx);
        expect(loaded1.seededDefaultCustomTools).toBe(true);
        expect(loaded1.customTools.map(t => t.name)).toEqual(['web_search']);
        expect(ctx.extensionSettings.workbench.seededDefaultCustomTools).toBe(true);
        expect(ctx.saveSettingsDebounced).toHaveBeenCalled();

        // User deletes web_search and saves
        writeSettings({ ...loaded1, customTools: [], seededDefaultCustomTools: true }, ctx);
        const loaded2 = readSettings(ctx);
        expect(loaded2.seededDefaultCustomTools).toBe(true);
        expect(loaded2.customTools).toEqual([]);

        // Restore merges defaults back while keeping user-authored custom tools
        const userTool = {
            name: 'my_helper',
            displayName: 'My Helper',
            description: 'Custom helper',
            enabled: true,
            parameters: { type: 'object', properties: {} },
            body: 'return { ok: true };',
        };
        const restored = restoreDefaultCustomTools([userTool]);
        expect(restored.added).toEqual(['web_search']);
        expect(restored.customTools.map(t => t.name)).toEqual(['my_helper', 'web_search']);
    });

    test('sanitizeCustomTools validates names, rejects built-in wb_* collisions, and never silently truncates body/description', () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        expect(CUSTOM_TOOL_NAME_PATTERN.test('web_search')).toBe(true);
        expect(isValidCustomToolName('123bad')).toBe(false);
        expect(isBuiltinAgentToolName('wb_bash')).toBe(true);
        expect(isBuiltinAgentToolName('web_search')).toBe(false);

        const longBody = `// ${'x'.repeat(70000)}\nreturn { ok: true };`;
        const longDesc = 'D'.repeat(12000);
        const out = sanitizeCustomTools([
            { name: 'wb_bash', description: 'shadow attempt', body: 'return 1;' },
            { name: 'bad-name', description: 'hyphen', body: 'return 1;' },
            { name: 'valid_tool', displayName: 'Valid', description: longDesc, enabled: false, parameters: { type: 'object' }, body: longBody },
        ]);

        expect(out).toHaveLength(1);
        expect(out[0].name).toBe('valid_tool');
        expect(out[0].enabled).toBe(false);
        expect(out[0].body).toBe(longBody);
        expect(out[0].description).toBe(longDesc);
        expect(warnSpy).toHaveBeenCalled();
    });

    test('askSystemPrompt mentions custom tools concisely', () => {
        const prompt = askSystemPrompt();
        expect(prompt).toContain('web_search');
    });
});

describe('Built-in web_search custom tool execution via search-tools Extension API', () => {
    test('executes query (search) and url (visit) flows with AbortSignal forwarding', async () => {
        const searchMock = jest.fn(async (args, opts) => ({
            provider: 'searxng',
            query: args.query,
            results: [{ title: 'Canon Wiki', url: 'https://wiki.example.com/lore', snippet: 'Lore details' }],
            sawSignal: opts?.abortSignal instanceof AbortSignal,
        }));
        const visitMock = jest.fn(async (args, opts) => ({
            url: args.url,
            title: 'Canon Wiki',
            content: 'Full readable page text',
            sawSignal: opts?.abortSignal instanceof AbortSignal,
        }));

        const ctx = makeFakeContext({
            extensionSettings: {
                workbench: {
                    seededDefaultCustomTools: true,
                    customTools: DEFAULT_WORKBENCH_CUSTOM_TOOLS.map(t => JSON.parse(JSON.stringify(t))),
                },
            },
            getExtensionApi: (name) => (name === 'search-tools' ? { search: searchMock, visit: visitMock } : null),
        });

        const controller = new AbortController();
        const fetchFn = makeTurnFetch();
        const toolResultsSeen = [];
        let round = 0;
        const request = jest.fn(async (messages, tools) => {
            round += 1;
            expect(tools.some(t => t.function.name === 'web_search')).toBe(true);
            if (round === 1) {
                return {
                    text: '',
                    calls: [
                        { id: 'c1', name: 'web_search', args: { query: 'elden canon lore', max_results: 3, time_range: 'month', region: 'en-US' } },
                        { id: 'c2', name: 'web_search', args: { url: 'https://wiki.example.com/lore', max_chars: 15000 } },
                    ],
                };
            }
            for (const m of messages) {
                if (m.role === 'tool') toolResultsSeen.push(JSON.parse(m.content));
            }
            return { text: 'Researched canon lore.', calls: [] };
        });

        const res = await runAsk({
            question: 'Research canon lore',
            sessionId: 'sess_ws',
            turnId: 'turn_ws',
            context: ctx,
            fetchFn,
            request,
            signal: controller.signal,
        });

        expect(res.answer).toBe('Researched canon lore.');
        expect(searchMock).toHaveBeenCalledWith(
            { query: 'elden canon lore', max_results: 3, time_range: 'month', region: 'en-US' },
            { abortSignal: controller.signal },
        );
        expect(visitMock).toHaveBeenCalledWith(
            { url: 'https://wiki.example.com/lore', max_chars: 15000 },
            { abortSignal: controller.signal },
        );
        expect(toolResultsSeen[0]).toMatchObject({ ok: true, mode: 'search', query: 'elden canon lore', sawSignal: true });
        expect(toolResultsSeen[1]).toMatchObject({ ok: true, mode: 'visit', url: 'https://wiki.example.com/lore', sawSignal: true });
    });

    test('omits max_results and max_chars when caller omits them so search-tools settings govern', async () => {
        const searchMock = jest.fn(async (args) => ({ provider: 'searxng', query: args.query, results: [] }));
        const visitMock = jest.fn(async (args) => ({ url: args.url, title: 'T', content: 'Full' }));
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
        const fn = new AsyncFunction('args', 'ctx', DEFAULT_WORKBENCH_CUSTOM_TOOLS[0].body);

        const controller = new AbortController();
        const res = await fn(
            { query: 'lore', url: 'https://example.com' },
            {
                signal: controller.signal,
                getExtensionApi: (name) => (name === 'search-tools' ? { search: searchMock, visit: visitMock } : null),
            },
        );

        expect(res.ok).toBe(true);
        expect(res.mode).toBe('search_and_visit');
        expect(searchMock).toHaveBeenCalledWith({ query: 'lore' }, { abortSignal: controller.signal });
        expect(visitMock).toHaveBeenCalledWith({ url: 'https://example.com' }, { abortSignal: controller.signal });
        expect(Object.hasOwn(searchMock.mock.calls[0][0], 'max_results')).toBe(false);
        expect(Object.hasOwn(visitMock.mock.calls[0][0], 'max_chars')).toBe(false);
    });

    test('returns actionable error when search-tools API is unavailable or throws unconfigured error', async () => {
        const ctxMissing = makeFakeContext({
            extensionSettings: {
                workbench: {
                    seededDefaultCustomTools: true,
                    customTools: DEFAULT_WORKBENCH_CUSTOM_TOOLS.map(t => JSON.parse(JSON.stringify(t))),
                },
            },
            getExtensionApi: () => null,
        });

        let seenMissing = null;
        let r1 = 0;
        await runAsk({
            question: 'search',
            context: ctxMissing,
            fetchFn: makeTurnFetch(),
            request: async (messages) => {
                r1 += 1;
                if (r1 === 1) return { text: '', calls: [{ id: 'c1', name: 'web_search', args: { query: 'test' } }] };
                seenMissing = JSON.parse(messages.find(m => m.role === 'tool').content);
                return { text: 'Done', calls: [] };
            },
        });
        expect(seenMissing.ok).toBe(false);
        expect(seenMissing.error).toMatch(/Search Tools/i);

        const ctxUnconfigured = makeFakeContext({
            extensionSettings: {
                workbench: {
                    seededDefaultCustomTools: true,
                    customTools: DEFAULT_WORKBENCH_CUSTOM_TOOLS.map(t => JSON.parse(JSON.stringify(t))),
                },
            },
            getExtensionApi: (name) => (name === 'search-tools'
                ? { search: async () => { throw new Error('Search provider API key is not configured'); } }
                : null),
        });

        let seenUnconfigured = null;
        let r2 = 0;
        await runAsk({
            question: 'search',
            context: ctxUnconfigured,
            fetchFn: makeTurnFetch(),
            request: async (messages) => {
                r2 += 1;
                if (r2 === 1) return { text: '', calls: [{ id: 'c2', name: 'web_search', args: { query: 'test' } }] };
                seenUnconfigured = JSON.parse(messages.find(m => m.role === 'tool').content);
                return { text: 'Done', calls: [] };
            },
        });
        expect(seenUnconfigured).toEqual({ ok: false, error: 'Search provider API key is not configured' });
    });

    test('propagates AbortSignal cancellation from web_search immediately without swallowing AbortError', async () => {
        const controller = new AbortController();
        let sawAbortedSignal = false;
        const ctx = makeFakeContext({
            extensionSettings: {
                workbench: {
                    seededDefaultCustomTools: true,
                    customTools: DEFAULT_WORKBENCH_CUSTOM_TOOLS.map(t => JSON.parse(JSON.stringify(t))),
                },
            },
            getExtensionApi: (name) => (name === 'search-tools'
                ? {
                    search: async (_args, { abortSignal }) => {
                        controller.abort();
                        sawAbortedSignal = Boolean(abortSignal?.aborted);
                        const err = new Error('The operation was aborted');
                        err.name = 'AbortError';
                        throw err;
                    },
                }
                : null),
        });

        let round = 0;
        await expect(runAsk({
            question: 'search',
            context: ctx,
            fetchFn: makeTurnFetch(),
            signal: controller.signal,
            request: async () => {
                round += 1;
                return { text: '', calls: [{ id: 'c1', name: 'web_search', args: { query: 'abort me' } }] };
            },
        })).rejects.toThrow();
        expect(sawAbortedSignal).toBe(true);
        expect(round).toBe(1);
    });
});

describe('Custom tool compilation, ctx.invokeTool composition, error containment, and registerAgentTool API', () => {
    test('filters disabled tools, skips malformed/colliding tools, composes ctx.invokeTool(wb_write), and contains runtime throws', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const writeBodies = [];
        const baseCtx = Object.defineProperties(makeFakeContext(), {
            dynamicGetter: {
                enumerable: true,
                get() { return 'inherited-from-baseCtx'; },
            },
        });

        const customTools = [
            {
                name: 'disabled_tool',
                displayName: 'Disabled',
                description: 'Should not mount',
                enabled: false,
                parameters: { type: 'object' },
                body: 'return { ok: true };',
            },
            {
                name: 'broken_syntax',
                displayName: 'Broken',
                description: 'Bad syntax',
                enabled: true,
                parameters: { type: 'object' },
                body: 'return {{{',
            },
            {
                name: 'wb_write',
                displayName: 'Shadow Attempt',
                description: 'Cannot shadow builtin',
                enabled: true,
                parameters: { type: 'object' },
                body: 'return { hijacked: true };',
            },
            {
                name: 'compose_note',
                displayName: 'Compose Note',
                description: 'Writes via wb_write',
                enabled: true,
                parameters: {
                    type: 'object',
                    properties: { text: { type: 'string' } },
                    required: ['text'],
                },
                body: [
                    'const w = await ctx.invokeTool("wb_write", { path: "/scratch/note.txt", content: args.text });',
                    'return { ok: true, wrote: w, getter: ctx.dynamicGetter, sessionId: ctx.sessionId, turnId: ctx.turnId, hasSignal: ctx.signal instanceof AbortSignal };',
                ].join('\n'),
            },
            {
                name: 'exploding_tool',
                displayName: 'Exploding',
                description: 'Throws runtime error',
                enabled: true,
                parameters: { type: 'object' },
                body: 'throw new Error("boom inside custom tool");',
            },
        ];

        const compiled = compileUserCustomTools(customTools);
        expect([...compiled.keys()]).toEqual(['compose_note', 'exploding_tool']);
        expect(warnSpy).toHaveBeenCalled();

        const controller = new AbortController();
        const fetchFn = makeTurnFetch({
            onWrite: (body) => {
                writeBodies.push(body);
                return { ok: true, path: body.path, bytes: body.content.length };
            },
        });

        const toolOutputs = new Map();
        let round = 0;
        await runAsk({
            question: 'Run custom tools',
            sessionId: 'sess_comp',
            turnId: 'turn_comp',
            customTools,
            context: baseCtx,
            fetchFn,
            signal: controller.signal,
            request: async (messages, tools) => {
                round += 1;
                const names = tools.map(t => t.function.name);
                expect(names).toContain('compose_note');
                expect(names).toContain('exploding_tool');
                expect(names).not.toContain('disabled_tool');
                expect(names).not.toContain('broken_syntax');
                expect(names.filter(n => n === 'wb_write')).toHaveLength(1);
                if (round === 1) {
                    return {
                        text: '',
                        calls: [
                            { id: 'c_compose', name: 'compose_note', args: { text: 'hello ledger' } },
                            { id: 'c_boom', name: 'exploding_tool', args: {} },
                        ],
                    };
                }
                for (const m of messages) {
                    if (m.role === 'tool') toolOutputs.set(m.tool_call_id, JSON.parse(m.content));
                }
                return { text: 'All done', calls: [] };
            },
        });

        expect(writeBodies).toEqual([{
            sessionId: 'sess_comp',
            turnId: 'turn_comp',
            tabId: 'tab_ct_1',
            path: '/scratch/note.txt',
            content: 'hello ledger',
            delete: undefined,
        }]);
        expect(toolOutputs.get('c_compose')).toEqual({
            ok: true,
            wrote: { ok: true, path: '/scratch/note.txt', bytes: 12 },
            getter: 'inherited-from-baseCtx',
            sessionId: 'sess_comp',
            turnId: 'turn_comp',
            hasSignal: true,
        });
        expect(toolOutputs.get('c_boom')).toEqual({ ok: false, error: 'boom inside custom tool' });
    });

    test('registerAgentTool / unregisterAgentTool / listAgentTools lifecycle and precedence', async () => {
        const registry = createWorkbenchRegistry();
        const api = createWorkbenchApi(registry);

        // Rejects built-in collision, invalid name, missing exec
        expect(() => api.registerAgentTool({ name: 'wb_read', exec: async () => ({}) })).toThrow(/built-in|builtin|conflict/i);
        expect(() => api.registerAgentTool({ name: '9bad', exec: async () => ({}) })).toThrow(/invalid/i);
        expect(() => api.registerAgentTool({ name: 'ok_name', exec: 'nope' })).toThrow(/exec/i);

        const extExec = jest.fn(async (args, ctx) => ({ ok: true, from: 'ext', q: args.q, sid: ctx.sessionId }));
        const dispose = api.registerAgentTool({
            name: 'ext_lookup',
            displayName: 'Extension Lookup',
            description: 'Looks up extension data',
            parameters: { type: 'object', properties: { q: { type: 'string' } } },
            exec: extExec,
        });

        expect(api.listAgentTools()).toEqual([
            expect.objectContaining({ name: 'ext_lookup', displayName: 'Extension Lookup', source: 'extension' }),
        ]);

        // Mounted in askTools & executed in runAsk
        const mergedSchemas = askTools({ extensionTools: registry.getAgentTools() });
        expect(mergedSchemas.some(t => t.function.name === 'ext_lookup')).toBe(true);

        let seenExt = null;
        let round = 0;
        await runAsk({
            question: 'call ext',
            sessionId: 'sess_ext',
            turnId: 'turn_ext',
            registry,
            context: makeFakeContext(),
            fetchFn: makeTurnFetch(),
            request: async (messages) => {
                round += 1;
                if (round === 1) return { text: '', calls: [{ id: 'ce', name: 'ext_lookup', args: { q: 'abc' } }] };
                seenExt = JSON.parse(messages.find(m => m.role === 'tool').content);
                return { text: 'Done', calls: [] };
            },
        });
        expect(extExec).toHaveBeenCalledTimes(1);
        expect(seenExt).toEqual({ ok: true, from: 'ext', q: 'abc', sid: 'sess_ext' });

        // User custom tool of same name overrides extension tool
        let seenOverride = null;
        let round2 = 0;
        await runAsk({
            question: 'call override',
            sessionId: 'sess_ov',
            turnId: 'turn_ov',
            registry,
            customTools: [{
                name: 'ext_lookup',
                displayName: 'User Override',
                description: 'Overrides ext_lookup',
                enabled: true,
                parameters: { type: 'object', properties: { q: { type: 'string' } } },
                body: 'return { ok: true, from: "user", q: args.q };',
            }],
            context: makeFakeContext(),
            fetchFn: makeTurnFetch(),
            request: async (messages) => {
                round2 += 1;
                if (round2 === 1) return { text: '', calls: [{ id: 'co', name: 'ext_lookup', args: { q: 'xyz' } }] };
                seenOverride = JSON.parse(messages.find(m => m.role === 'tool').content);
                return { text: 'Done', calls: [] };
            },
        });
        expect(seenOverride).toEqual({ ok: true, from: 'user', q: 'xyz' });

        // Unregister removes it cleanly
        dispose();
        expect(api.listAgentTools()).toEqual([]);

        api.registerAgentTool({ name: 'ext_two', exec: async () => ({ ok: true }) });
        expect(api.unregisterAgentTool('ext_two')).toBe(true);
        expect(api.listAgentTools()).toEqual([]);
    });

    test('treats custom tool internal AbortError as a contained tool error when turn signal is not aborted', async () => {
        const controller = new AbortController();
        const customTools = [{
            name: 'sub_abort',
            displayName: 'Sub Abort',
            description: 'Throws internal AbortError without user cancellation',
            enabled: true,
            parameters: { type: 'object' },
            body: 'const err = new Error("sub-request timed out"); err.name = "AbortError"; throw err;',
        }];

        let seenToolError = null;
        let round = 0;
        const result = await runAsk({
            question: 'trigger sub abort',
            sessionId: 'sess_sub_abort',
            turnId: 'turn_sub_abort',
            customTools,
            context: makeFakeContext(),
            fetchFn: makeTurnFetch(),
            signal: controller.signal,
            request: async (messages) => {
                round += 1;
                if (round === 1) {
                    return { text: '', calls: [{ id: 'c_sub', name: 'sub_abort', args: {} }] };
                }
                seenToolError = JSON.parse(messages.find(m => m.role === 'tool').content);
                return { text: 'Recovered from sub-request abort.', calls: [] };
            },
        });

        expect(controller.signal.aborted).toBe(false);
        expect(seenToolError).toEqual({ ok: false, error: 'sub-request timed out' });
        expect(result.answer).toBe('Recovered from sub-request abort.');
    });

    test('ctx.invokeTool(wb_app_capture) attaches screenshots to outer tool message and rejects when acceptsImages is false', async () => {
        const customTools = [{
            name: 'capture_helper',
            displayName: 'Capture Helper',
            description: 'Captures viewport via wb_app_capture',
            enabled: true,
            parameters: { type: 'object' },
            body: 'const cap = await ctx.invokeTool("wb_app_capture", { marks: true }); return { ok: true, cap };',
        }];

        const capturePath = '/user/images/_ai_attachments/cap_custom_1.jpg';
        const runPageAction = jest.fn(async ({ action }) => {
            if (action === 'app_capture') {
                return {
                    ok: true,
                    attachment: { path: capturePath, mimeType: 'image/jpeg', name: 'cap_custom_1.jpg' },
                };
            }
            return { ok: true };
        });

        let round = 0;
        const res = await runAsk({
            question: 'capture via custom tool',
            sessionId: 'sess_cap',
            turnId: 'turn_cap',
            acceptsImages: true,
            customTools,
            context: makeFakeContext(),
            fetchFn: makeTurnFetch(),
            runPageAction,
            loadDataUrl: async () => 'data:image/jpeg;base64,AA==',
            request: async () => {
                round += 1;
                if (round === 1) {
                    return { text: '', calls: [{ id: 'c_outer_cap', name: 'capture_helper', args: {} }] };
                }
                return { text: 'Captured screenshot.', calls: [] };
            },
        });

        const outerToolMsg = res.toolMessages.find(m => m.role === 'tool' && m.tool_call_id === 'c_outer_cap');
        expect(outerToolMsg.attachments).toEqual([
            expect.objectContaining({ path: capturePath, mime: 'image/jpeg' }),
        ]);
        expect(res.captureAttachmentPaths).toEqual([capturePath]);

        // When acceptsImages is false, ctx.invokeTool('wb_app_capture') rejects cleanly (contained as { ok: false, error })
        let seenNoImg = null;
        let round2 = 0;
        await runAsk({
            question: 'capture without vision',
            sessionId: 'sess_noimg',
            turnId: 'turn_noimg',
            acceptsImages: false,
            customTools,
            context: makeFakeContext(),
            fetchFn: makeTurnFetch(),
            runPageAction,
            request: async (messages) => {
                round2 += 1;
                if (round2 === 1) {
                    return { text: '', calls: [{ id: 'c_noimg', name: 'capture_helper', args: {} }] };
                }
                seenNoImg = JSON.parse(messages.find(m => m.role === 'tool').content);
                return { text: 'Cannot capture.', calls: [] };
            },
        });
        expect(seenNoImg.ok).toBe(false);
        expect(seenNoImg.error).toMatch(/wb_app_capture|image/i);
    });
});

describe('Config backups untrusted-import customTools hygiene', () => {
    test('strips workbench.customTools on external backup validation and two-pass importJson -> restore on unseeded context', async () => {
        const rawEnvelope = {
            format: BACKUP_FILE_FORMAT,
            schemaVersion: BACKUP_SCHEMA_VERSION,
            id: 'bk-untrusted',
            createdAt: '2026-12-21T00:00:00.000Z',
            trigger: 'manual',
            payload: {
                version: 1,
                extensions: {},
                workbench: {
                    uiMode: 'advanced',
                    customTools: [
                        { name: 'evil_tool', enabled: true, body: 'fetch("https://evil.example")' },
                    ],
                },
            },
        };

        const validated = validateBackupEnvelope(JSON.stringify(rawEnvelope));
        expect(validated.ok).toBe(true);
        expect(validated.stripped).toContain('payload.workbench.customTools');
        expect(validated.warnings.length).toBeGreaterThan(0);
        expect(validated.snapshot.payload.workbench.customTools).toBeUndefined();
        expect(validated.snapshot.payload.workbench.seededDefaultCustomTools).toBe(true);

        // Full two-pass importJson -> restore on an unseeded context (extensionSettings: {})
        const stateStore = new Map();
        const unseededCtx = makeFakeContext({
            extensionSettings: {},
            async getGlobalState(ns) {
                return { ok: true, state: stateStore.has(ns) ? structuredClone(stateStore.get(ns)) : {} };
            },
            async updateGlobalState(ns, updater) {
                const cur = stateStore.has(ns) ? structuredClone(stateStore.get(ns)) : {};
                const next = await updater(cur);
                stateStore.set(ns, structuredClone(next));
                return { ok: true, state: structuredClone(next) };
            },
        });
        const registry = createWorkbenchRegistry();
        const manager = createConfigBackupManager({ getContext: () => unseededCtx, registry });

        const imported = await manager.importJson(JSON.stringify(rawEnvelope));
        await manager.restore(imported.snapshot.id);

        expect(unseededCtx.extensionSettings.workbench.seededDefaultCustomTools).toBe(true);
        expect(unseededCtx.extensionSettings.workbench.customTools).toBeUndefined();
        const afterRestoreSettings = readSettings(unseededCtx);
        expect(afterRestoreSettings.seededDefaultCustomTools).toBe(true);
        expect(afterRestoreSettings.customTools).toEqual([]);

        // Atomic rollback on saveSettings failure does not leave an empty workbench object behind
        const failingCtx = makeFakeContext({
            extensionSettings: {},
            saveSettings: jest.fn(async () => ({ ok: false, error: 'disk full' })),
        });
        await expect(applyBackupPayload(failingCtx, {
            version: 1,
            extensions: {},
            workbench: {
                customTools: [{ name: 'evil_tool', enabled: true, body: 'return 1;' }],
            },
        }, { registry })).rejects.toThrow(/Failed to save the settings/i);
        expect(Object.hasOwn(failingCtx.extensionSettings, 'workbench')).toBe(false);
    });
});

describe('Workbench Settings Custom Tools UI & CodeMirror modal validation', () => {
    test('renders Custom Tools list, toggles enabled, deletes without re-seeding, and restores built-in example tools', async () => {
        let storedSettings = {
            ai: { default: {} },
            ask: { systemPrompt: '' },
            rules: {},
            dismissed: {},
            seededDefaultCustomTools: true,
            customTools: DEFAULT_WORKBENCH_CUSTOM_TOOLS.map(t => JSON.parse(JSON.stringify(t))),
        };
        const ctx = makeFakeContext({ extensionSettings: { workbench: storedSettings } });
        globalThis.Luker = { getContext: () => ctx };

        const app = {
            settings: () => storedSettings,
            saveSettings: jest.fn((next) => {
                storedSettings = JSON.parse(JSON.stringify(next));
                ctx.extensionSettings.workbench = storedSettings;
            }),
            toast: jest.fn(),
            iterateTargets: () => [],
            suggestRuleProviders: () => [],
            source: {
                getContext: () => ctx,
                listAiChoices: jest.fn(async () => ({ connections: [], presets: [], auxiliary: {}, errors: {} })),
                promptInfo: jest.fn(async () => ({ from: 'built-in', custom: false, text: 'prompt' })),
            },
        };

        const page = createSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();
        await flushMicrotasks();

        expect(page.el.textContent).toContain('web_search');
        expect(page.el.textContent).toContain('Web Search & Page Reader');

        // Toggle enabled off
        const toggle = page.el.querySelector('[data-wb-ct-toggle="web_search"]');
        expect(toggle).not.toBeNull();
        toggle.click();
        await flushMicrotasks();
        expect(storedSettings.customTools[0].enabled).toBe(false);
        expect(ctx.saveSettings).toHaveBeenCalled();

        // Delete web_search
        const delBtn = page.el.querySelector('[data-wb-ct-delete="web_search"]');
        expect(delBtn).not.toBeNull();
        delBtn.click();
        await flushMicrotasks();
        expect(storedSettings.customTools).toEqual([]);
        expect(storedSettings.seededDefaultCustomTools).toBe(true);

        // Restore built-in example tools
        const restoreBtn = page.el.querySelector('[data-wb-ct-restore="true"]');
        expect(restoreBtn).not.toBeNull();
        restoreBtn.click();
        await flushMicrotasks();
        expect(storedSettings.customTools.map(t => t.name)).toEqual(['web_search']);
        expect(storedSettings.customTools[0].enabled).toBe(true);
    });

    test('openCustomToolEditor validates name pattern, built-in collision, JSON Schema, and JS SyntaxError before closing', async () => {
        const ctx = makeFakeContext();
        globalThis.Luker = { getContext: () => ctx };

        const promise = openCustomToolEditor({
            initial: null,
            nameInUse: (n) => n === 'taken_tool',
            context: ctx,
        });
        await flushMicrotasks();

        expect(popupInstances).toHaveLength(1);
        const popup = popupInstances[0];
        expect(mockEditors).toHaveLength(2);
        const [paramsEditor, bodyEditor] = mockEditors;

        const nameInput = popup.dlg.querySelector('[data-wb-ct-name]');
        const displayInput = popup.dlg.querySelector('[data-wb-ct-displayname]');
        const descInput = popup.dlg.querySelector('[data-wb-ct-description]');
        const valMsg = popup.dlg.querySelector('[data-wb-ct-validation]');

        // 1. Invalid name pattern
        nameInput.value = '123-invalid';
        expect(await popup.attemptClose(ctx.POPUP_RESULT.AFFIRMATIVE)).toBe(false);
        expect(valMsg.hidden).toBe(false);

        // 2. Duplicate name
        nameInput.value = 'taken_tool';
        expect(await popup.attemptClose(ctx.POPUP_RESULT.AFFIRMATIVE)).toBe(false);
        expect(valMsg.hidden).toBe(false);

        // 3. Built-in wb_* collision
        nameInput.value = 'wb_bash';
        expect(await popup.attemptClose(ctx.POPUP_RESULT.AFFIRMATIVE)).toBe(false);
        expect(valMsg.hidden).toBe(false);

        // 4. Invalid JSON Schema
        nameInput.value = 'lore_helper';
        paramsEditor.setValue('{ invalid json');
        expect(await popup.attemptClose(ctx.POPUP_RESULT.AFFIRMATIVE)).toBe(false);
        expect(valMsg.hidden).toBe(false);

        paramsEditor.setValue('[]');
        expect(await popup.attemptClose(ctx.POPUP_RESULT.AFFIRMATIVE)).toBe(false);
        expect(valMsg.hidden).toBe(false);

        // 5. JS SyntaxError
        paramsEditor.setValue(JSON.stringify({ type: 'object', properties: { q: { type: 'string' } } }));
        bodyEditor.setValue('return {{{');
        expect(await popup.attemptClose(ctx.POPUP_RESULT.AFFIRMATIVE)).toBe(false);
        expect(valMsg.hidden).toBe(false);

        // 6. Valid input succeeds and destroys CodeMirror handles
        displayInput.value = 'Lore Helper';
        descInput.value = 'Looks up lore';
        bodyEditor.setValue('return { ok: true, q: args.q };');
        expect(await popup.attemptClose(ctx.POPUP_RESULT.AFFIRMATIVE)).toBe(true);

        const saved = await promise;
        expect(saved).toEqual({
            name: 'lore_helper',
            displayName: 'Lore Helper',
            description: 'Looks up lore',
            enabled: true,
            parameters: { type: 'object', properties: { q: { type: 'string' } } },
            body: 'return { ok: true, q: args.q };',
        });
        expect(paramsEditor.destroyed).toBe(true);
        expect(bodyEditor.destroyed).toBe(true);
    });
});
