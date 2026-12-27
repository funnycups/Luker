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

test('budget and markdown render safely via markdown-it and KaTeX', () => {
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

    const md = renderMarkdown('# Heading\n\n<script>alert(1)</script> **bold `nested`** `code` $K$\n\n- item 1');
    expect(md.querySelector('script')).toBeNull();
    expect(md.querySelector('strong')?.textContent).toBe('bold nested');
    expect(md.querySelector('strong code')?.textContent).toBe('nested');
    expect(md.querySelectorAll('code')[1]?.textContent).toBe('code');
    expect(md.querySelector('.katex')).not.toBeNull();
});
