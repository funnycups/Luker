/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const mockEventSource = {
    on: jest.fn(),
    emit: jest.fn(),
};
const mockExtensionSettings = {
    connectionManager: {
        profiles: [],
        selectedProfile: null,
    },
};
const mockSecretState = {
    api_key_openai: [
        { id: 'sec-1', label: 'Primary Key', active: true },
        { id: 'sec-2', label: 'Backup Key', active: false },
    ],
    api_key_cohere: [
        { id: 'coh-1', label: 'Cohere Key', active: true },
    ],
};

jest.unstable_mockModule('../../public/script.js', () => ({
    event_types: {
        CONNECTION_PROFILE_CREATED: 'CONNECTION_PROFILE_CREATED',
        CONNECTION_PROFILE_UPDATED: 'CONNECTION_PROFILE_UPDATED',
        CONNECTION_PROFILE_DELETED: 'CONNECTION_PROFILE_DELETED',
    },
    eventSource: mockEventSource,
    getRequestHeaders: jest.fn(() => ({})),
    saveSettings: jest.fn(async () => ({ ok: true })),
    saveSettingsDebounced: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: mockExtensionSettings,
}));

jest.unstable_mockModule('../../public/scripts/embedding-service.js', () => ({
    EmbeddingService: {
        listModels: jest.fn(async () => []),
        rerank: jest.fn(async () => []),
        testEmbedding: jest.fn(async () => ({ dimensions: 3 })),
    },
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    Popup: {
        show: {
            confirm: jest.fn(async () => true),
        },
    },
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    uuidv4: jest.fn(() => 'mock-uuid'),
    getUniqueName: jest.fn((base) => base),
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => strings.reduce((acc, s, i) => acc + s + (values[i] ?? ''), ''),
}));

jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    secret_state: mockSecretState,
}));

const selectModule = await import('../../public/scripts/lens-shared/select.js');
const {
    destroyLukerSelectsIn,
    enhanceContainerSelects,
    enhanceLukerSelect,
    syncLukerSelect,
    syncLukerSelectsIn,
} = selectModule;

const {
    mountInlineProfileEditor,
    renderProfileSelect,
} = await import('../../public/scripts/extensions/connection-manager/embed-rerank.js');

function addOptions(selectEl, items) {
    selectEl.textContent = '';
    for (const item of items) {
        const opt = document.createElement('option');
        if (typeof item === 'string') {
            opt.value = item;
            opt.textContent = item;
        } else {
            opt.value = item.value;
            opt.textContent = item.label;
            if (item.selected) opt.selected = true;
        }
        selectEl.appendChild(opt);
    }
}

