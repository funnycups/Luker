/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, jest, beforeEach } from '@jest/globals';

import {
    takeAppSnapshot,
    getElementByRef,
    invalidateSnapshotRefs,
} from '../../public/scripts/ai-bridge/app-use/snapshot.js';
import { interactWithApp } from '../../public/scripts/ai-bridge/app-use/interact.js';
import { evaluateInApp } from '../../public/scripts/ai-bridge/app-use/evaluate.js';
import { captureAppScreenshot } from '../../public/scripts/ai-bridge/app-use/capture.js';
import {
    simulatePromptDryRun,
    handleRegexTest,
    handleReadFrontendLogs,
    handleReadWorldInfoTrace,
    handleReadLastBudget,
    handleReadPluginRegex,
} from '../../public/scripts/ai-bridge/app-use/simulate.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function mockVisibleGeometry(root) {
    let top = 10;
    const all = [root, ...root.querySelectorAll('*')];
    for (const el of all) {
        const curTop = top;
        top += 28;
        el.getBoundingClientRect = () => ({
            x: 10,
            y: curTop,
            top: curTop,
            left: 10,
            width: 240,
            height: 24,
            right: 250,
            bottom: curTop + 24,
        });
    }
}

describe('ai-bridge app-use: snapshot', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        invalidateSnapshotRefs();
    });

    test('produces stable s<N>:e<M> refs, puts open dialogs first, masks only password inputs, and applies zero heuristic redaction', () => {
        document.body.innerHTML = `
            <main id="app">
                <button id="send_btn">Send</button>
                <input id="api_key_text" type="text" value="Bearer sk-live-secret-12345 https://example.com/hook?token=abc" />
                <input id="secret_pw" type="password" value="hunter2" />
                <p id="note">Endpoint https://api.internal.local/v1?key=RAW_TOKEN_999</p>
            </main>
            <dialog id="confirm_dlg" open>
                <h2>Confirm Action</h2>
                <button id="dlg_ok">Confirm</button>
            </dialog>
        `;
        mockVisibleGeometry(document.body);

        const snap = takeAppSnapshot({ depth: 6 });
        expect(snap.ok).toBe(true);
        expect(snap.snapshotId).toBe(1);
        expect(snap.nodes.length).toBeGreaterThan(0);

        // Open dialog appears before background main controls
        const dlgIdx = snap.nodes.findIndex((n) => n.id === 'confirm_dlg' || n.role === 'dialog');
        const btnIdx = snap.nodes.findIndex((n) => n.id === 'send_btn');
        expect(dlgIdx).toBeGreaterThanOrEqual(0);
        expect(btnIdx).toBeGreaterThan(dlgIdx);

        // Stable ref format s1:e<M> resolves back to exact element
        const sendNode = snap.nodes.find((n) => n.id === 'send_btn');
        expect(sendNode.ref).toMatch(/^s1:e\d+$/);
        expect(getElementByRef(sendNode.ref)).toBe(document.getElementById('send_btn'));

        // Password input is masked; text input & URLs/tokens are NOT heuristically redacted
        const pwNode = snap.nodes.find((n) => n.id === 'secret_pw');
        expect(pwNode.value).not.toContain('hunter2');
        expect(pwNode.masked).toBe(true);

        const textNode = snap.nodes.find((n) => n.id === 'api_key_text');
        expect(textNode.value).toBe('Bearer sk-live-secret-12345 https://example.com/hook?token=abc');

        const noteNode = snap.nodes.find((n) => n.id === 'note');
        expect(noteNode.name).toContain('https://api.internal.local/v1?key=RAW_TOKEN_999');
    });

    test('supports cursor pagination and same-origin iframe traversal via root ref', () => {
        const items = Array.from({ length: 12 }, (_, i) => `<button id="b_${i}">Button ${i}</button>`).join('');
        document.body.innerHTML = `<div id="wrap">${items}<iframe id="card_frame"></iframe></div>`;
        const iframe = document.getElementById('card_frame');
        const frameDoc = iframe.contentDocument;
        frameDoc.body.innerHTML = '<button id="inner_btn">Inside Frame</button>';
        mockVisibleGeometry(document.body);
        mockVisibleGeometry(frameDoc.body);

        const page1 = takeAppSnapshot({ pageSize: 5 });
        expect(page1.ok).toBe(true);
        expect(page1.nodes).toHaveLength(5);
        expect(page1.nextCursor).toBeTruthy();

        const page2 = takeAppSnapshot({ cursor: page1.nextCursor, pageSize: 5 });
        expect(page2.ok).toBe(true);
        expect(page2.nodes).toHaveLength(5);
        const refs1 = new Set(page1.nodes.map((n) => n.ref));
        expect(page2.nodes.some((n) => refs1.has(n.ref))).toBe(false);

        // Traverse into same-origin iframe using its ref
        const fullSnap = takeAppSnapshot({ pageSize: 50 });
        const frameNode = fullSnap.nodes.find((n) => n.id === 'card_frame');
        expect(frameNode).toBeDefined();

        const innerSnap = takeAppSnapshot({ root: frameNode.ref });
        expect(innerSnap.ok).toBe(true);
        const innerBtn = innerSnap.nodes.find((n) => n.id === 'inner_btn');
        expect(innerBtn).toBeDefined();
        expect(getElementByRef(innerBtn.ref)).toBe(frameDoc.getElementById('inner_btn'));
    });

    test('discovers deeply nested controls at depth 15 by default and skips elements inside display:none ancestors', () => {
        const openDivs = Array.from({ length: 15 }, (_, i) => `<div id="lvl_${i}">`).join('');
        const closeDivs = '</div>'.repeat(15);
        document.body.innerHTML = `
            ${openDivs}<button id="deep_15">Deep Level 15 Button</button>${closeDivs}
            <div id="closed_drawer" style="display: none;">
                <button id="hidden_drawer_btn">Hidden Drawer Action</button>
                <dialog id="hidden_dialog" open>
                    <button id="hidden_dialog_btn">Hidden Dialog Action</button>
                </dialog>
            </div>
        `;
        mockVisibleGeometry(document.body);

        const defaultSnap = takeAppSnapshot();
        expect(defaultSnap.ok).toBe(true);
        expect(defaultSnap.nodes.some((n) => n.id === 'deep_15')).toBe(true);
        expect(defaultSnap.nodes.some((n) => n.id === 'hidden_drawer_btn')).toBe(false);
        expect(defaultSnap.nodes.some((n) => n.id === 'hidden_dialog')).toBe(false);
        expect(defaultSnap.nodes.some((n) => n.id === 'hidden_dialog_btn')).toBe(false);

        const shallowSnap = takeAppSnapshot({ depth: 3 });
        expect(shallowSnap.ok).toBe(true);
        expect(shallowSnap.nodes.some((n) => n.id === 'deep_15')).toBe(false);
    });
});

