/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest, beforeAll, beforeEach, afterEach } from '@jest/globals';

globalThis.structuredClone ??= value => JSON.parse(JSON.stringify(value));

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

const openedPopups = [];

class MockPopup {
    constructor(content, type, inputValue, options = {}) {
        this.content = content;
        this.type = type;
        this.inputValue = inputValue;
        this.options = options;
        this.onClose = options?.onClose ?? null;
        this.el = null;
        openedPopups.push(this);
    }

    show() {
        this.el = document.createElement('div');
        this.el.className = 'mock-popup';
        this.el.innerHTML = String(this.content || '');
        document.body.appendChild(this.el);
    }

    async complete() {
        if (typeof this.onClose === 'function') {
            await this.onClose(this);
        }
        this.el?.remove();
        this.el = null;
        return 1;
    }
}

const testUi = {
    Popup: MockPopup,
    POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4, CROP: 5 },
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null },
    callGenericPopup: jest.fn(async () => 'edited prompt'),
};
const deleteMediaFromServerStub = jest.fn(async () => true);

let createIllustrationActions;
let collectChatIllustrations;
let createImageService;
let GenerationQueue;
let buildImageTag;
let createIllustrationRecord;
let appendIllustrationRecords;
let createImageActivity;

function installDomJquery() {
    function wrap(elements) {
        const list = elements.filter(Boolean);
        return {
            length: list.length,
            0: list[0],
            on(eventName, selectorOrHandler, maybeHandler) {
                const isDelegated = typeof selectorOrHandler === 'string';
                const handler = isDelegated ? maybeHandler : selectorOrHandler;
                for (const el of list) {
                    el.addEventListener(eventName, event => {
                        if (!isDelegated) {
                            handler.call(el, event);
                            return;
                        }
                        const matched = event.target?.closest?.(selectorOrHandler);
                        if (matched && el.contains(matched)) {
                            handler.call(matched, event);
                        }
                    });
                }
                return this;
            },
            find(selector) {
                const found = [];
                for (const el of list) {
                    found.push(...el.querySelectorAll(selector));
                }
                return wrap(found);
            },
            attr(name) {
                return list[0]?.getAttribute?.(name) ?? undefined;
            },
            prop(name) {
                return list[0]?.[name];
            },
        };
    }
    const jq = selectorOrEl => {
        if (typeof selectorOrEl === 'string') {
            return wrap([...document.querySelectorAll(selectorOrEl)]);
        }
        if (selectorOrEl instanceof Element || selectorOrEl === document) {
            return wrap([selectorOrEl]);
        }
        return wrap([]);
    };
    globalThis.$ = jq;
    globalThis.jQuery = jq;
}

function tTag(strings, ...values) {
    return strings.reduce((out, str, idx) => out + str + (values[idx] ?? ''), '');
}

beforeAll(async () => {
    if (!globalThis.matchMedia) {
        globalThis.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
    }
    if (!globalThis.CSS) globalThis.CSS = {};
    if (typeof globalThis.CSS.escape !== 'function') {
        globalThis.CSS.escape = v => String(v).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, c => `\\${c}`);
    }
    installDomJquery();
    ({ createImageActivity } = await import('../public/scripts/extensions/stable-diffusion/activity.js'));
    ({ createIllustrationActions, collectChatIllustrations } = await import('../public/scripts/extensions/stable-diffusion/illustration/actions-core.js'));
    ({ createImageService } = await import('../public/scripts/extensions/stable-diffusion/illustration/image-service.js'));
    ({ GenerationQueue } = await import('../public/scripts/extensions/stable-diffusion/illustration/queue.js'));
    ({ buildImageTag } = await import('../public/scripts/extensions/stable-diffusion/illustration/message.js'));
    ({ createIllustrationRecord, appendIllustrationRecords } = await import('../public/scripts/extensions/stable-diffusion/illustration/records.js'));
});

const activitiesToCleanup = [];

beforeEach(() => {
    document.body.innerHTML = '';
    openedPopups.length = 0;
});

afterEach(async () => {
    while (openedPopups.length > 0) {
        const popup = openedPopups.pop();
        if (popup?.el) {
            await popup.complete();
        }
    }
    while (activitiesToCleanup.length > 0) {
        activitiesToCleanup.pop().destroy();
    }
});

