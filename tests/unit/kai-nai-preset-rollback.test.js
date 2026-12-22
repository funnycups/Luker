/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadRealJQuery() {
    if (globalThis.jQuery) return;
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
    globalThis.$.fn.sortable = function () {
        return this;
    };
}

import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';

const mockEmit = jest.fn(async () => {});
const mockSaveSettingsDebounced = jest.fn();
const mockSetGenerationParamsFromPreset = jest.fn();
const mockReadPresetDocument = jest.fn();
const mockToastrError = jest.fn();

const scriptMock = Object.fromEntries(SCRIPT_EXPORT_NAMES.map(name => [name, jest.fn()]));
Object.assign(scriptMock, {
    getRequestHeaders: () => ({}),
    saveSettingsDebounced: mockSaveSettingsDebounced,
    getStoppingStrings: () => [],
    substituteParams: (v) => v,
    setOnlineStatus: jest.fn(),
    resultCheckStatus: jest.fn(),
    main_api: 'kobold',
    online_status: 'no_connection',
    abortStatusCheck: jest.fn(),
    startStatusLoading: jest.fn(),
    setGenerationParamsFromPreset: mockSetGenerationParamsFromPreset,
    eventSource: { emit: mockEmit, on: jest.fn() },
    event_types: { PRESET_CHANGED: 'PRESET_CHANGED' },
    animation_duration: 0,
    characters: [],
    getCharacterName: () => '',
    processDroppedFiles: jest.fn(),
    this_chid: undefined,
    user_avatar: '',
});

jest.unstable_mockModule('../../public/script.js', () => scriptMock);

jest.unstable_mockModule('../../public/scripts/named-resource-read.js', () => ({
    PRESET_API_IDS: Object.freeze([]),
    primeNamedDocumentNames: () => {},
    listNamedDocuments: async () => [],
    isSummaryResourceEntry: () => false,
    readNamedDocument: async () => null,
    listPresetDocuments: async () => [],
    readPresetDocument: mockReadPresetDocument,
    loadNamedDocumentEntries: async () => [],
    loadNamedDocumentCollection: async () => ({}),
    loadLazyNamedDocumentEntries: async () => [],
    loadPresetDocumentEntries: async () => [],
    loadLazyPresetDocumentEntries: async () => [],
    listThemeDirectory: async () => [],
    readThemeDocument: async () => null,
    loadAllThemeDocuments: async () => [],
    invalidateThemeResourceReads: () => {},
    listWorldInfoNames: async () => [],
    readWorldInfoDocument: async () => null,
    stampNamedDocuments: (e) => e,
    resolveBootstrapSelectedNames: () => [],
    loadPresetResources: async () => ({}),
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    getOrderedPresetNames: (presetNames) => {
        if (Array.isArray(presetNames)) {
            return presetNames.map(n => String(n ?? '').trim()).filter(Boolean);
        }
        return Object.entries(presetNames || {})
            .sort(([, a], [, b]) => Number(a) - Number(b))
            .map(([name]) => name);
    },
    delay: async () => {},
    getSortableDelay: () => 0,
    versionCompare: () => 0,
    getStringHash: () => 0,
    onlyUnique: (v, i, a) => a.indexOf(v) === i,
}));

jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    MAX_CONTEXT_DEFAULT: 2048,
    MAX_RESPONSE_DEFAULT: 150,
    power_user: { relaxed_api_urls: false },
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => String.raw({ raw: strings }, ...values),
}));

jest.unstable_mockModule('../../public/scripts/instruct-mode.js', () => ({
    autoSelectInstructPreset: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/profile-retry.js', () => ({
    withProfileRetry: async (_opts, fn) => fn(),
}));

jest.unstable_mockModule('../../public/scripts/ws-delivery.js', () => ({
    onLukerResponseMeta: jest.fn(() => () => {}),
}));

jest.unstable_mockModule('../../public/scripts/tokenizers.js', () => ({
    getTextTokens: () => [],
    tokenizers: {},
}));

jest.unstable_mockModule('../../public/scripts/logit-bias.js', () => ({
    BIAS_CACHE: new Map(),
    createNewLogitBiasEntry: jest.fn(),
    displayLogitBias: jest.fn(),
    getLogitBiasListResult: () => [],
}));

jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    SECRET_KEYS: { NOVEL: 'api_key_novel' },
    secret_state: {},
    writeSecret: jest.fn(),
}));

let kai;
let nai;

beforeAll(async () => {
    loadRealJQuery();
    globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));
    globalThis.toastr = {
        error: mockToastrError,
        warning: jest.fn(),
        info: jest.fn(),
        success: jest.fn(),
    };
    kai = await import('../../public/scripts/kai-settings.js');
    nai = await import('../../public/scripts/nai-settings.js');
});

beforeEach(() => {
    jest.clearAllMocks();
    document.body.innerHTML = '';
});

function setupKoboldDom(activePreset = 'Alpha') {
    document.body.innerHTML = `
        <div id="kobold_api-settings">
            <input type="range" id="temp" value="0.8" />
        </div>
        <select id="settings_preset"></select>
        <div id="kobold_order"></div>
        <input id="api_url_text" />
    `;
    kai.loadKoboldSettings(
        {
            koboldai_setting_names: ['Alpha', 'Broken', 'SlowFail', 'FastOk'],
            koboldai_settings: [
                JSON.stringify({ temp: 0.8 }),
                null,
                null,
                JSON.stringify({ temp: 0.4 }),
            ],
        },
        { preset_settings: activePreset, api_server: '', temp: 0.8 },
        { preset_settings: activePreset, api_server: '' },
    );
    kai.initKoboldSettings();
}

