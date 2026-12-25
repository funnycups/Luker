/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const extension_settings = {
    connectionManager: {
        profiles: [],
        selectedProfile: null,
    },
};

const secret_state = {
    api_key_openai: [
        { id: 'sec-openai-1', label: 'OpenAI Key', active: true },
    ],
    api_key_cohere: [
        { id: 'sec-cohere-1', label: 'Cohere Key', active: true },
    ],
};

const mockEventSource = { emit: jest.fn() };
const mockSaveSettingsDebounced = jest.fn();
const mockListModels = jest.fn();

jest.unstable_mockModule('../../public/script.js', () => ({
    event_types: {
        CONNECTION_PROFILE_CREATED: 'connection_profile_created',
        CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
        CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
    },
    eventSource: mockEventSource,
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
    saveSettings: jest.fn(async () => ({ ok: true })),
    saveSettingsDebounced: mockSaveSettingsDebounced,
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings,
}));

jest.unstable_mockModule('../../public/scripts/embedding-service.js', () => ({
    EmbeddingService: {
        listModels: mockListModels,
    },
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    Popup: { show: { confirm: jest.fn(async () => true) } },
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    uuidv4: () => 'uuid-stub',
    getUniqueName: (name) => name,
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => strings.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), ''),
}));

jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    secret_state,
}));

const { destroyLukerSelectsIn } = await import('../../public/scripts/lens-shared/select.js');
const { mountInlineProfileEditor } = await import('../../public/scripts/extensions/connection-manager/embed-rerank.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const jqSource = fs.readFileSync(
    path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
    'utf8',
);

async function flushMicrotasks() {
    await Promise.resolve();
    await Promise.resolve();
}

