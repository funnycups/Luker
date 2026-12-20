/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { deletePresetsBatch } from '../../public/scripts/presets/batch-delete-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadRealJQuery() {
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
}

loadRealJQuery();
globalThis.toastr = {
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
};

jest.unstable_mockModule('../../public/lib.js', () => ({
    default: {},
    lodash: {},
}));
jest.unstable_mockModule('../../public/script.js', () => ({
    abortStatusCheck: { signal: undefined },
    ensureFullSettingsLoaded: jest.fn(),
    event_types: {},
    eventSource: { emit: jest.fn(), on: jest.fn() },
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
    getStoppingStrings: jest.fn(() => []),
    resultCheckStatus: jest.fn(),
    saveSettingsDebounced: jest.fn(),
    setGenerationParamsFromPreset: jest.fn(),
    setOnlineStatus: jest.fn(),
    startStatusLoading: jest.fn(),
    substituteParams: jest.fn((v) => v),
    is_send_press: false,
    online_status: 'no_connection',
    amount_gen: 150,
    max_context: 4096,
    main_api: 'kobold',
    streamingProcessor: null,
}));
jest.unstable_mockModule('../../public/scripts/instruct-mode.js', () => ({
    autoSelectInstructPreset: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/ws-delivery.js', () => ({
    onLukerResponseMeta: jest.fn(() => () => {}),
}));
jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    MAX_CONTEXT_DEFAULT: 8192,
    MAX_RESPONSE_DEFAULT: 150,
    power_user: {},
}));
jest.unstable_mockModule('../../public/scripts/tokenizers.js', () => ({
    getTextTokens: jest.fn(),
    tokenizers: { NONE: 0, NERD: 1, NERD2: 2, LLAMA3: 3 },
}));
jest.unstable_mockModule('../../public/scripts/sse-stream.js', () => ({ getEventSourceStream: jest.fn() }));
jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    buildPresetNameIndexMap: jest.fn(() => new Map()),
    getOrderedPresetNames: jest.fn((names) => Object.keys(names || {})),
    getSortableDelay: jest.fn(() => 0),
    getStringHash: jest.fn(),
    onlyUnique: jest.fn(),
    debounce: (fn) => fn,
    delay: jest.fn(),
    versionCompare: jest.fn(() => 0),
}));
jest.unstable_mockModule('../../public/scripts/logit-bias.js', () => ({
    BIAS_CACHE: new Map(),
    createNewLogitBiasEntry: jest.fn(),
    displayLogitBias: jest.fn(),
    getLogitBiasListResult: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    SECRET_KEYS: {},
    secret_state: {},
    writeSecret: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings) => (Array.isArray(strings) ? strings[0] : String(strings)),
}));
jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/profile-retry.js', () => ({
    withProfileRetry: async (fn) => await fn(),
}));
jest.unstable_mockModule('../../public/scripts/RossAscends-mods.js', () => ({
    sortItemsByOrder: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/horde.js', () => ({
    horde_settings: {},
    getHordeModels: jest.fn(),
    MIN_AMOUNT_GEN: 16,
    MAX_AMOUNT_GEN: 512,
    MIN_MAX_CONTEXT: 512,
    MAX_MAX_CONTEXT: 8192,
}));

let kaiModule;
let naiModule;

beforeAll(async () => {
    kaiModule = await import('../../public/scripts/kai-settings.js');
    naiModule = await import('../../public/scripts/nai-settings.js');
});

beforeEach(() => {
    document.body.innerHTML = `
        <select id="settings_preset"></select>
        <select id="settings_preset_novel"></select>
    `;
});