describe('ai-bridge app-use: interact', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        invalidateSnapshotRefs();
    });

    test('executes click, fill, select, set_checked, scroll and guards data-luker-ai-ignore-interact', async () => {
        document.body.innerHTML = `
            <div id="controls">
                <button id="act_btn">Click me</button>
                <input id="txt" type="text" value="" />
                <select id="sel">
                    <option value="a">Alpha</option>
                    <option value="b">Beta</option>
                </select>
                <input id="chk" type="checkbox" />
                <div id="scroller" style="overflow:auto;height:100px;">Content</div>
            </div>
            <div id="wb_chat" data-luker-ai-ignore-interact="true">
                <button id="self_btn">Workbench Self Button</button>
            </div>
        `;
        mockVisibleGeometry(document.body);
        const scroller = document.getElementById('scroller');
        scroller.scrollTop = 0;
        scroller.scrollBy = ({ top = 0, left = 0 }) => {
            scroller.scrollTop += top;
            scroller.scrollLeft += left;
        };

        let clicked = 0;
        document.getElementById('act_btn').addEventListener('click', () => { clicked++; });

        const snap = takeAppSnapshot({ pageSize: 50 });
        const refOf = (id) => snap.nodes.find((n) => n.id === id)?.ref;

        const clickRes = await interactWithApp({ action: 'click', ref: refOf('act_btn') });
        expect(clickRes.ok).toBe(true);
        expect(clicked).toBe(1);

        const fillRes = await interactWithApp({ action: 'fill', ref: refOf('txt'), value: 'Hello Luker' });
        expect(fillRes.ok).toBe(true);
        expect(document.getElementById('txt').value).toBe('Hello Luker');

        const selRes = await interactWithApp({ action: 'select', ref: refOf('sel'), value: 'b' });
        expect(selRes.ok).toBe(true);
        expect(document.getElementById('sel').value).toBe('b');

        const chkRes = await interactWithApp({ action: 'set_checked', ref: refOf('chk'), checked: true });
        expect(chkRes.ok).toBe(true);
        expect(document.getElementById('chk').checked).toBe(true);

        const scrollRes = await interactWithApp({ action: 'scroll', selector: '#scroller', direction: 'down' });
        expect(scrollRes.ok).toBe(true);
        expect(scroller.scrollTop).toBeGreaterThan(0);

        // Guard prevents BOTH ref-based and selector-based clicks inside data-luker-ai-ignore-interact="true"
        let selfClicked = 0;
        document.getElementById('self_btn').addEventListener('click', () => { selfClicked++; });
        const selfRes = await interactWithApp({ action: 'click', ref: refOf('self_btn') });
        expect(selfRes.ok).toBe(false);
        expect(selfRes.code).toBe('interact_ignored');
        expect(selfClicked).toBe(0);

        const selBlockedRes = await interactWithApp({ action: 'click', selector: '#self_btn' });
        expect(selBlockedRes.ok).toBe(false);
        expect(selBlockedRes.code).toBe('interact_ignored');
        expect(selfClicked).toBe(0);

        // Only explicit allowIgnored: true may bypass the protected region guard
        const explicitAllowRes = await interactWithApp({ action: 'click', selector: '#self_btn', allowIgnored: true });
        expect(explicitAllowRes.ok).toBe(true);
        expect(selfClicked).toBe(1);
    });

    test('rejects hidden controls in display:none ancestors and occluded controls behind foreground modals', async () => {
        document.body.innerHTML = `
            <div id="closed_drawer" style="display: none;">
                <button id="drawer_btn">Hidden Button</button>
            </div>
            <div id="visible_area">
                <button id="behind_btn">Behind Modal</button>
                <div id="modal_cover">Modal Cover</div>
            </div>
        `;
        mockVisibleGeometry(document.body);

        let hiddenClicked = 0;
        document.getElementById('drawer_btn').addEventListener('click', () => { hiddenClicked++; });
        const hiddenRes = await interactWithApp({ action: 'click', selector: '#drawer_btn' });
        expect(hiddenRes.ok).toBe(false);
        expect(hiddenRes.code).toBe('not_visible');
        expect(hiddenClicked).toBe(0);

        const origElementFromPoint = document.elementFromPoint;
        document.elementFromPoint = () => document.getElementById('modal_cover');
        try {
            let behindClicked = 0;
            document.getElementById('behind_btn').addEventListener('click', () => { behindClicked++; });
            const occludedRes = await interactWithApp({ action: 'click', selector: '#behind_btn' });
            expect(occludedRes.ok).toBe(false);
            expect(occludedRes.code).toBe('occluded');
            expect(behindClicked).toBe(0);
        } finally {
            document.elementFromPoint = origElementFromPoint;
        }
    });
});

