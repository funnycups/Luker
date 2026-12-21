/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, beforeEach, afterEach, jest } from '@jest/globals';

import { saveSettingsChecked } from '../../public/scripts/lens-shared/model/patch.js';
import { createHistory as rawCreateHistory } from '../../public/scripts/extensions/workbench/model/history.js';
import { buildBudget, budgetNote } from '../../public/scripts/extensions/workbench/model/budget.js';
import { renderMarkdown } from '../../public/scripts/extensions/workbench/ui/markdown.js';
import { createMemoryStorage } from '../../public/scripts/run-panel/recorder.js';

const createdHistories = [];
function createHistory(...args) {
    const inst = rawCreateHistory(...args);
    createdHistories.push(inst);
    return inst;
}
afterEach(() => {
    while (createdHistories.length) createdHistories.pop()?.destroy?.();
});

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

beforeEach(() => {
    document.body.innerHTML = '';
    globalThis.toastr = { error: jest.fn(), warning: jest.fn(), info: jest.fn() };
    jest.restoreAllMocks();
});

test('failing undo keeps history entry marked not undone and retryable', async () => {
    let shouldFail = true;
    const history = createHistory(createMemoryStorage());
    const id = history.record({
        ws: 'preset',
        title: 't',
        undo: async () => {
            if (shouldFail) throw new Error('undo failed');
        },
    });
    await expect(history.undo(id)).rejects.toThrow('undo failed');
    expect(history.list()[0].undone).toBe(false);
    expect(history.canUndo(id)).toBe(true);
    shouldFail = false;
    await history.undo(id);
    expect(history.list()[0].undone).toBe(true);
});

test('saveSettingsChecked fails if onSaved never fires and succeeds when onSaved fires', async () => {
    await expect(saveSettingsChecked({ saveSettings: async () => {} })).rejects.toMatchObject({ code: 'write-failed' });
    await expect(saveSettingsChecked({ saveSettings: async (_, options) => options.onSaved() })).resolves.toBeUndefined();
});

test('writeExtensionField with requireSaved keeps in-memory character unmutated on server failure and mutates + mirrors on success', async () => {
    const mockContext = {
        characterId: 0,
        characters: [],
    };
    const noop = () => {};

    jest.unstable_mockModule('fflate', () => ({
        gzipSync: (x) => x,
        gzip: (x, cb) => cb?.(null, x),
    }));
    jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
        delay: async () => {},
        equalsIgnoreCaseAndAccents: (a, b) => a === b,
        escapeHtml: (s) => String(s ?? ''),
        isSubsetOf: () => false,
        sanitizeSelector: (s) => s,
        versionCompare: () => 0,
        setValueByPath: (obj, path, val) => {
            const parts = String(path).split('.');
            let cur = obj;
            for (let i = 0; i < parts.length - 1; i++) {
                if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
                cur = cur[parts[i]];
            }
            cur[parts[parts.length - 1]] = val;
        },
        deleteValueByPath: (obj, path) => {
            const parts = String(path).split('.');
            let cur = obj;
            for (let i = 0; i < parts.length - 1; i++) {
                if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') return;
                cur = cur[parts[i]];
            }
            delete cur[parts[parts.length - 1]];
        },
    }));
    jest.unstable_mockModule('../../public/script.js', () => ({
        eventSource: { on: noop, off: noop, emit: async () => {} },
        event_types: {},
        saveSettings: async () => {},
        saveSettingsDebounced: noop,
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        animation_duration: 0,
        EXTENSIONS_CLIENT_VERSION: '1.0.0',
        buildObjectPatchOperationsAsync: async () => [],
        buildObjectPatchOperations: () => [],
        cloneAsJsonWire: (v) => clone(v),
        ensureFullSettingsLoaded: async () => {},
    }));
    jest.unstable_mockModule('../../public/scripts/st-context.js', () => ({
        getContext: () => mockContext,
    }));
    jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
        POPUP_RESULT: {},
        POPUP_TYPE: {},
        Popup: class {},
        callGenericPopup: async () => {},
    }));
    jest.unstable_mockModule('../../public/scripts/templates.js', () => ({
        renderTemplate: async () => '',
        renderTemplateAsync: async () => '',
    }));
    jest.unstable_mockModule('../../public/scripts/user.js', () => ({
        isAdmin: () => false,
    }));
    jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
        addLocaleData: noop,
        getCurrentLocale: () => 'en',
        t: (strings, ...values) => String.raw(strings, ...values),
    }));
    jest.unstable_mockModule('../../public/scripts/util/AccountStorage.js', () => ({
        accountStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    }));
    jest.unstable_mockModule('../../public/scripts/state-resource.js', () => ({
        invalidateStateResources: noop,
        readStateEnvelope: async () => ({ ok: true, state: null }),
    }));

    const { writeExtensionField } = await import('../../public/scripts/extensions.js');

    const jsonInput = document.createElement('input');
    jsonInput.id = 'character_json_data';
    document.body.appendChild(jsonInput);
    const prevDollar = globalThis.$;
    globalThis.$ = (sel) => {
        const el = typeof sel === 'string' ? document.querySelector(sel) : sel;
        return {
            val: (next) => {
                if (next !== undefined) {
                    if (el) el.value = next;
                    return undefined;
                }
                return el?.value ?? '';
            },
        };
    };

    const initialJson = JSON.stringify({ data: { extensions: { existing: 'keep' } } });
    const character = {
        avatar: 'Aqua.png',
        data: { extensions: { existing: 'keep' } },
        json_data: initialJson,
    };
    mockContext.characters = [character];
    mockContext.characterId = 0;
    jsonInput.value = initialJson;

    const prevFetch = globalThis.fetch;
    try {
        // 1. Server fails -> rejects, and neither character.data.extensions nor character.json_data nor DOM is mutated
        globalThis.fetch = jest.fn(async () => ({ ok: false, status: 500, statusText: 'Server Error' }));
        await expect(writeExtensionField(0, 'wb_test', { count: 1 }, { requireSaved: true }))
            .rejects.toThrow('Failed to save extension field (500): Server Error');
        expect(character.data.extensions.wb_test).toBeUndefined();
        expect(character.data.extensions.existing).toBe('keep');
        expect(character.json_data).toBe(initialJson);
        expect(jsonInput.value).toBe(initialJson);

        // 2. Missing character -> rejects
        await expect(writeExtensionField(99, 'wb_test', { count: 1 }, { requireSaved: true }))
            .rejects.toThrow('Character not found');

        // 3. Server succeeds -> mutates character.data.extensions, character.json_data, and mirrors #character_json_data
        globalThis.fetch = jest.fn(async () => ({ ok: true, status: 200, statusText: 'OK' }));
        await writeExtensionField(0, 'wb_test', { count: 2 }, { requireSaved: true });
        expect(character.data.extensions.wb_test).toEqual({ count: 2 });
        expect(JSON.parse(character.json_data).data.extensions.wb_test).toEqual({ count: 2 });
        expect(JSON.parse(jsonInput.value).data.extensions.wb_test).toEqual({ count: 2 });

        // 4. Undefined avatars must not spuriously mirror to #character_json_data
        const avatarless = {
            data: { extensions: {} },
            json_data: JSON.stringify({ data: { extensions: {} } }),
        };
        mockContext.characters = [avatarless];
        jsonInput.value = 'untouched';
        await writeExtensionField(0, 'wb_test', { count: 3, gone: '__@@UNSET@@__', items: [{ id: 1, stale: '__@@UNSET@@__' }] }, { requireSaved: true });
        expect(avatarless.data.extensions.wb_test).toEqual({ count: 3, items: [{ id: 1 }] });
        expect(JSON.parse(avatarless.json_data).data.extensions.wb_test).toEqual({ count: 3, items: [{ id: 1 }] });
        expect(jsonInput.value).toBe('untouched');
    } finally {
        globalThis.fetch = prevFetch;
        globalThis.$ = prevDollar;
    }
});