describe('2.4 non-OpenAI background hydration DOM option sync and deleted preset non-resurrection', () => {
    test('hydrateKoboldPresetData re-syncs #settings_preset option values, keeps selected preset by name, preserves gui, and skips deleted presets', async () => {
        // Initial bootstrap load with two presets: DeleteMe (0) and KeepMe (1).
        kaiModule.hydrateKoboldPresetData({
            koboldai_setting_names: ['DeleteMe', 'KeepMe'],
            koboldai_settings: [null, JSON.stringify({ temp: 0.72 })],
        }, { preserveExisting: false });

        const select = /** @type {HTMLSelectElement} */ (document.getElementById('settings_preset'));
        select.innerHTML = `
            <option value="gui">GUI KoboldAI Settings</option>
            <option value="0">DeleteMe</option>
            <option value="1" selected>KeepMe</option>
        `;
        select.value = '1';

        // Simulate deleting DeleteMe via deletePresetsBatch while background preload is in flight.
        const delRes = await deletePresetsBatch({
            apiId: 'kobold',
            names: ['DeleteMe'],
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({ ok: true, deleted: ['DeleteMe'], failed: [] }),
            }),
        });
        expect(delRes.ok).toBe(true);
        select.querySelector('option[value="0"]').remove();
        delete kaiModule.koboldai_setting_names.DeleteMe;

        // Stale background preload arrives still containing DeleteMe at index 0 and KeepMe at index 1.
        kaiModule.hydrateKoboldPresetData({
            koboldai_setting_names: ['DeleteMe', 'KeepMe'],
            koboldai_settings: [JSON.stringify({ temp: 0.1 }), JSON.stringify({ temp: 0.5 })],
        }, { preserveExisting: true });

        // DeleteMe must NOT resurrect; KeepMe compacts to index 0; DOM option value updates from "1" to "0"!
        expect(kaiModule.koboldai_setting_names).toEqual({ KeepMe: 0 });
        expect(kaiModule.koboldai_settings).toHaveLength(1);
        expect(kaiModule.koboldai_settings[0]).toEqual({ temp: 0.72 });

        const guiOpt = select.querySelector('option[value="gui"]');
        const keepOpt = Array.from(select.options).find((o) => o.textContent === 'KeepMe');
        expect(guiOpt).not.toBeNull();
        expect(keepOpt.value).toBe('0');
        expect(select.value).toBe('0');
        expect(select.selectedOptions[0]).toBe(keepOpt);
    });

    test('hydrateNovelPresetData re-syncs #settings_preset_novel option values when preload shifts indices and blocks deleted preset resurrection', async () => {
        naiModule.hydrateNovelPresetData({
            novelai_setting_names: ['DropNovel', 'ActiveNovel', 'TailNovel'],
            novelai_settings: [null, JSON.stringify({ temperature: 1.1 }), null],
        }, { preserveExisting: false });

        const select = /** @type {HTMLSelectElement} */ (document.getElementById('settings_preset_novel'));
        select.innerHTML = `
            <option value="0">DropNovel</option>
            <option value="1" selected>ActiveNovel</option>
            <option value="2">TailNovel</option>
        `;
        select.value = '1';

        await deletePresetsBatch({
            apiId: 'novel',
            names: ['DropNovel'],
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({ ok: true, deleted: ['DropNovel'], failed: [] }),
            }),
        });
        select.querySelector('option[value="0"]').remove();
        delete naiModule.novelai_setting_names.DropNovel;

        // Stale preload arrives containing all 3 presets.
        naiModule.hydrateNovelPresetData({
            novelai_setting_names: ['DropNovel', 'ActiveNovel', 'TailNovel'],
            novelai_settings: [
                JSON.stringify({ temperature: 0.3 }),
                JSON.stringify({ temperature: 0.9 }),
                JSON.stringify({ temperature: 1.4 }),
            ],
        }, { preserveExisting: true });

        expect(naiModule.novelai_setting_names).toEqual({ ActiveNovel: 0, TailNovel: 1 });
        expect(naiModule.novelai_settings).toHaveLength(2);
        expect(naiModule.novelai_settings[0]).toEqual({ temperature: 1.1 });
        expect(naiModule.novelai_settings[1]).toEqual({ temperature: 1.4 });

        const activeOpt = Array.from(select.options).find((o) => o.textContent === 'ActiveNovel');
        const tailOpt = Array.from(select.options).find((o) => o.textContent === 'TailNovel');
        expect(activeOpt.value).toBe('0');
        expect(tailOpt.value).toBe('1');
        expect(select.value).toBe('0');
        expect(select.selectedOptions[0]).toBe(activeOpt);
    });

    test('hydrateKoboldPresetData and hydrateNovelPresetData keep gui and named selections aligned when preload prepends entries', () => {
        // Kobold: gui selected stays gui while preset options shift 0 -> 1.
        kaiModule.hydrateKoboldPresetData({
            koboldai_setting_names: ['Default'],
            koboldai_settings: [JSON.stringify({ temp: 0.8 })],
        }, { preserveExisting: false });

        const kaiSelect = /** @type {HTMLSelectElement} */ (document.getElementById('settings_preset'));
        kaiSelect.innerHTML = `
            <option value="gui" selected>GUI KoboldAI Settings</option>
            <option value="0">Default</option>
        `;
        kaiSelect.value = 'gui';

        kaiModule.hydrateKoboldPresetData({
            koboldai_setting_names: ['Alpha', 'Default'],
            koboldai_settings: [JSON.stringify({ temp: 0.4 }), JSON.stringify({ temp: 0.8 })],
        }, { preserveExisting: true });

        const kaiDefaultOpt = Array.from(kaiSelect.options).find((o) => o.textContent === 'Default');
        expect(kaiDefaultOpt.value).toBe('1');
        expect(kaiSelect.value).toBe('gui');

        // NovelAI: selected Default shifts from 0 -> 1 without dropping selection.
        naiModule.hydrateNovelPresetData({
            novelai_setting_names: ['Default'],
            novelai_settings: [JSON.stringify({ temperature: 1.0 })],
        }, { preserveExisting: false });

        const naiSelect = /** @type {HTMLSelectElement} */ (document.getElementById('settings_preset_novel'));
        naiSelect.innerHTML = `
            <option value="0" selected>Default</option>
        `;
        naiSelect.value = '0';

        naiModule.hydrateNovelPresetData({
            novelai_setting_names: ['Alpha', 'Default'],
            novelai_settings: [JSON.stringify({ temperature: 0.5 }), JSON.stringify({ temperature: 1.0 })],
        }, { preserveExisting: true });

        const naiDefaultOpt = Array.from(naiSelect.options).find((o) => o.textContent === 'Default');
        expect(naiDefaultOpt.value).toBe('1');
        expect(naiSelect.value).toBe('1');
        expect(naiSelect.selectedOptions[0]).toBe(naiDefaultOpt);
    });
});
