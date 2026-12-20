/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, jest, test } from '@jest/globals';

const POPUP_TYPE = { TEXT: 1 };
const POPUP_RESULT = { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null };

let activePopup = null;
let popupOpenedWaiters = [];

function waitForPopupOpen() {
    if (activePopup) return Promise.resolve(activePopup);
    return new Promise((resolve) => {
        popupOpenedWaiters.push(resolve);
    });
}

class FakePopup {
    constructor(content, type, inputValue, options = {}) {
        this.content = content;
        this.type = type;
        this.inputValue = inputValue;
        this.options = options;
        this.completed = false;
        this._resolve = null;
    }

    show() {
        activePopup = this;
        document.body.appendChild(this.content);
        const waiters = popupOpenedWaiters;
        popupOpenedWaiters = [];
        for (const resolve of waiters) resolve(this);
        return new Promise((resolve) => {
            this._resolve = resolve;
        });
    }

    complete(result) {
        if (this.completed) return;
        this.completed = true;
        if (this.content.parentNode) {
            this.content.parentNode.removeChild(this.content);
        }
        this.options.onClose?.(this);
        if (activePopup === this) {
            activePopup = null;
        }
        this._resolve?.(result);
    }
}

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    Popup: FakePopup,
    POPUP_TYPE,
    POPUP_RESULT,
}));

const {
    openImpersonateCandidatePicker,
    openImpersonateSettingsPopup,
    syncImpersonateSettingsUi,
} = await import('../../public/scripts/impersonate.js');

function createEventBus() {
    const map = new Map();
    return {
        on(evt, fn) {
            if (!map.has(evt)) map.set(evt, new Set());
            map.get(evt).add(fn);
        },
        removeListener(evt, fn) {
            map.get(evt)?.delete(fn);
        },
        emit(evt, payload) {
            for (const fn of [...(map.get(evt) || [])]) fn(payload);
        },
        listenerCount(evt) {
            return map.get(evt)?.size || 0;
        },
    };
}