function buildTwoImageFixture({ maxConcurrent = 2, supportsSourceImage = false } = {}) {
    const recA = createIllustrationRecord({
        id: 'ill_A',
        prompt: 'harbor lantern at dusk',
        imageUrl: '/user/images/a1.png',
        anchorAfter: 'First',
        anchorBefore: 'Second',
    });
    const recB = createIllustrationRecord({
        id: 'ill_B',
        prompt: 'moonlit pier in fog',
        imageUrl: '/user/images/b1.png',
        anchorAfter: 'Second',
        anchorBefore: 'Third',
    });
    const tagA = buildImageTag({ id: recA.id, imageUrl: recA.imageUrl, prompt: recA.prompt, width: 100 });
    const tagB = buildImageTag({ id: recB.id, imageUrl: recB.imageUrl, prompt: recB.prompt, width: 100 });
    const mes = `First ${tagA} Second ${tagB} Third`;
    const message = {
        name: 'Narrator',
        is_user: false,
        is_system: false,
        send_date: 1,
        original_avatar: 'n.png',
        mes,
        swipe_id: 0,
        swipes: [mes],
        swipe_info: [{ extra: { illustrations: [recA, recB] } }],
        extra: { illustrations: [recA, recB] },
    };

    const chatEl = document.createElement('div');
    chatEl.id = 'chat';
    chatEl.innerHTML = `<div class="mes" mesid="0"><div class="mes_text">${mes}</div></div>`;
    document.body.appendChild(chatEl);

    const context = {
        chatId: 'chat-actions-fix',
        chat: [message],
        extensionSettings: { sd: { img2img_enabled: supportsSourceImage } },
        updateMessageBlock: jest.fn((id, msg) => {
            const textEl = chatEl.querySelector(`.mes[mesid="${id}"] .mes_text`);
            if (textEl) textEl.innerHTML = msg.mes;
        }),
        saveChat: jest.fn(async () => {}),
        eventSource: { emit: jest.fn(async () => {}) },
        eventTypes: { MESSAGE_EDITED: 'MESSAGE_EDITED', MESSAGE_UPDATED: 'MESSAGE_UPDATED' },
    };

    const calls = [];
    const getCapabilitiesAsync = jest.fn(async () => {
        throw new Error('Async getCapabilities must not be called on click');
    });
    const getCapabilitiesSnapshot = jest.fn(() => ({
        supportsCharacterReference: false,
        supportsStyleReference: false,
        supportsSourceImage,
    }));

    const bridge = {
        getAvailableLoras: async () => ({ names: [], includeWeight: false }),
        getCapabilities: getCapabilitiesAsync,
        getCapabilitiesSnapshot,
        generateImage: jest.fn((prompt, opts) => {
            const gate = deferred();
            const call = { prompt, opts, gate, aborted: false };
            calls.push(call);
            opts?.signal?.addEventListener('abort', () => {
                call.aborted = true;
                const err = new Error('Aborted');
                err.name = 'AbortError';
                gate.reject(err);
            }, { once: true });
            return gate.promise;
        }),
    };

    const queue = new GenerationQueue({ maxConcurrent, minInterval: 0 });
    const imageService = createImageService({ bridge, queue, context });
    const activity = createImageActivity({ translate: text => String(text), getChatKey: () => 'chat-actions-fix' });
    activitiesToCleanup.push(activity);
    const notifyErrors = [];
    const toasts = [];
    const actions = createIllustrationActions({
        context,
        pipeline: { cancelForMessage: jest.fn() },
        imageService,
        settings: { imageDisplayWidth: 100 },
        ensureSwipes: () => {},
        toast: (msg, type) => toasts.push({ msg, type }),
        notifyError: msg => notifyErrors.push(String(msg)),
        beginActivityJob: options => activity.beginJob(options),
        t: tTag,
        ui: testUi,
        deleteMediaFromServer: deleteMediaFromServerStub,
    });

    return {
        message,
        chatEl,
        context,
        bridge,
        imageService,
        activity,
        actions,
        calls,
        notifyErrors,
        toasts,
        getCapabilitiesAsync,
        getCapabilitiesSnapshot,
        pillEl: () => document.getElementById('luker-sd-run-panel-pill'),
    };
}