describe('ai-bridge app-use: evaluate', () => {
    beforeEach(() => {
        document.body.innerHTML = '<button id="e_btn">Go</button>';
        mockVisibleGeometry(document.body);
        invalidateSnapshotRefs();
    });

    test('runs AsyncFunction in page scope, invalidates prior snapshot refs, and rejects non-JSON results explicitly', async () => {
        const snap = takeAppSnapshot();
        const btnRef = snap.nodes.find((n) => n.id === 'e_btn').ref;
        expect(getElementByRef(btnRef)).toBe(document.getElementById('e_btn'));

        const res = await evaluateInApp({
            code: 'const label = await Promise.resolve(document.getElementById("e_btn").textContent); return { label, sum: 2 + 3 };',
        });
        expect(res.ok).toBe(true);
        expect(res.result).toEqual({ label: 'Go', sum: 5 });
        // Prior snapshot refs are invalidated after evaluate mutates/runs arbitrary page code
        expect(getElementByRef(btnRef)).toBeNull();

        const circularRes = await evaluateInApp({
            code: 'const a = {}; a.self = a; return a;',
        });
        expect(circularRes.ok).toBe(false);
        expect(circularRes.code).toBe('non_serializable');
        expect(circularRes.error).toMatch(/JSON/i);
    });
});