describe('openImpersonateCandidatePicker', () => {
    afterEach(() => {
        document.body.innerHTML = '';
        activePopup = null;
        popupOpenedWaiters = [];
    });

    test('renders escaped cards, omits empty labels, handles Fill and Fill & send, and respects allowSend: false', async () => {
        const candidates = [
            { label: '<script>alert(1)</script>', text: '<b>Stay</b> behind the lantern.' },
            { label: '', text: 'Walk straight down the jetty.' },
        ];

        const fillPromise = openImpersonateCandidatePicker({ candidates, allowSend: true });
        await waitForPopupOpen();

        const cards = document.querySelectorAll('.impersonate_candidate_card');
        expect(cards).toHaveLength(2);
        expect(cards[0].querySelector('.impersonate_candidate_label')?.textContent).toBe('<script>alert(1)</script>');
        expect(cards[0].querySelector('script')).toBeNull();
        expect(cards[0].querySelector('.impersonate_candidate_text')?.textContent).toBe('<b>Stay</b> behind the lantern.');
        expect(cards[0].querySelector('b')).toBeNull();
        expect(cards[1].querySelector('.impersonate_candidate_label')).toBeNull();
        expect(document.querySelectorAll('[data-impersonate-action="send"]')).toHaveLength(2);

        cards[1].querySelector('[data-impersonate-action="fill"]').click();
        await expect(fillPromise).resolves.toEqual({ action: 'fill', text: 'Walk straight down the jetty.' });

        const noSendPromise = openImpersonateCandidatePicker({ candidates, allowSend: false });
        await waitForPopupOpen();
        expect(document.querySelectorAll('[data-impersonate-action="fill"]')).toHaveLength(2);
        expect(document.querySelectorAll('[data-impersonate-action="send"]')).toHaveLength(0);
        activePopup.complete(POPUP_RESULT.CANCELLED);
        await expect(noSendPromise).resolves.toEqual({ action: 'cancel' });
    });

    test('auto-closes as cancelled on CHAT_CHANGED and cleans up listener', async () => {
        const bus = createEventBus();
        const eventTypes = { CHAT_CHANGED: 'chat_id_changed' };
        const promise = openImpersonateCandidatePicker({
            candidates: [
                { label: 'A', text: 'Draft A' },
                { label: 'B', text: 'Draft B' },
            ],
            eventSource: bus,
            eventTypes,
        });
        await waitForPopupOpen();

        expect(bus.listenerCount('chat_id_changed')).toBe(1);
        expect(document.querySelector('.impersonate_candidate_picker')).not.toBeNull();

        bus.emit('chat_id_changed');
        await expect(promise).resolves.toEqual({ action: 'cancel' });
        expect(bus.listenerCount('chat_id_changed')).toBe(0);
        expect(document.querySelector('.impersonate_candidate_picker')).toBeNull();
    });

    test('auto-closes as cancelled when abort signal fires while open and returns immediately if pre-aborted', async () => {
        const preAborted = new AbortController();
        preAborted.abort();
        const preResult = await Promise.race([
            openImpersonateCandidatePicker({
                candidates: [
                    { label: 'A', text: 'Draft A' },
                    { label: 'B', text: 'Draft B' },
                ],
                signal: preAborted.signal,
            }),
            new Promise((resolve) => setTimeout(() => resolve({ action: 'timed_out' }), 150)),
        ]);
        expect(preResult).toEqual({ action: 'cancel' });
        expect(document.querySelector('.impersonate_candidate_picker')).toBeNull();

        const ac = new AbortController();
        const promise = openImpersonateCandidatePicker({
            candidates: [
                { label: 'A', text: 'Draft A' },
                { label: 'B', text: 'Draft B' },
            ],
            signal: ac.signal,
        });
        await waitForPopupOpen();
        expect(document.querySelector('.impersonate_candidate_picker')).not.toBeNull();

        ac.abort();
        const liveResult = await Promise.race([
            promise,
            new Promise((resolve) => setTimeout(() => resolve({ action: 'timed_out' }), 150)),
        ]);
        expect(liveResult).toEqual({ action: 'cancel' });
        expect(document.querySelector('.impersonate_candidate_picker')).toBeNull();
    });

    test('openImpersonateSettingsPopup enhances apiSelect with luker-select, guards active dropdown on sync, and destroys on close', async () => {
        const profiles = [
            { id: 'p1', name: 'Alpha Profile' },
            { id: 'p2', name: 'Beta Profile' },
        ];
        const ctx = {
            translate: (s) => String(s ?? ''),
            connectionProfiles: { list: () => profiles.map(p => ({ ...p })) },
            getPresetManager: () => ({ getAllPresets: () => ['PresetA'], getSelectedPresetName: () => 'PresetA' }),
            presets: { list: () => [{ collection: 'openai', name: 'PresetA' }], getGroups: () => [] },
        };
        globalThis.Luker = { getContext: () => ctx };
        const powerUser = { impersonate: { api_preset: 'Alpha Profile', llm_preset: '' } };

        const popupPromise = openImpersonateSettingsPopup({
            context: ctx,
            powerUser,
            saveSettingsDebounced: () => {},
        });
        await waitForPopupOpen();

        const apiSelect = document.getElementById('impersonate_popup_api_preset');
        const apiWrapper = apiSelect?.closest('.luker-select');
        expect(apiWrapper).not.toBeNull();
        const apiTrigger = apiWrapper.querySelector('.luker-select-trigger');
        expect(apiTrigger.textContent).toContain('Alpha Profile');

        // External sync while open must not clobber open dropdown options
        apiTrigger.click();
        expect(document.querySelector('.luker-select-panel')).not.toBeNull();
        profiles.push({ id: 'p3', name: 'Gamma Profile' });
        syncImpersonateSettingsUi({ context: ctx, powerUser });
        expect([...apiSelect.options].map(o => o.value)).not.toContain('Gamma Profile');

        // Close popup -> luker-select restored & panel removed
        activePopup.options.onClosing?.(activePopup);
        activePopup.complete(POPUP_RESULT.AFFIRMATIVE);
        await popupPromise;
        expect(document.querySelector('.luker-select-panel')).toBeNull();
        expect(apiSelect.closest('.luker-select')).toBeNull();
        delete globalThis.Luker;
    });
});