describe('embed/rerank fetched model picker', () => {
    const origMatchMedia = window.matchMedia;

    beforeAll(() => {
        const factory = new Function('window', 'document', jqSource);
        factory.call(window, window, document);
        globalThis.$ = window.$;
        globalThis.jQuery = window.jQuery;
    });

    beforeEach(() => {
        window.matchMedia = jest.fn(() => ({ matches: false }));
        document.head.innerHTML = '';
        document.body.innerHTML = '<div id="editor"></div>';
        extension_settings.connectionManager.profiles = [];
        mockEventSource.emit.mockClear();
        mockSaveSettingsDebounced.mockClear();
        mockListModels.mockReset();
        globalThis.toastr = {
            error: jest.fn(),
            info: jest.fn(),
            warning: jest.fn(),
        };
    });

    afterEach(() => {
        destroyLukerSelectsIn(document);
        document.body.innerHTML = '';
        window.matchMedia = origMatchMedia;
    });

    test('renders model label separately from fetch button so clicking fetch does not trigger label focus on the text input', () => {
        const profile = {
            id: 'embed-1',
            mode: 'embed',
            name: 'embedding',
            source: 'openai',
            model: '',
        };
        extension_settings.connectionManager.profiles = [profile];

        const container = document.getElementById('editor');
        mountInlineProfileEditor(container, 'embed', 'embed-1');

        const modelRow = container.querySelector('[data-row="model"]');
        const modelInput = container.querySelector('input[data-field="model"]');
        const fetchButton = container.querySelector('[data-action="fetch-models"]');
        const modelLabel = modelRow?.querySelector('label');

        expect(modelRow?.tagName).not.toBe('LABEL');
        expect(modelLabel?.getAttribute('for')).toBe(modelInput?.id);
        expect(fetchButton?.tagName).toBe('BUTTON');
        expect(fetchButton?.getAttribute('type')).toBe('button');
        expect(fetchButton?.closest('label')).toBeNull();
        expect(modelInput?.hasAttribute('list')).toBe(false);
    });

    test('fetches models in embed and rerank modes, opens searchable luker-select, and persists picked model', async () => {
        const embedProfile = {
            id: 'embed-open-1',
            mode: 'embed',
            name: 'embedding',
            source: 'openai',
            model: '',
        };
        const rerankProfile = {
            id: 'rerank-open-1',
            mode: 'rerank',
            name: 'rerank',
            source: 'custom',
            'api-url': 'https://rerank.example/v1/rerank',
            model: '',
        };
        extension_settings.connectionManager.profiles = [embedProfile, rerankProfile];

        mockListModels.mockResolvedValueOnce([
            { id: 'text-embedding-3-small', name: 'Text Embedding 3 Small' },
            { id: 'text-embedding-3-large', name: 'text-embedding-3-large' },
            { id: 'text-embedding-3-small', name: 'Duplicate' },
        ]);

        const container = document.getElementById('editor');
        mountInlineProfileEditor(container, 'embed', 'embed-open-1');

        const pickerRow = container.querySelector('[data-role="model-picker-row"]');
        const pickerSelect = container.querySelector('select[data-role="model-picker"]');
        const modelInput = container.querySelector('input[data-field="model"]');
        const fetchButton = container.querySelector('[data-action="fetch-models"]');

        expect(pickerRow?.hidden).toBe(true);

        fetchButton.click();
        await flushMicrotasks();

        expect(mockListModels).toHaveBeenCalledWith(expect.objectContaining({
            mode: 'embed',
            profile: expect.objectContaining({ id: 'embed-open-1', source: 'openai' }),
        }));
        expect(pickerRow?.hidden).toBe(false);
        expect(Array.from(pickerSelect.options).map(o => ({ value: o.value, text: o.textContent }))).toEqual([
            { value: 'text-embedding-3-small', text: 'Text Embedding 3 Small (text-embedding-3-small)' },
            { value: 'text-embedding-3-large', text: 'text-embedding-3-large' },
        ]);

        // Panel opens automatically with search input after fetch.
        const panel = document.querySelector('.luker-select-panel');
        expect(panel).not.toBeNull();
        expect(panel?.querySelector('.luker-select-search__input')).not.toBeNull();

        // Pick second option from the opened dropdown panel.
        const largeOptionBtn = panel?.querySelector('[data-value="text-embedding-3-large"]');
        expect(largeOptionBtn).not.toBeNull();
        largeOptionBtn.click();

        expect(modelInput.value).toBe('text-embedding-3-large');
        expect(embedProfile.model).toBe('text-embedding-3-large');
        expect(mockSaveSettingsDebounced).toHaveBeenCalled();
        expect(mockEventSource.emit).toHaveBeenCalledWith(
            'connection_profile_updated',
            expect.objectContaining({ id: 'embed-open-1' }),
            expect.objectContaining({ id: 'embed-open-1', model: 'text-embedding-3-large' }),
        );

        // Verify rerank mode works identically.
        mockListModels.mockResolvedValueOnce([
            { id: 'bge-reranker-v2-m3' },
            { id: 'jina-reranker-v2' },
        ]);
        mountInlineProfileEditor(container, 'rerank', 'rerank-open-1');
        container.querySelector('[data-action="fetch-models"]').click();
        await flushMicrotasks();

        const rerankPanel = document.querySelector('.luker-select-panel');
        expect(rerankPanel).not.toBeNull();
        rerankPanel?.querySelector('[data-value="bge-reranker-v2-m3"]')?.click();
        expect(rerankProfile.model).toBe('bge-reranker-v2-m3');
    });

    test('preserves custom manual model input without overwriting it and mirrors input changes into picker selection', async () => {
        const profile = {
            id: 'embed-custom-1',
            mode: 'embed',
            name: 'custom-embed',
            source: 'openai',
            model: 'my-proxy-embed-model',
        };
        extension_settings.connectionManager.profiles = [profile];
        mockListModels.mockResolvedValueOnce([
            { id: 'text-embedding-3-small' },
            { id: 'text-embedding-3-large' },
        ]);

        const container = document.getElementById('editor');
        mountInlineProfileEditor(container, 'embed', 'embed-custom-1');

        const modelInput = container.querySelector('input[data-field="model"]');
        const pickerSelect = container.querySelector('select[data-role="model-picker"]');
        const triggerLabel = pickerSelect.closest('.luker-select')?.querySelector('.luker-select-trigger__label');

        container.querySelector('[data-action="fetch-models"]').click();
        await flushMicrotasks();

        // Custom model ID in text input is preserved and picker stays unselected with fetched count placeholder.
        expect(modelInput.value).toBe('my-proxy-embed-model');
        expect(pickerSelect.selectedIndex).toBe(-1);
        expect(triggerLabel?.textContent).toBe('Select a fetched model (2)');
        expect(triggerLabel?.classList.contains('is-placeholder')).toBe(true);

        // Typing a matching model ID highlights it in the picker.
        modelInput.value = 'text-embedding-3-large';
        modelInput.dispatchEvent(new Event('input', { bubbles: true }));
        expect(pickerSelect.value).toBe('text-embedding-3-large');
        expect(triggerLabel?.textContent).toBe('text-embedding-3-large');

        // Typing a non-matching custom model ID clears picker highlight back to placeholder.
        modelInput.value = 'another-custom-model';
        modelInput.dispatchEvent(new Event('input', { bubbles: true }));
        expect(pickerSelect.selectedIndex).toBe(-1);
        expect(triggerLabel?.textContent).toBe('Select a fetched model (2)');
    });

    test('switching source clears fetched model picker and ignores stale in-flight fetch responses', async () => {
        const profile = {
            id: 'embed-race-1',
            mode: 'embed',
            name: 'race-embed',
            source: 'openai',
            model: 'text-embedding-3-small',
        };
        extension_settings.connectionManager.profiles = [profile];

        let resolveFirstFetch;
        mockListModels.mockImplementationOnce(() => new Promise((resolve) => {
            resolveFirstFetch = resolve;
        }));

        const container = document.getElementById('editor');
        mountInlineProfileEditor(container, 'embed', 'embed-race-1');

        const sourceSelect = container.querySelector('select[data-field="source"]');
        const fetchButton = container.querySelector('[data-action="fetch-models"]');
        const pickerRow = container.querySelector('[data-role="model-picker-row"]');
        const pickerSelect = container.querySelector('select[data-role="model-picker"]');

        // Start fetch for OpenAI, confirm button is disabled/busy and ignores re-entrant click.
        fetchButton.click();
        expect(fetchButton.disabled).toBe(true);
        expect(fetchButton.getAttribute('aria-busy')).toBe('true');
        fetchButton.click();
        expect(mockListModels).toHaveBeenCalledTimes(1);

        // Switch source to Cohere while OpenAI fetch is still in flight.
        sourceSelect.value = 'cohere';
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));

        expect(fetchButton.disabled).toBe(false);
        expect(pickerRow.hidden).toBe(true);

        // Resolve stale OpenAI fetch; it must not populate or open picker for Cohere.
        resolveFirstFetch([{ id: 'text-embedding-3-large' }]);
        await flushMicrotasks();

        expect(pickerRow.hidden).toBe(true);
        expect(pickerSelect.options).toHaveLength(0);
        expect(document.querySelector('.luker-select-panel')).toBeNull();
    });

    test('handles empty results by hiding picker and keeps existing picker options when a subsequent fetch fails', async () => {
        const profile = {
            id: 'embed-err-1',
            mode: 'embed',
            name: 'err-embed',
            source: 'openai',
            model: '',
        };
        extension_settings.connectionManager.profiles = [profile];

        const container = document.getElementById('editor');
        mountInlineProfileEditor(container, 'embed', 'embed-err-1');

        const fetchButton = container.querySelector('[data-action="fetch-models"]');
        const pickerRow = container.querySelector('[data-role="model-picker-row"]');
        const pickerSelect = container.querySelector('select[data-role="model-picker"]');

        // First fetch succeeds.
        mockListModels.mockResolvedValueOnce([{ id: 'text-embedding-3-small' }]);
        fetchButton.click();
        await flushMicrotasks();
        expect(pickerRow.hidden).toBe(false);
        expect(pickerSelect.options).toHaveLength(1);

        // Second fetch fails: surfaces error toast and preserves previously fetched options.
        mockListModels.mockRejectedValueOnce(new Error('Network down'));
        fetchButton.click();
        await flushMicrotasks();
        expect(globalThis.toastr.error).toHaveBeenCalledWith('Network down', 'Failed to fetch models');
        expect(pickerRow.hidden).toBe(false);
        expect(pickerSelect.options).toHaveLength(1);

        // Third fetch returns empty list: hides picker and informs user.
        mockListModels.mockResolvedValueOnce([]);
        fetchButton.click();
        await flushMicrotasks();
        expect(globalThis.toastr.info).toHaveBeenCalledWith('The source returned no models.');
        expect(pickerRow.hidden).toBe(true);
        expect(pickerSelect.options).toHaveLength(0);
    });
});