describe('Illustration action popup, activity pill progress, and concurrent regeneration', () => {
    test('clicking an illustration opens the popup synchronously from local capabilities without calling async getCapabilities', () => {
        const fx = buildTwoImageFixture({ supportsSourceImage: true });
        const imgA = fx.chatEl.querySelector('[data-illustration-id="ill_A"]');

        // Must show synchronously in the same turn, before any microtask resolves.
        const shown = fx.actions.handleClick(imgA);
        expect(shown).toBe(true);
        expect(document.getElementById('sd_illustration_actions')).not.toBeNull();
        expect(document.getElementById('sd_illustration_action_edit_from_image')).not.toBeNull();
        expect(fx.getCapabilitiesSnapshot).toHaveBeenCalledTimes(1);
        expect(fx.getCapabilitiesAsync).not.toHaveBeenCalled();
    });

    test('regenerating an illustration drives the real image activity pill and run panel through prompt, image, retry, and completion', async () => {
        const fx = buildTwoImageFixture();
        const imgA = fx.chatEl.querySelector('[data-illustration-id="ill_A"]');

        fx.actions.handleClick(imgA);
        document.getElementById('sd_illustration_action_regenerate').click();
        await new Promise(r => setTimeout(r, 20));

        expect(fx.calls).toHaveLength(1);
        const pill = fx.pillEl();
        expect(pill).not.toBeNull();
        expect(pill.hidden).toBe(false);
        expect(pill.querySelector('.activity-pill-label').textContent.trim().length).toBeGreaterThan(0);
        expect(pill.dataset.tone).toBe('running');

        const runningRun = fx.activity.store.getCurrentRun();
        expect(runningRun.rounds).toHaveLength(1);
        expect(runningRun.rounds[0].label).toContain('#1');
        expect(runningRun.rounds[0].sections.map(s => [s.kind, s.status])).toEqual([
            ['prompt', 'done'],
            ['image', 'running'],
        ]);

        // Retry callback updates the real capsule text
        fx.calls[0].opts.onRetry?.(1, 3);
        expect(pill.querySelector('.activity-pill-label').textContent).toContain('1/3');
        expect(pill.dataset.tone).toBe('attention');

        fx.calls[0].gate.resolve('/user/images/a2.png');
        await new Promise(r => setTimeout(r, 20));

        const finishedRun = fx.activity.store.getCurrentRun();
        expect(finishedRun.status).toBe('committed');
        expect(finishedRun.rounds[0].status).toBe('done');
        const imgSection = finishedRun.rounds[0].sections.find(s => s.kind === 'image');
        expect(imgSection.status).toBe('done');
        expect(imgSection.meta).toEqual({ imageUrl: '/user/images/a2.png' });
        expect(pill.hidden).toBe(true);
        expect(fx.notifyErrors).toEqual([]);
    });

    test('stopping from the activity panel aborts active and queued regenerations cleanly without error notifications', async () => {
        const fx = buildTwoImageFixture({ maxConcurrent: 1 });
        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_A"]'));
        document.getElementById('sd_illustration_action_regenerate').click();
        await new Promise(r => setTimeout(r, 20));

        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_B"]'));
        document.getElementById('sd_illustration_action_regenerate').click();
        await new Promise(r => setTimeout(r, 20));

        const pill = fx.pillEl();
        expect(pill).not.toBeNull();
        expect(pill.hidden).toBe(false);
        expect(pill.querySelector('.activity-pill-label').textContent).toContain('· 2');

        fx.activity.abortAll();
        await new Promise(r => setTimeout(r, 20));

        expect(fx.calls).toHaveLength(1);
        expect(fx.calls[0].aborted).toBe(true);
        expect(fx.activity.store.getCurrentRun().status).toBe('aborted');
        expect(pill.hidden).toBe(true);
        expect(fx.notifyErrors).toEqual([]);
    });

    test('regenerating a second image in the same message does not interrupt the first and both write back cleanly', async () => {
        const fx = buildTwoImageFixture({ maxConcurrent: 2 });

        // Start regenerating ill_A
        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_A"]'));
        document.getElementById('sd_illustration_action_regenerate').click();
        await new Promise(r => setTimeout(r, 20));

        // Start regenerating ill_B in the SAME message while ill_A is still running
        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_B"]'));
        document.getElementById('sd_illustration_action_regenerate').click();
        await new Promise(r => setTimeout(r, 20));

        expect(fx.calls).toHaveLength(2);
        expect(fx.calls[0].aborted).toBe(false);
        expect(fx.calls[1].aborted).toBe(false);
        const pill = fx.pillEl();
        expect(pill.hidden).toBe(false);
        expect(pill.querySelector('.activity-pill-label').textContent).toContain('· 2');

        // Finish ill_A first, then ill_B
        fx.calls[0].gate.resolve('/user/images/a2.png');
        await new Promise(r => setTimeout(r, 20));

        expect(fx.message.mes).toContain('src="/user/images/a2.png"');
        expect(fx.message.mes).toContain('data-illustration-id="ill_B"');
        expect(pill.hidden).toBe(false);
        expect(pill.querySelector('.activity-pill-label').textContent).not.toContain('· 2');
        expect(pill.querySelector('.activity-pill-label').textContent.trim().length).toBeGreaterThan(0);

        fx.calls[1].gate.resolve('/user/images/b2.png');
        await new Promise(r => setTimeout(r, 20));

        expect(fx.message.mes).toContain('src="/user/images/a2.png"');
        expect(fx.message.mes).toContain('src="/user/images/b2.png"');
        expect(fx.message.mes).not.toContain('data-illustration-id="ill_A"');
        expect(fx.message.mes).not.toContain('data-illustration-id="ill_B"');
        expect(fx.message.extra.illustrations).toHaveLength(4);
        expect(fx.message.swipes[0]).toBe(fx.message.mes);
        expect(fx.notifyErrors).toEqual([]);
        expect(fx.activity.store.getCurrentRun().status).toBe('committed');
        expect(pill.hidden).toBe(true);
    });

    test('re-regenerating the same illustration cancels only its own older run without interrupting sibling images', async () => {
        const fx = buildTwoImageFixture({ maxConcurrent: 3 });

        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_A"]'));
        document.getElementById('sd_illustration_action_regenerate').click();
        await new Promise(r => setTimeout(r, 20));

        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_B"]'));
        document.getElementById('sd_illustration_action_regenerate').click();
        await new Promise(r => setTimeout(r, 20));

        // Re-trigger ill_A again
        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_A"]'));
        document.getElementById('sd_illustration_action_regenerate').click();
        await new Promise(r => setTimeout(r, 20));

        expect(fx.calls).toHaveLength(3);
        expect(fx.calls[0].aborted).toBe(true);
        expect(fx.calls[1].aborted).toBe(false);
        expect(fx.calls[2].aborted).toBe(false);

        fx.calls[1].gate.resolve('/user/images/b2.png');
        fx.calls[2].gate.resolve('/user/images/a3.png');
        await new Promise(r => setTimeout(r, 20));

        expect(fx.message.mes).toContain('src="/user/images/a3.png"');
        expect(fx.message.mes).toContain('src="/user/images/b2.png"');
        expect(fx.notifyErrors).toEqual([]);
    });

    test('deleting one illustration while two are regenerating cancels only the deleted one', async () => {
        const fx = buildTwoImageFixture({ maxConcurrent: 2 });

        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_A"]'));
        document.getElementById('sd_illustration_action_regenerate').click();
        await new Promise(r => setTimeout(r, 20));

        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_B"]'));
        document.getElementById('sd_illustration_action_regenerate').click();
        await new Promise(r => setTimeout(r, 20));

        // Delete ill_A while both are regenerating
        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_A"]'));
        document.getElementById('sd_illustration_action_delete').click();
        await new Promise(r => setTimeout(r, 20));
        document.getElementById('sd_illustration_delete_confirm').click();
        await new Promise(r => setTimeout(r, 20));

        expect(fx.calls[0].aborted).toBe(true);
        expect(fx.calls[1].aborted).toBe(false);

        fx.calls[1].gate.resolve('/user/images/b2.png');
        await new Promise(r => setTimeout(r, 20));

        expect(fx.message.mes).toContain('src="/user/images/b2.png"');
        expect(fx.message.mes).not.toContain('data-illustration-id="ill_A"');
        expect(fx.notifyErrors).toEqual([]);
    });

    test('manual text edits during regeneration still discard stale generated images and record error in activity', async () => {
        const fx = buildTwoImageFixture();
        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_A"]'));
        document.getElementById('sd_illustration_action_regenerate').click();
        await new Promise(r => setTimeout(r, 20));

        fx.message.mes = fx.message.mes.replace('First', 'Edited');
        fx.calls[0].gate.resolve('/user/images/stale.png');
        await new Promise(r => setTimeout(r, 20));

        expect(fx.message.mes).not.toContain('/user/images/stale.png');
        expect(fx.notifyErrors).toHaveLength(1);
        expect(fx.notifyErrors[0]).toContain('Message changed');
        expect(fx.activity.store.getCurrentRun().status).toBe('error');
    });

    test('concurrent retries of failed badges on CJK text without spaces both write back cleanly', async () => {
        const failedA = createIllustrationRecord({
            id: 'fail_A',
            prompt: 'scene A',
            status: 'failed',
            error: 'timeout',
            anchorAfter: '你好',
            anchorBefore: '世界',
        });
        const failedB = createIllustrationRecord({
            id: 'fail_B',
            prompt: 'scene B',
            status: 'failed',
            error: 'timeout',
            anchorAfter: '世界',
            anchorBefore: '再见',
        });
        const message = {
            name: 'Narrator',
            is_user: false,
            is_system: false,
            send_date: 2,
            original_avatar: 'n.png',
            mes: '你好世界再见',
            swipe_id: 0,
            swipes: ['你好世界再见'],
            swipe_info: [{ extra: {} }],
            extra: {},
        };
        appendIllustrationRecords(message, [failedA, failedB]);

        const chatEl = document.createElement('div');
        chatEl.id = 'chat';
        chatEl.innerHTML = '<div class="mes" mesid="0"><div class="mes_text"><span data-illustration-id="fail_A">A</span><span data-illustration-id="fail_B">B</span></div></div>';
        document.body.appendChild(chatEl);

        const calls = [];
        const notifyErrors = [];
        const context = {
            chatId: 'chat-cjk',
            chat: [message],
            updateMessageBlock: jest.fn(),
            saveChat: jest.fn(async () => {}),
            eventSource: { emit: jest.fn(async () => {}) },
            eventTypes: { MESSAGE_EDITED: 'MESSAGE_EDITED', MESSAGE_UPDATED: 'MESSAGE_UPDATED' },
        };
        const bridge = {
            getAvailableLoras: async () => ({ names: [], includeWeight: false }),
            getCapabilitiesSnapshot: () => ({ supportsSourceImage: false }),
            generateImage: jest.fn((prompt, opts) => {
                const gate = deferred();
                calls.push({ prompt, opts, gate });
                return gate.promise;
            }),
        };
        const imageService = createImageService({
            bridge,
            queue: new GenerationQueue({ maxConcurrent: 2, minInterval: 0 }),
            context,
        });
        const actions = createIllustrationActions({
            context,
            pipeline: { cancelForMessage: jest.fn() },
            imageService,
            settings: { imageDisplayWidth: 100 },
            ensureSwipes: () => {},
            toast: () => {},
            notifyError: msg => notifyErrors.push(String(msg)),
            t: tTag,
            ui: testUi,
            deleteMediaFromServer: deleteMediaFromServerStub,
        });

        actions.handleClick(chatEl.querySelector('[data-illustration-id="fail_A"]'));
        document.getElementById('sd_illustration_action_regenerate').click();
        await new Promise(r => setTimeout(r, 20));

        actions.handleClick(chatEl.querySelector('[data-illustration-id="fail_B"]'));
        document.getElementById('sd_illustration_action_regenerate').click();
        await new Promise(r => setTimeout(r, 20));

        expect(calls).toHaveLength(2);
        calls[0].gate.resolve('/user/images/cjk_a.png');
        await new Promise(r => setTimeout(r, 20));
        calls[1].gate.resolve('/user/images/cjk_b.png');
        await new Promise(r => setTimeout(r, 20));

        expect(notifyErrors).toEqual([]);
        expect(message.mes).toContain('/user/images/cjk_a.png');
        expect(message.mes).toContain('/user/images/cjk_b.png');
        expect(message.extra.illustrations).toHaveLength(2);
    });
});