describe('ai-bridge app-use: capture', () => {
    beforeEach(() => {
        document.body.innerHTML = '<div id="box"><button id="cap_btn">Save</button><iframe id="xorigin" src="https://other.example/embed"></iframe></div>';
        document.getElementById('box').getBoundingClientRect = () => ({
            x: 10, y: 10, top: 10, left: 10, width: 320, height: 180, right: 330, bottom: 190,
        });
        document.getElementById('cap_btn').getBoundingClientRect = () => ({
            x: 20, y: 20, top: 20, left: 20, width: 100, height: 32, right: 120, bottom: 52,
        });
        const frame = document.getElementById('xorigin');
        frame.getBoundingClientRect = () => ({
            x: 20, y: 64, top: 64, left: 20, width: 200, height: 80, right: 220, bottom: 144,
        });
        Object.defineProperty(frame, 'contentDocument', {
            configurable: true,
            get() { return null; },
        });
        invalidateSnapshotRefs();
    });

    test('rasterizes DOM to capped 1280px JPEG canvas, gray-masks cross-origin frames, uploads attachment, and has zero import.meta.url', async () => {
        const fakeCtx = {
            save: jest.fn(),
            restore: jest.fn(),
            fillRect: jest.fn(),
            strokeRect: jest.fn(),
            fillText: jest.fn(),
            measureText: jest.fn((txt) => ({ width: String(txt).length * 7 })),
            drawImage: jest.fn(),
            beginPath: jest.fn(),
            rect: jest.fn(),
            clip: jest.fn(),
            scale: jest.fn(),
            translate: jest.fn(),
        };
        const createCanvas = jest.fn((w, h) => ({
            width: w,
            height: h,
            getContext: () => fakeCtx,
            toBlob(cb, mimeType, quality) {
                expect(mimeType).toBe('image/jpeg');
                expect(quality).toBe(0.85);
                cb(new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: 'image/jpeg' }));
            },
        }));
        const uploadAttachments = jest.fn(async (_ctx, files) => {
            expect(files).toHaveLength(1);
            return [{ path: '/user/images/_ai_attachments/capture-1.jpg', mime: 'image/jpeg', name: files[0].name }];
        });

        takeAppSnapshot();
        const res = await captureAppScreenshot(
            { selector: '#box', marks: true },
            { createCanvas, uploadAttachments, context: {} },
        );

        expect(res.ok).toBe(true);
        expect(res.width).toBeGreaterThan(0);
        expect(res.width).toBeLessThanOrEqual(1280);
        expect(res.height).toBeGreaterThan(0);
        expect(res.height).toBeLessThanOrEqual(1280);
        expect(res.attachment).toEqual({
            path: '/user/images/_ai_attachments/capture-1.jpg',
            mimeType: 'image/jpeg',
            name: expect.stringMatching(/\.jpe?g$/),
        });
        expect(res.summary).toContain('ref marks');
        expect(res.summary).toContain('masked regions');
        expect(fakeCtx.strokeRect).toHaveBeenCalled();
        expect(fakeCtx.fillText).toHaveBeenCalledWith('Cross-origin frame', expect.any(Number), expect.any(Number));

        const captureSource = fs.readFileSync(
            path.join(REPO_ROOT, 'public/scripts/ai-bridge/app-use/capture.js'),
            'utf8',
        );
        expect(captureSource).not.toContain('import.meta.url');
    });
});