describe('Plan A+ container select unification', () => {
    const origMatchMedia = window.matchMedia;

    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        window.matchMedia = jest.fn(() => ({ matches: false }));
        mockExtensionSettings.connectionManager.profiles = [];
        mockEventSource.emit.mockClear();
    });

    afterEach(() => {
        destroyLukerSelectsIn(document);
        document.body.innerHTML = '';
        window.matchMedia = origMatchMedia;
    });

    test('enhanceContainerSelects upgrades selects, skips excluded controls, and preserves already-enhanced configs without double-wrapping', () => {
        const container = document.createElement('div');
        container.id = 'rm_api_block';

        const plainSelect = document.createElement('select');
        plainSelect.id = 'plain_api_select';
        addOptions(plainSelect, [
            { value: 'a', label: 'Option A' },
            { value: 'b', label: 'Option B', selected: true },
        ]);

        const hiddenSelect = document.createElement('select');
        hiddenSelect.id = 'featherless_model';
        hiddenSelect.className = 'displayNone';
        addOptions(hiddenSelect, ['model-1']);

        const markedSkip = document.createElement('select');
        markedSkip.id = 'skip_me';
        markedSkip.setAttribute('data-luker-select-skip', '');
        addOptions(markedSkip, ['s1']);

        const customSelect = document.createElement('select');
        customSelect.id = 'model_openrouter_select';
        addOptions(customSelect, [{ value: 'vendor/model', label: 'Vendor Model' }]);

        container.append(plainSelect, hiddenSelect, markedSkip, customSelect);
        document.body.appendChild(container);

        const customRenderOption = jest.fn((item) => {
            const span = document.createElement('span');
            span.className = 'custom-model-row';
            span.textContent = `Custom: ${item.label}`;
            return span;
        });
        enhanceLukerSelect(customSelect, {
            placeholder: 'Pick custom model',
            searchable: true,
            renderOption: customRenderOption,
        });

        const handles = enhanceContainerSelects(container, {
            excludeSelector: '#featherless_model',
            options: { placeholder: 'Generic placeholder' },
        });

        expect(handles).toHaveLength(1);
        expect(handles[0].select).toBe(plainSelect);
        expect(plainSelect.classList.contains('luker-select-native')).toBe(true);
        expect(hiddenSelect.classList.contains('luker-select-native')).toBe(false);
        expect(markedSkip.classList.contains('luker-select-native')).toBe(false);

        // No double wrapping on the already-enhanced select.
        expect(container.querySelectorAll('.luker-select')).toHaveLength(2);
        expect(customSelect.closest('.luker-select')?.parentElement).toBe(container);

        // Custom options remain intact.
        const customTrigger = customSelect.closest('.luker-select')?.querySelector('.luker-select-trigger');
        customTrigger?.click();
        expect(customRenderOption).toHaveBeenCalled();
        expect(document.querySelector('.custom-model-row')?.textContent).toBe('Custom: Vendor Model');
        customSelect.closest('.luker-select')?.querySelector('.luker-select-trigger')?.click();
    });

    test('syncLukerSelect displays placeholder/empty when options are replaced and selectedIndex is -1 without emitting change', () => {
        const pickerWithPlaceholder = document.createElement('select');
        pickerWithPlaceholder.id = 'model_openai_select';
        addOptions(pickerWithPlaceholder, [
            { value: 'gpt-4o', label: 'GPT-4o', selected: true },
            { value: 'gpt-4.1', label: 'GPT-4.1' },
        ]);
        document.body.appendChild(pickerWithPlaceholder);

        const pickerNoPlaceholder = document.createElement('select');
        pickerNoPlaceholder.id = 'model_claude_select';
        addOptions(pickerNoPlaceholder, [
            { value: 'claude-a', label: 'Claude A', selected: true },
        ]);
        document.body.appendChild(pickerNoPlaceholder);

        const changeSpy1 = jest.fn();
        const changeSpy2 = jest.fn();
        pickerWithPlaceholder.addEventListener('change', changeSpy1);
        pickerNoPlaceholder.addEventListener('change', changeSpy2);

        const h1 = enhanceLukerSelect(pickerWithPlaceholder, { placeholder: 'Select a model' });
        const h2 = enhanceLukerSelect(pickerNoPlaceholder);

        // Simulate syncSourceModelInputs replacing options and clearing selection for a custom model id.
        addOptions(pickerWithPlaceholder, [
            { value: 'new-model-1', label: 'New Model 1' },
            { value: 'new-model-2', label: 'New Model 2' },
        ]);
        pickerWithPlaceholder.selectedIndex = -1;
        syncLukerSelect(pickerWithPlaceholder);

        const label1 = h1.trigger.querySelector('.luker-select-trigger__label');
        expect(label1?.textContent).toBe('Select a model');
        expect(label1?.classList.contains('is-placeholder')).toBe(true);
        expect(changeSpy1).not.toHaveBeenCalled();

        addOptions(pickerNoPlaceholder, [
            { value: 'claude-b', label: 'Claude B' },
        ]);
        pickerNoPlaceholder.selectedIndex = -1;
        syncLukerSelect(pickerNoPlaceholder);

        const label2 = h2.trigger.querySelector('.luker-select-trigger__label');
        expect(label2?.textContent).toBe('');
        expect(label2?.classList.contains('is-placeholder')).toBe(true);
        expect(changeSpy2).not.toHaveBeenCalled();
    });

    test('syncLukerSelectsIn updates hydrated selects without firing change events', () => {
        const container = document.createElement('div');
        const selA = document.createElement('select');
        addOptions(selA, ['one', 'two']);
        const selB = document.createElement('select');
        addOptions(selB, ['x', 'y']);
        const plain = document.createElement('select');
        addOptions(plain, ['p1', 'p2']);
        container.append(selA, selB, plain);
        document.body.appendChild(container);

        const hA = enhanceLukerSelect(selA);
        const hB = enhanceLukerSelect(selB);

        const changeA = jest.fn();
        const changeB = jest.fn();
        selA.addEventListener('change', changeA);
        selB.addEventListener('change', changeB);

        selA.value = 'two';
        selB.value = 'y';
        syncLukerSelectsIn(container);

        expect(hA.trigger.querySelector('.luker-select-trigger__label')?.textContent).toBe('two');
        expect(hB.trigger.querySelector('.luker-select-trigger__label')?.textContent).toBe('y');
        expect(changeA).not.toHaveBeenCalled();
        expect(changeB).not.toHaveBeenCalled();
    });

    test('embed/rerank renderProfileSelect syncs enhanced picker and mountInlineProfileEditor enhances and tears down inline selects cleanly', () => {
        const __dirname = path.dirname(fileURLToPath(import.meta.url));
        const jqSource = fs.readFileSync(
            path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
            'utf8',
        );
        const origJQuery = window.jQuery;
        const origDollar = window.$;
        const origGlobalJQuery = globalThis.jQuery;
        const origGlobalDollar = globalThis.$;
        const factory = new Function('window', 'document', jqSource);
        factory.call(window, window, document);
        globalThis.$ = window.$;
        globalThis.jQuery = window.jQuery;

        try {
            mockExtensionSettings.connectionManager.profiles = [
                { id: 'emb-1', mode: 'embed', name: 'Embed One', source: 'openai', 'secret-id': 'sec-1' },
                { id: 'emb-2', mode: 'embed', name: 'Embed Two', source: 'cohere', 'secret-id': 'coh-1' },
            ];

            const picker = document.createElement('select');
            picker.id = 'connection_profiles_embed';
            const editor = document.createElement('div');
            editor.id = 'connection_profile_embed_editor';
            document.body.append(picker, editor);

            const pickerHandle = enhanceLukerSelect(picker);
            renderProfileSelect(picker, 'embed', 'emb-1');
            expect(pickerHandle.trigger.querySelector('.luker-select-trigger__label')?.textContent).toBe('Embed One');

            // Rename profile externally and re-render.
            mockExtensionSettings.connectionManager.profiles[0].name = 'Embed Renamed';
            renderProfileSelect(picker, 'embed', 'emb-1');
            expect(pickerHandle.trigger.querySelector('.luker-select-trigger__label')?.textContent).toBe('Embed Renamed');

            mountInlineProfileEditor(editor, 'embed', 'emb-1');

            const expectedFields = ['source', 'secret-id', 'siliconflow-endpoint', 'vertexai-auth-mode'];
            for (const field of expectedFields) {
                const el = editor.querySelector(`select[data-field="${field}"]`);
                expect(el).not.toBeNull();
                expect(el?.classList.contains('luker-select-native')).toBe(true);
            }

            const secretSelect = editor.querySelector('select[data-field="secret-id"]');
            const secretTriggerLabel = secretSelect?.closest('.luker-select')?.querySelector('.luker-select-trigger__label');
            expect(secretTriggerLabel?.textContent).toBe('Primary Key');

            // Open a popover inside the inline editor, then change source and confirm secret options & trigger sync.
            const sourceSelect = editor.querySelector('select[data-field="source"]');
            const sourceTrigger = sourceSelect?.closest('.luker-select')?.querySelector('.luker-select-trigger');
            sourceTrigger?.click();
            expect(document.querySelectorAll('.luker-select-panel')).toHaveLength(1);

            sourceSelect.value = 'cohere';
            sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
            // Switching source clears cross-source secret references instead of keeping orphan keys.
            expect(secretTriggerLabel?.textContent).toBe('Use active (default)');
            expect(Array.from(secretSelect.options).map((opt) => opt.value)).toEqual(['', 'coh-1']);

            // Switching to another profile destroys old panels cleanly.
            mountInlineProfileEditor(editor, 'embed', 'emb-2');
            expect(document.querySelectorAll('.luker-select-panel')).toHaveLength(0);

            const nextSecretLabel = editor.querySelector('select[data-field="secret-id"]')
                ?.closest('.luker-select')
                ?.querySelector('.luker-select-trigger__label');
            expect(nextSecretLabel?.textContent).toBe('Cohere Key');

            // Clearing editor tears down panels and selects cleanly.
            const nextSourceTrigger = editor.querySelector('select[data-field="source"]')
                ?.closest('.luker-select')
                ?.querySelector('.luker-select-trigger');
            nextSourceTrigger?.click();
            expect(document.querySelectorAll('.luker-select-panel')).toHaveLength(1);

            mountInlineProfileEditor(editor, 'embed', '');
            expect(document.querySelectorAll('.luker-select-panel')).toHaveLength(0);
            expect(editor.innerHTML).toBe('');
        } finally {
            destroyLukerSelectsIn(document);
            window.jQuery = origJQuery;
            window.$ = origDollar;
            globalThis.jQuery = origGlobalJQuery;
            globalThis.$ = origGlobalDollar;
        }
    });
});