test('history.js surfaces localStorage quota errors and preserves existing stored entries', () => {
    const backing = createMemoryStorage();
    let throwQuota = false;
    const quotaStorage = {
        getItem: (k) => backing.getItem(k),
        setItem: (k, v) => {
            if (throwQuota) {
                throw new DOMException('Quota exceeded', 'QuotaExceededError');
            }
            backing.setItem(k, v);
        },
        removeItem: (k) => backing.removeItem(k),
    };

    const errors = [];
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const history = createHistory(quotaStorage, { onError: (err) => errors.push(err) });
    history.record({ ws: 'memory', title: 'first' });
    const snapshotBeforeQuota = backing.getItem('workbench.history.v1');
    expect(JSON.parse(snapshotBeforeQuota)).toHaveLength(1);

    throwQuota = true;
    let notified = 0;
    history.subscribe(() => { notified += 1; });
    history.record({ ws: 'memory', title: 'second' });

    expect(errors).toHaveLength(1);
    expect(errors[0].type).toBe('quota');
    expect(history.getStorageError()?.type).toBe('quota');
    expect(consoleSpy).toHaveBeenCalled();
    expect(globalThis.toastr.error).toHaveBeenCalled();
    expect(notified).toBe(1);
    expect(backing.getItem('workbench.history.v1')).toBe(snapshotBeforeQuota);
});

test('history.js surfaces corrupted JSON and never overwrites existing storage', () => {
    const backing = createMemoryStorage();
    backing.setItem('workbench.history.v1', '{broken json!');
    const errors = [];
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const history = createHistory(backing, { onError: (err) => errors.push(err) });
    expect(errors).toHaveLength(1);
    expect(errors[0].type).toBe('parse');
    expect(history.getStorageError()?.type).toBe('parse');
    expect(consoleSpy).toHaveBeenCalled();
    expect(globalThis.toastr.error).toHaveBeenCalled();

    history.record({ ws: 'preset', title: 'attempt' });
    expect(backing.getItem('workbench.history.v1')).toBe('{broken json!');
});

test('budget and markdown render safely without innerHTML', () => {
    const budget = buildBudget({
        this_main_api: 'openai',
        finalPromptTokens: 2000,
        thisPrompt_max_context: 4000,
        oaiPromptTokens: 800,
        charDescriptionTokens: 200,
        worldInfoStringTokens: 500,
        ActualChatHistoryTokens: 700,
    }, { memory: 300 });
    expect(budget.total).toBe(2000);
    expect(budget.parts.find(p => p.key === 'memory')?.tokens).toBe(300);
    expect(budget.parts.find(p => p.key === 'world')?.tokens).toBe(200);
    expect(budgetNote(budget, [100, 100, 100, 100, 100])).toBe('');

    const md = renderMarkdown('# Heading\n\n<script>alert(1)</script> **bold** `code`\n\n- item 1');
    expect(md.querySelector('script')).toBeNull();
    expect(md.querySelector('b')?.textContent).toBe('bold');
    expect(md.querySelector('code')?.textContent).toBe('code');
});