describe('ai-bridge app-use: prompt_simulate', () => {
    test('rejects when generation is in flight or when no chat is open, and returns messages/breakdown/trace otherwise', async () => {
        const busy = await simulatePromptDryRun(
            { user_message: 'Hello' },
            { isGenerationInFlight: () => true, getContext: () => ({ chat: [{}], characterId: 0 }) },
        );
        expect(busy).toMatchObject({ ok: false, code: 'generation_in_flight' });

        const noChat = await simulatePromptDryRun(
            { user_message: 'Hello' },
            { isGenerationInFlight: () => false, getContext: () => ({ chat: [], characterId: undefined, groupId: null }) },
        );
        expect(noChat).toMatchObject({ ok: false, code: 'no_active_chat' });

        // Path A: real ctx.generate('normal', {}, true) dry-run hook lifecycle
        const listeners = new Map();
        const eventSource = {
            on(ev, fn) {
                if (!listeners.has(ev)) listeners.set(ev, new Set());
                listeners.get(ev).add(fn);
            },
            makeFirst(ev, fn) {
                const existing = [...(listeners.get(ev) || [])];
                listeners.set(ev, new Set([fn, ...existing]));
            },
            off(ev, fn) {
                listeners.get(ev)?.delete(fn);
            },
            async emit(ev, ...args) {
                for (const fn of [...(listeners.get(ev) || [])]) {
                    await fn(...args);
                }
            },
        };
        const liveChat = [{ name: 'Alice', is_user: false, mes: 'Hi there.' }];
        const dryRunGenerate = jest.fn(async (type, _opts, dryRun) => {
            expect(type).toBe('normal');
            expect(dryRun).toBe(true);
            const ctxPayload = { dryRun: true, coreChat: liveChat.slice(), maxContext: 8192 };
            await eventSource.emit('generation_context_ready', ctxPayload);
            const assembled = [
                { role: 'system', content: 'System prompt' },
                ...ctxPayload.coreChat.map((m) => ({ role: m.is_user ? 'user' : 'assistant', content: m.mes })),
            ];
            await eventSource.emit('chat_completion_prompt_ready', { chat: assembled, dryRun: true });
            await eventSource.emit('generate_after_data', { prompt: assembled }, true);
        });

        const dryRunRes = await simulatePromptDryRun(
            { user_message: 'Test prompt via generate' },
            {
                isGenerationInFlight: () => false,
                getContext: () => ({
                    characterId: 0,
                    characters: [{ name: 'Alice', avatar: 'Alice.png' }],
                    chat: liveChat,
                    name1: 'User',
                    name2: 'Alice',
                    maxContext: 8192,
                    generate: dryRunGenerate,
                    eventSource,
                    eventTypes: {
                        GENERATION_CONTEXT_READY: 'generation_context_ready',
                        CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
                        GENERATE_AFTER_DATA: 'generate_after_data',
                    },
                    promptManager: { tokenHandler: { counts: { main: 12, chatHistory: 20, worldInfoBefore: 8 } } },
                    chatWorldInfo: {
                        getActivationTrace: async () => ({
                            scopeKey: 'chat-1',
                            entries: [{ world: 'Lore', uid: 1, recentDryRunScans: [{ activated: true }] }],
                        }),
                    },
                }),
            },
        );

        expect(dryRunGenerate).toHaveBeenCalledTimes(1);
        // Live ctx.chat must never be mutated by dry-run user_message
        expect(liveChat).toHaveLength(1);
        // All temporary listeners must be detached after completion
        expect(listeners.get('generation_context_ready')?.size || 0).toBe(0);
        expect(listeners.get('chat_completion_prompt_ready')?.size || 0).toBe(0);
        expect(listeners.get('generate_after_data')?.size || 0).toBe(0);
        expect(dryRunRes.ok).toBe(true);
        expect(dryRunRes.messages).toEqual([
            { role: 'system', content: 'System prompt' },
            { role: 'assistant', content: 'Hi there.' },
            { role: 'user', content: 'Test prompt via generate' },
        ]);
        expect(dryRunRes.breakdown).toMatchObject({ main: 12, chatHistory: 20, worldInfoBefore: 8 });
        expect(dryRunRes.activation.entries).toHaveLength(1);

        // Path B: direct OpenAI assembly formats raw ST floors via formatOpenAIChatMessages
        // and parses string mesExamples + persona / charDepthPrompt / worldInfoDepth
        let receivedPrepareArgs = null;
        const okRes = await simulatePromptDryRun(
            { user_message: 'Direct user message' },
            {
                isGenerationInFlight: () => false,
                getContext: () => ({
                    characterId: 0,
                    characters: [{ name: 'Alice', avatar: 'Alice.png' }],
                    chat: [{ name: 'Alice', is_user: false, mes: 'Floor zero reply.' }],
                    name1: 'Hero',
                    name2: 'Alice',
                    maxContext: 8192,
                    extensionPrompts: {},
                    getCharacterCardFields: () => ({
                        description: 'Desc',
                        personality: 'Kind',
                        scenario: 'Tavern',
                        persona: 'Hero persona text',
                        charDepthPrompt: 'Depth guidance',
                        mesExamples: '<START>\n{{user}}: Hello\n{{char}}: Welcome!',
                        system: '',
                        jailbreak: '',
                    }),
                    simulateWorldInfoActivation: async () => ({
                        worldInfoBeforeEntries: ['Lore before'],
                        worldInfoAfterEntries: [],
                        worldInfoDepth: [{ depth: 2, role: 0, entries: ['Depth lore entry'] }],
                        worldInfoExamples: [],
                        anBefore: [],
                        anAfter: [],
                    }),
                    chatWorldInfo: {
                        getActivationTrace: async () => ({
                            scopeKey: 'chat-1',
                            entries: [{ world: 'Lore', uid: 1, recentDryRunScans: [{ activated: true }] }],
                        }),
                    },
                }),
                prepareOpenAIMessages: async (args, dryRun) => {
                    expect(dryRun).toBe(true);
                    receivedPrepareArgs = args;
                    const orderedChat = args.messages.slice().reverse().map((m) => ({
                        role: m.role,
                        content: m.content,
                    }));
                    return [
                        [{ role: 'system', content: 'System prompt' }, ...orderedChat],
                        { main: 12, chatHistory: 20, worldInfoBefore: 8 },
                    ];
                },
            },
        );

        expect(okRes.ok).toBe(true);
        expect(receivedPrepareArgs.messages.every((m) => m.role === 'user' || m.role === 'assistant')).toBe(true);
        expect(okRes.messages).toEqual([
            { role: 'system', content: 'System prompt' },
            { role: 'assistant', content: 'Floor zero reply.' },
            { role: 'user', content: 'Direct user message' },
        ]);
        expect(receivedPrepareArgs.messageExamples).toHaveLength(1);
        expect(receivedPrepareArgs.messageExamples[0]).toEqual([
            { role: 'user', name: 'Hero', content: 'Hello' },
            { role: 'assistant', name: 'Alice', content: 'Welcome!' },
        ]);
        expect(receivedPrepareArgs.extensionPrompts.persona?.value).toBe('Hero persona text');
        expect(receivedPrepareArgs.extensionPrompts.char_depth_prompt?.value).toBe('Depth guidance');
        expect(Object.values(receivedPrepareArgs.extensionPrompts).some((e) => e?.value === 'Depth lore entry')).toBe(true);
    });

    test('dispatches regex_test, read_frontend_logs, read_world_info_trace, read_last_budget, and read_plugin_regex', async () => {
        const mockCtx = {
            chat: [{ mes: 'floor zero text' }],
            regex: {
                SCRIPT_TYPES: { GLOBAL: 0, SCOPED: 1, PRESET: 2 },
                getScriptsByType: () => [],
                getScripts: () => [
                    { id: 'rt-1', scriptName: 'Runtime Rule', __runtime_owner: 'memory-graph', findRegex: '/a/g', replaceString: 'b', placement: [2] },
                    { id: 'gl-1', scriptName: 'Global Rule', findRegex: '/c/g', replaceString: 'd', placement: [2] },
                ],
                getPluginLanes: () => ['request'],
                testScript: jest.fn(async ({ script, sampleText }) => ({
                    ok: true,
                    status: 'ok',
                    matched: true,
                    output: `${script.findRegex}:${sampleText}`,
                    preparedFindRegex: script.findRegex,
                    elapsedMs: 0.4,
                    error: null,
                })),
            },
            getFrontendLogsSnapshot: () => ({
                entries: [
                    { timestamp: 1, level: 'log', source: 'app', message: 'boot ok' },
                    { timestamp: 2, level: 'error', source: 'net', message: 'ws error' },
                ],
            }),
            chatWorldInfo: {
                getActivationTrace: async () => ({ scopeKey: 's1', entries: [{ world: 'W', uid: 7 }] }),
            },
            getLastItemizedPromptParams: async () => ({
                this_main_api: 'openai',
                finalPromptTokens: 500,
                thisPrompt_max_context: 8192,
                oaiPromptTokens: 200,
                charDescriptionTokens: 50,
                worldInfoStringTokens: 100,
                ActualChatHistoryTokens: 200,
            }),
        };

        const rx = await handleRegexTest({ find_regex: '/floor/g', replace_string: 'FLR', floor_index: 0 }, { getContext: () => mockCtx });
        expect(rx.ok).toBe(true);
        expect(mockCtx.regex.testScript).toHaveBeenCalledWith(expect.objectContaining({ sampleText: 'floor zero text' }));

        const logs = await handleReadFrontendLogs({ level: 'error' }, { getContext: () => mockCtx });
        expect(logs.ok).toBe(true);
        expect(logs.entries).toHaveLength(1);
        expect(logs.entries[0].message).toBe('ws error');

        const trace = await handleReadWorldInfoTrace({}, { getContext: () => mockCtx });
        expect(trace).toEqual({ ok: true, scopeKey: 's1', entries: [{ world: 'W', uid: 7 }] });

        const budget = await handleReadLastBudget({}, { getContext: () => mockCtx });
        expect(budget.ok).toBe(true);
        expect(budget.available).toBe(true);
        expect(budget.budget.total).toBe(500);
        expect(budget.budget.max).toBe(8192);

        const pluginRx = await handleReadPluginRegex({}, { getContext: () => mockCtx });
        expect(pluginRx.ok).toBe(true);
        expect(pluginRx.scripts).toHaveLength(1);
        expect(pluginRx.scripts[0].owner).toBe('memory-graph');

        // handleRegexTest with scope: 'plugin' resolves runtime plugin scripts by id
        const pluginTest = await handleRegexTest(
            { scope: 'plugin', script_id: 'rt-1', sample_text: 'aaa' },
            { getContext: () => mockCtx },
        );
        expect(pluginTest.ok).toBe(true);
        expect(mockCtx.regex.testScript).toHaveBeenCalledWith(
            expect.objectContaining({
                script: expect.objectContaining({ id: 'rt-1', __runtime_owner: 'memory-graph' }),
                sampleText: 'aaa',
            }),
        );
    });
});