function setupNovelDom(activePreset = 'Alpha') {
    document.body.innerHTML = `
        <select id="model_novel_select"><option value="clio-v1">clio-v1</option></select>
        <select id="settings_preset_novel"></select>
    `;
    nai.loadNovelSettings(
        {
            novelai_setting_names: ['Alpha', 'Broken', 'SlowFail', 'FastOk'],
            novelai_settings: [
                JSON.stringify({ temperature: 0.8 }),
                null,
                null,
                JSON.stringify({ temperature: 0.4 }),
            ],
        },
        {
            model_novel: 'clio-v1',
            preset_settings_novel: activePreset,
            temperature: 0.8,
        },
    );
    nai.initNovelAISettings();
}

function selectOption(select, value) {
    $(select).find('option').prop('selected', false);
    $(select).find(`option[value="${value}"]`).prop('selected', true);
    select.value = value;
}

describe('KoboldAI preset change rollback', () => {
    test('rolls back preset_settings and select value when hydration rejects', async () => {
        setupKoboldDom('Alpha');
        mockReadPresetDocument.mockRejectedValueOnce(new Error('HTTP 500'));

        const select = /** @type {HTMLSelectElement} */ (document.getElementById('settings_preset'));
        selectOption(select, '1');
        $(select).triggerHandler('change');
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(kai.kai_settings.preset_settings).toBe('Alpha');
        expect(select.value).toBe('0');
        expect(mockToastrError).toHaveBeenCalledTimes(1);
        expect(mockEmit).not.toHaveBeenCalled();
    });

    test('rolls back to gui when previous preset was gui and hydration rejects', async () => {
        setupKoboldDom('gui');
        mockReadPresetDocument.mockRejectedValueOnce(new Error('HTTP 500'));

        const select = /** @type {HTMLSelectElement} */ (document.getElementById('settings_preset'));
        selectOption(select, '1');
        $(select).triggerHandler('change');
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(kai.kai_settings.preset_settings).toBe('gui');
        expect(select.value).toBe('gui');
        expect(mockEmit).not.toHaveBeenCalled();
    });

    test('rolls back when hydration resolves to null/falsy slot', async () => {
        setupKoboldDom('Alpha');
        mockReadPresetDocument.mockResolvedValueOnce(null);

        const select = /** @type {HTMLSelectElement} */ (document.getElementById('settings_preset'));
        selectOption(select, '1');
        $(select).triggerHandler('change');
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(kai.kai_settings.preset_settings).toBe('Alpha');
        expect(select.value).toBe('0');
        expect(mockEmit).not.toHaveBeenCalled();
    });

    test('stale failed hydration does not overwrite newer succeeding selection', async () => {
        setupKoboldDom('Alpha');
        let rejectSlow;
        mockReadPresetDocument.mockImplementationOnce(() => new Promise((_res, rej) => { rejectSlow = rej; }));

        const select = /** @type {HTMLSelectElement} */ (document.getElementById('settings_preset'));
        selectOption(select, '2');
        $(select).triggerHandler('change');

        selectOption(select, '3');
        $(select).triggerHandler('change');
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(kai.kai_settings.preset_settings).toBe('FastOk');
        expect(select.value).toBe('3');

        rejectSlow(new Error('late failure'));
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(kai.kai_settings.preset_settings).toBe('FastOk');
        expect(select.value).toBe('3');
    });
});

describe('NovelAI preset change rollback', () => {
    test('rolls back preset_settings_novel and select value when hydration rejects', async () => {
        setupNovelDom('Alpha');
        mockReadPresetDocument.mockRejectedValueOnce(new Error('HTTP 500'));

        const select = /** @type {HTMLSelectElement} */ (document.getElementById('settings_preset_novel'));
        selectOption(select, '1');
        $(select).triggerHandler('change');
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(nai.nai_settings.preset_settings_novel).toBe('Alpha');
        expect(select.value).toBe('0');
        expect(mockToastrError).toHaveBeenCalledTimes(1);
        expect(mockEmit).not.toHaveBeenCalled();
    });

    test('rolls back when hydration resolves to null/falsy slot', async () => {
        setupNovelDom('Alpha');
        mockReadPresetDocument.mockResolvedValueOnce(null);

        const select = /** @type {HTMLSelectElement} */ (document.getElementById('settings_preset_novel'));
        selectOption(select, '1');
        $(select).triggerHandler('change');
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(nai.nai_settings.preset_settings_novel).toBe('Alpha');
        expect(select.value).toBe('0');
        expect(mockEmit).not.toHaveBeenCalled();
    });

    test('stale failed hydration does not overwrite newer succeeding selection', async () => {
        setupNovelDom('Alpha');
        let rejectSlow;
        mockReadPresetDocument.mockImplementationOnce(() => new Promise((_res, rej) => { rejectSlow = rej; }));

        const select = /** @type {HTMLSelectElement} */ (document.getElementById('settings_preset_novel'));
        selectOption(select, '2');
        $(select).triggerHandler('change');

        selectOption(select, '3');
        $(select).triggerHandler('change');
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(nai.nai_settings.preset_settings_novel).toBe('FastOk');
        expect(select.value).toBe('3');

        rejectSlow(new Error('late failure'));
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(nai.nai_settings.preset_settings_novel).toBe('FastOk');
        expect(select.value).toBe('3');
    });
});