function buildMultiMessageFixture({ supportsSourceImage = false } = {}) {
    const recOldParent = createIllustrationRecord({
        id: 'ill_A_old',
        prompt: 'old ancestor version not rendered',
        imageUrl: '/user/images/a_old.png',
        createdAt: 10,
    });
    const recA = createIllustrationRecord({
        id: 'ill_A',
        prompt: 'harbor lantern at dusk',
        imageUrl: '/user/images/a1.png',
        parentId: 'ill_A_old',
        anchorAfter: 'Intro',
        anchorBefore: 'Middle',
        createdAt: 20,
    });
    const recB = createIllustrationRecord({
        id: 'ill_B',
        prompt: 'moonlit pier in fog',
        imageUrl: '/user/images/b1.png',
        anchorAfter: 'Middle',
        anchorBefore: 'End',
        createdAt: 30,
    });
    const recFailed = createIllustrationRecord({
        id: 'fail_X',
        prompt: 'broken storm clouds',
        status: 'failed',
        error: 'timeout',
        anchorAfter: 'Storm',
        anchorBefore: 'Clears',
        createdAt: 40,
    });
    const recCPrev = createIllustrationRecord({
        id: 'ill_C_v1',
        prompt: 'sunlit courtyard v1',
        imageUrl: '/user/images/c0.png',
        createdAt: 50,
    });
    const recC = createIllustrationRecord({
        id: 'ill_C',
        prompt: 'sunlit courtyard v2',
        imageUrl: '/user/images/c1.png',
        parentId: 'ill_C_v1',
        anchorAfter: 'Morning',
        anchorBefore: 'Arrives',
        createdAt: 60,
    });

    const tagA = buildImageTag({ id: recA.id, imageUrl: recA.imageUrl, prompt: recA.prompt, width: 100 });
    const tagB = buildImageTag({ id: recB.id, imageUrl: recB.imageUrl, prompt: recB.prompt, width: 100 });
    const tagC = buildImageTag({ id: recC.id, imageUrl: recC.imageUrl, prompt: recC.prompt, width: 100 });

    const mes0 = `Intro ${tagA} Middle ${tagB} End`;
    const msg0 = {
        name: 'Narrator',
        is_user: false,
        is_system: false,
        send_date: 1,
        original_avatar: 'n.png',
        mes: mes0,
        swipe_id: 0,
        swipes: [mes0],
        swipe_info: [{ extra: { illustrations: [recOldParent, recA, recB] } }],
        extra: { illustrations: [recOldParent, recA, recB] },
    };
    const msg1 = {
        name: 'Narrator',
        is_user: false,
        is_system: false,
        send_date: 2,
        original_avatar: 'n.png',
        mes: 'Storm Clears',
        swipe_id: 0,
        swipes: ['Storm Clears'],
        swipe_info: [{ extra: {} }],
        extra: {},
    };
    appendIllustrationRecords(msg1, [recFailed]);

    const mes2 = `Morning ${tagC} Arrives`;
    const msg2 = {
        name: 'Narrator',
        is_user: false,
        is_system: false,
        send_date: 3,
        original_avatar: 'n.png',
        mes: mes2,
        swipe_id: 0,
        swipes: [mes2],
        swipe_info: [{ extra: { illustrations: [recCPrev, recC] } }],
        extra: { illustrations: [recCPrev, recC] },
    };

    const chatEl = document.createElement('div');
    chatEl.id = 'chat';
    chatEl.innerHTML = [
        `<div class="mes" mesid="0"><div class="mes_text">${mes0}</div></div>`,
        '<div class="mes" mesid="1"><div class="mes_text">Storm <span class="luker-illustration-failed" data-illustration-id="fail_X">Failed</span> Clears</div></div>',
        `<div class="mes" mesid="2"><div class="mes_text">${mes2}</div></div>`,
    ].join('');
    document.body.appendChild(chatEl);

    const chat = [msg0, msg1, msg2];
    const context = {
        chatId: 'chat-viewer',
        chat,
        extensionSettings: { sd: { img2img_enabled: supportsSourceImage } },
        updateMessageBlock: jest.fn((id, msg) => {
            const textEl = chatEl.querySelector(`.mes[mesid="${id}"] .mes_text`);
            if (textEl) textEl.innerHTML = msg.mes;
        }),
        saveChat: jest.fn(async () => {}),
        eventSource: { emit: jest.fn(async () => {}) },
        eventTypes: { MESSAGE_EDITED: 'MESSAGE_EDITED', MESSAGE_UPDATED: 'MESSAGE_UPDATED' },
    };

    const calls = [];
    const bridge = {
        getAvailableLoras: async () => ({ names: [], includeWeight: false }),
        getCapabilitiesSnapshot: () => ({
            supportsCharacterReference: false,
            supportsStyleReference: false,
            supportsSourceImage,
        }),
        generateImage: jest.fn((prompt, opts) => {
            const gate = deferred();
            calls.push({ prompt, opts, gate });
            return gate.promise;
        }),
    };
    const imageService = createImageService({
        bridge,
        queue: new GenerationQueue({ maxConcurrent: 2, minInterval: 0 }),
        context,
    });
    const actions = createIllustrationActions({
        context,
        pipeline: { cancelForMessage: jest.fn() },
        imageService,
        settings: { imageDisplayWidth: 100 },
        ensureSwipes: () => {},
        toast: () => {},
        notifyError: err => { throw new Error(`Unexpected error: ${err}`); },
        t: tTag,
        ui: testUi,
        deleteMediaFromServer: deleteMediaFromServerStub,
    });

    return { chat, msg0, msg1, msg2, chatEl, context, actions, calls };
}

function dispatchTouchEvent(target, type, clientX, clientY) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const touch = { clientX, clientY };
    event.touches = type === 'touchend' ? [] : [touch];
    event.changedTouches = [touch];
    target.dispatchEvent(event);
}

describe('Illustration viewer popup and chat navigation', () => {
    test('collectChatIllustrations returns only currently displayed ready illustrations in chat and inline order', () => {
        const fx = buildMultiMessageFixture();
        // Inject a duplicate tag for ill_A inside message 0 to confirm deduplication.
        fx.msg0.mes = `${fx.msg0.mes} <img src="/user/images/a1.png" data-illustration-id="ill_A">`;

        const items = collectChatIllustrations(fx.chat);

        expect(items.map(item => ({ messageId: item.messageId, id: item.record.id }))).toEqual([
            { messageId: 0, id: 'ill_A' },
            { messageId: 0, id: 'ill_B' },
            { messageId: 2, id: 'ill_C' },
        ]);
    });

    test('clicking a single ready illustration renders image preview without prev/next controls or counter', () => {
        const rec = createIllustrationRecord({
            id: 'ill_solo',
            prompt: 'quiet library alcove',
            imageUrl: '/user/images/solo.png',
        });
        const tag = buildImageTag({ id: rec.id, imageUrl: rec.imageUrl, prompt: rec.prompt, width: 100 });
        const message = {
            name: 'Narrator',
            is_user: false,
            is_system: false,
            send_date: 1,
            original_avatar: 'n.png',
            mes: `Start ${tag} End`,
            swipe_id: 0,
            swipes: [`Start ${tag} End`],
            swipe_info: [{ extra: { illustrations: [rec] } }],
            extra: { illustrations: [rec] },
        };
        const chatEl = document.createElement('div');
        chatEl.id = 'chat';
        chatEl.innerHTML = `<div class="mes" mesid="0"><div class="mes_text">${message.mes}</div></div>`;
        document.body.appendChild(chatEl);

        const actions = createIllustrationActions({
            context: {
                chatId: 'solo',
                chat: [message],
                updateMessageBlock: jest.fn(),
                saveChat: jest.fn(async () => {}),
                eventSource: { emit: jest.fn(async () => {}) },
                eventTypes: { MESSAGE_EDITED: 'MESSAGE_EDITED', MESSAGE_UPDATED: 'MESSAGE_UPDATED' },
            },
            pipeline: { cancelForMessage: jest.fn() },
            imageService: {
                getAvailableLoras: async () => ({ names: [], includeWeight: false }),
                getCapabilitiesSnapshot: () => ({ supportsSourceImage: false }),
                generate: jest.fn(),
            },
            settings: { imageDisplayWidth: 100 },
            ensureSwipes: () => {},
            toast: () => {},
            t: tTag,
            ui: testUi,
            deleteMediaFromServer: deleteMediaFromServerStub,
        });

        actions.handleClick(chatEl.querySelector('[data-illustration-id="ill_solo"]'));

        const img = document.getElementById('sd_illustration_viewer_img');
        expect(img).not.toBeNull();
        expect(img.getAttribute('src')).toBe('/user/images/solo.png');
        expect(img.getAttribute('alt')).toBe('quiet library alcove');
        expect(document.getElementById('sd_illustration_actions_prompt').textContent).toBe('quiet library alcove');
        expect(document.getElementById('sd_illustration_viewer_prev')).toBeNull();
        expect(document.getElementById('sd_illustration_viewer_next')).toBeNull();
        expect(document.getElementById('sd_illustration_viewer_counter')).toBeNull();
        expect(openedPopups.at(-1).options).toMatchObject({ large: true, wide: true });
    });

    test('switches across all chat illustrations via buttons with non-wrapping boundaries', () => {
        const fx = buildMultiMessageFixture();
        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_B"]'));

        const img = document.getElementById('sd_illustration_viewer_img');
        const prompt = document.getElementById('sd_illustration_actions_prompt');
        const counter = document.getElementById('sd_illustration_viewer_counter');
        const prevBtn = document.getElementById('sd_illustration_viewer_prev');
        const nextBtn = document.getElementById('sd_illustration_viewer_next');

        expect(img.getAttribute('src')).toBe('/user/images/b1.png');
        expect(prompt.textContent).toBe('moonlit pier in fog');
        expect(counter.textContent.trim()).toBe('2 / 3');
        expect(prevBtn.disabled).toBe(false);
        expect(nextBtn.disabled).toBe(false);

        // Move forward to last image (message 2, skipping failed badge in message 1)
        nextBtn.click();
        expect(img.getAttribute('src')).toBe('/user/images/c1.png');
        expect(prompt.textContent).toBe('sunlit courtyard v2');
        expect(counter.textContent.trim()).toBe('3 / 3');
        expect(prevBtn.disabled).toBe(false);
        expect(nextBtn.disabled).toBe(true);

        // Clicking disabled next does not wrap
        nextBtn.click();
        expect(counter.textContent.trim()).toBe('3 / 3');

        // Move back twice to first image
        prevBtn.click();
        prevBtn.click();
        expect(img.getAttribute('src')).toBe('/user/images/a1.png');
        expect(prompt.textContent).toBe('harbor lantern at dusk');
        expect(counter.textContent.trim()).toBe('1 / 3');
        expect(prevBtn.disabled).toBe(true);
        expect(nextBtn.disabled).toBe(false);
    });

    test('supports ArrowLeft/ArrowRight navigation and cleans up keyboard listener on close', async () => {
        const fx = buildMultiMessageFixture();
        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_A"]'));
        const popup = openedPopups.at(-1);

        // Modified key is ignored
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', ctrlKey: true, cancelable: true }));
        expect(document.getElementById('sd_illustration_viewer_counter').textContent.trim()).toBe('1 / 3');

        // ArrowRight advances
        const rightEvent = new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true });
        document.dispatchEvent(rightEvent);
        expect(rightEvent.defaultPrevented).toBe(true);
        expect(document.getElementById('sd_illustration_viewer_counter').textContent.trim()).toBe('2 / 3');

        // ArrowLeft moves back
        const leftEvent = new KeyboardEvent('keydown', { key: 'ArrowLeft', cancelable: true });
        document.dispatchEvent(leftEvent);
        expect(leftEvent.defaultPrevented).toBe(true);
        expect(document.getElementById('sd_illustration_viewer_counter').textContent.trim()).toBe('1 / 3');

        // Closing removes the keydown listener cleanly
        await popup.complete();
        const afterCloseEvent = new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true });
        document.dispatchEvent(afterCloseEvent);
        expect(afterCloseEvent.defaultPrevented).toBe(false);
    });

    test('toggles zoom on image click, supports touch swipe only when unzoomed, and resets zoom on slide change', () => {
        const fx = buildMultiMessageFixture();
        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_A"]'));

        const stage = document.getElementById('sd_illustration_viewer_stage');
        const media = document.getElementById('sd_illustration_viewer_media');
        const img = document.getElementById('sd_illustration_viewer_img');
        const counter = document.getElementById('sd_illustration_viewer_counter');

        // Unzoomed swipe left moves to next image
        dispatchTouchEvent(stage, 'touchstart', 220, 100);
        dispatchTouchEvent(stage, 'touchend', 120, 108);
        expect(counter.textContent.trim()).toBe('2 / 3');

        // Click image to zoom in
        img.click();
        expect(img.classList.contains('is-zoomed')).toBe(true);
        expect(media.classList.contains('is-zoomed')).toBe(true);

        // Touch swipe while zoomed must not switch slides
        dispatchTouchEvent(stage, 'touchstart', 220, 100);
        dispatchTouchEvent(stage, 'touchend', 100, 102);
        expect(counter.textContent.trim()).toBe('2 / 3');

        // Switching via button resets zoom
        document.getElementById('sd_illustration_viewer_next').click();
        expect(counter.textContent.trim()).toBe('3 / 3');
        expect(img.classList.contains('is-zoomed')).toBe(false);
        expect(media.classList.contains('is-zoomed')).toBe(false);

        // Two-finger pinch zooms continuously and displays a working reset badge without switching slides
        const pinchStart = new Event('touchstart', { bubbles: true, cancelable: true });
        Object.defineProperty(pinchStart, 'touches', { value: [{ clientX: 100, clientY: 100 }, { clientX: 200, clientY: 100 }] });
        media.dispatchEvent(pinchStart);
        const pinchMove = new Event('touchmove', { bubbles: true, cancelable: true });
        Object.defineProperty(pinchMove, 'touches', { value: [{ clientX: 60, clientY: 100 }, { clientX: 240, clientY: 100 }] });
        media.dispatchEvent(pinchMove);
        const pinchEnd = new Event('touchend', { bubbles: true, cancelable: true });
        Object.defineProperty(pinchEnd, 'touches', { value: [] });
        Object.defineProperty(pinchEnd, 'changedTouches', { value: [{ clientX: 60, clientY: 100 }, { clientX: 240, clientY: 100 }] });
        media.dispatchEvent(pinchEnd);

        expect(Number(img.dataset.zoomScale)).toBeCloseTo(1.8, 1);
        expect(counter.textContent.trim()).toBe('3 / 3');
        const zoomBadge = media.querySelector('.luker-img-zoom-badge');
        expect(zoomBadge).not.toBeNull();
        expect(zoomBadge.hidden).toBe(false);
        expect(zoomBadge.textContent).toBe('180%');

        zoomBadge.click();
        expect(Number(img.dataset.zoomScale)).toBe(1);
        expect(zoomBadge.hidden).toBe(true);
    });

    test('actions triggered after switching target the currently viewed illustration and message', async () => {
        const fx = buildMultiMessageFixture();
        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_A"]'));

        // Switch from ill_A (message 0) to ill_C (message 2)
        document.getElementById('sd_illustration_viewer_next').click();
        document.getElementById('sd_illustration_viewer_next').click();
        expect(document.getElementById('sd_illustration_actions_prompt').textContent).toBe('sunlit courtyard v2');

        // Regenerate acts on ill_C in message 2, leaving message 0 untouched
        document.getElementById('sd_illustration_action_regenerate').click();
        await new Promise(r => setTimeout(r, 20));

        expect(fx.calls).toHaveLength(1);
        expect(fx.calls[0].prompt).toBe('sunlit courtyard v2');
        fx.calls[0].gate.resolve('/user/images/c2.png');
        await new Promise(r => setTimeout(r, 20));

        expect(fx.msg2.mes).toContain('/user/images/c2.png');
        expect(fx.msg0.mes).toContain('data-illustration-id="ill_A"');

        // Open again on ill_A, switch to ill_B, open History -> shows ill_B only (not ill_A's ancestor)
        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_A"]'));
        document.getElementById('sd_illustration_viewer_next').click();
        document.getElementById('sd_illustration_action_history').click();
        await new Promise(r => setTimeout(r, 20));

        const historyRows = [...document.querySelectorAll('.sd_illustration_history_row')];
        expect(historyRows.map(row => row.getAttribute('data-version-id'))).toEqual(['ill_B']);
        document.getElementById('sd_illustration_history_close').click();
        await new Promise(r => setTimeout(r, 20));

        // Open on ill_A, switch to ill_B, delete -> deletes ill_B only
        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_A"]'));
        document.getElementById('sd_illustration_viewer_next').click();
        document.getElementById('sd_illustration_action_delete').click();
        await new Promise(r => setTimeout(r, 20));
        document.getElementById('sd_illustration_delete_confirm').click();
        await new Promise(r => setTimeout(r, 20));

        expect(fx.msg0.mes).toContain('data-illustration-id="ill_A"');
        expect(fx.msg0.mes).not.toContain('data-illustration-id="ill_B"');
    });

    test('lock toggle updates the current illustration in place without closing the viewer', async () => {
        const fx = buildMultiMessageFixture();
        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="ill_A"]'));

        const lockBtn = document.getElementById('sd_illustration_action_toggle_lock');
        expect(lockBtn.textContent).toBe('Lock illustration');

        lockBtn.click();
        await new Promise(r => setTimeout(r, 20));

        expect(document.getElementById('sd_illustration_actions')).not.toBeNull();
        expect(fx.msg0.extra.illustrations.find(r => r.id === 'ill_A').locked).toBe(true);
        expect(lockBtn.textContent).toBe('Unlock illustration');
        expect(fx.context.saveChat).toHaveBeenCalledTimes(1);

        // Switching to unlocked ill_B updates label, switching back preserves Unlock state
        document.getElementById('sd_illustration_viewer_next').click();
        expect(lockBtn.textContent).toBe('Lock illustration');
        document.getElementById('sd_illustration_viewer_prev').click();
        expect(lockBtn.textContent).toBe('Unlock illustration');
    });

    test('clicking a failed badge keeps the compact action popup without image viewer or nav controls', () => {
        const fx = buildMultiMessageFixture();
        fx.actions.handleClick(fx.chatEl.querySelector('[data-illustration-id="fail_X"]'));

        expect(document.getElementById('sd_illustration_actions')).not.toBeNull();
        expect(document.getElementById('sd_illustration_actions_prompt').textContent).toBe('broken storm clouds');
        expect(document.getElementById('sd_illustration_viewer_img')).toBeNull();
        expect(document.getElementById('sd_illustration_viewer_prev')).toBeNull();
        expect(document.getElementById('sd_illustration_viewer_next')).toBeNull();
        expect(document.getElementById('sd_illustration_action_toggle_lock')).toBeNull();
        expect(document.getElementById('sd_illustration_action_history')).toBeNull();
        expect(openedPopups.at(-1).options.large).toBeFalsy();
    });
});
