// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';

describe('embed-import-dialog — pure helpers', () => {
    let mod;

    beforeEach(async () => {
        mod = await import('../../public/scripts/skills/embed-import-dialog.js');
    });

    test('formatScopeLabel handles all scope kinds', () => {
        expect(mod.formatScopeLabel({ kind: 'global' })).toBe('global');
        expect(mod.formatScopeLabel({ kind: 'preset', name: 'pj' })).toBe('preset: pj');
        expect(mod.formatScopeLabel({ kind: 'character', characterFile: 'Alice.png' })).toBe('character: Alice.png');
        expect(mod.formatScopeLabel(null)).toBe('unknown');
    });

    test('getEmbeddedSkillsSource pulls payload at the canonical path and rejects malformed shapes', () => {
        const ok = {
            extensions: {
                luker: {
                    embedded_skills_source: {
                        version: 1,
                        items: [{ name: 'a', bundleFormat: 'inline-files-v1', files: [] }],
                    },
                },
            },
        };
        expect(mod.getEmbeddedSkillsSource(ok)).toBeTruthy();
        expect(mod.getEmbeddedSkillsSource(null)).toBeNull();
        expect(mod.getEmbeddedSkillsSource({})).toBeNull();
        expect(mod.getEmbeddedSkillsSource({
            extensions: { luker: { embedded_skills_source: { version: 2, items: [] } } },
        })).toBeNull();
        expect(mod.getEmbeddedSkillsSource({
            extensions: { luker: { embedded_skills_source: { version: 1 } } },
        })).toBeNull();
    });

    test('buildDefaultConflictStrategies picks per-conflict defaults', () => {
        const items = [
            { name: 'a', conflict: 'new' },
            { name: 'b', conflict: 'same' },
            { name: 'c', conflict: 'different' },
            { name: 'd', conflict: 'invalid' },
            { name: null, conflict: 'invalid' },
        ];
        expect(mod.buildDefaultConflictStrategies(items)).toEqual({ a: 'replace', b: 'skip', c: 'skip' });
    });

    test('buildImportTableHtml and buildDialogHtml render conflict states and radio controls', () => {
        const items = [
            { name: 'alpha', conflict: 'new' },
            { name: 'beta', conflict: 'same' },
            { name: 'gamma', conflict: 'different' },
            { name: 'delta', conflict: 'invalid' },
        ];
        const html = mod.buildImportTableHtml(items, (s) => s, (s) => String(s));
        expect(html).toContain('alpha');
        expect(html).toContain('beta');
        expect(html).toContain('gamma');
        expect(html).toContain('delta');
        expect(html).toContain('New (install)');
        expect(html).toContain('Already installed (skip)');
        expect(html).toContain('Different (choose)');
        expect(html).toContain('Invalid (will be ignored)');
        expect(html.match(/type="radio"/g)).toHaveLength(2);

        expect(mod.buildImportTableHtml([], (s) => s, (s) => String(s))).toContain('No skills found');

        const dialogHtml = mod.buildDialogHtml({ kind: 'character', characterFile: 'A.png' }, [{ name: 'x', conflict: 'new' }], (s) => s, (s) => String(s));
        expect(dialogHtml).toContain('character: A.png');
        expect(dialogHtml).toContain('x');
        expect(dialogHtml).toContain('Skills embedded in this asset');
    });

    test('collectConflictStrategies reads checked radio entries from dialog root', () => {
        const items = [
            { name: 'newone', conflict: 'new' },
            { name: 'diff1', conflict: 'different' },
            { name: 'diff2', conflict: 'different' },
        ];
        const makeRadio = (name, value, checked) => ({
            checked,
            value,
            getAttribute: (k) => (k === 'data-skill-import-radio' ? name : null),
        });
        const radios = [
            makeRadio('diff1', 'replace', true),
            makeRadio('diff1', 'skip', false),
            makeRadio('diff2', 'replace', false),
            makeRadio('diff2', 'skip', true),
        ];
        const root = { querySelectorAll: () => radios };
        expect(mod.collectConflictStrategies(root, items)).toEqual({
            newone: 'replace',
            diff1: 'replace',
            diff2: 'skip',
        });
    });
});

function makeContext({
    previewItems = [],
    executeResult = { installed: [], skipped: [] },
    previewError = null,
    executeError = null,
    popupResult = 1,
} = {}) {
    const popupCalls = [];
    const skillsApi = {
        previewExtractEmbed: jest.fn(async () => {
            if (previewError) throw previewError;
            return { items: previewItems };
        }),
        executeExtractEmbed: jest.fn(async () => {
            if (executeError) throw executeError;
            return executeResult;
        }),
    };
    const Popup = class {
        constructor(html, type, _val, opts) {
            this.opts = opts || {};
            this.dlg = { querySelectorAll: () => [] };
            popupCalls.push({ html, type });
        }
        async show() {
            this.opts.onClosing?.({ result: popupResult, dlg: this.dlg });
            return popupResult;
        }
    };
    return {
        skills: skillsApi,
        Popup,
        POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 },
        POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null },
        callGenericPopup: jest.fn(),
        __popupCalls: popupCalls,
        __skillsApi: skillsApi,
    };
}

describe('runEmbedImportFlow', () => {
    let origToastr;

    beforeEach(() => {
        origToastr = global.toastr;
        global.toastr = { info: jest.fn(), success: jest.fn(), error: jest.fn() };
    });

    afterEach(() => {
        global.toastr = origToastr;
    });

    test('preview empty returns installed=[] without showing popup', async () => {
        const { runEmbedImportFlow } = await import('../../public/scripts/skills/embed-import-dialog.js');
        const ctx = makeContext({ previewItems: [] });
        const out = await runEmbedImportFlow({
            context: ctx,
            payload: { version: 1, items: [] },
            targetScope: { kind: 'global' },
        });
        expect(out.installed).toEqual([]);
        expect(ctx.__skillsApi.executeExtractEmbed).not.toHaveBeenCalled();
        expect(ctx.__popupCalls).toHaveLength(0);
    });

    test('confirm installs with default conflict strategies; cancel skips execute', async () => {
        const { runEmbedImportFlow } = await import('../../public/scripts/skills/embed-import-dialog.js');
        const ctx = makeContext({
            previewItems: [
                { name: 'newone', conflict: 'new' },
                { name: 'sameone', conflict: 'same' },
                { name: 'diffone', conflict: 'different' },
            ],
            executeResult: { installed: ['newone'], skipped: ['sameone', 'diffone'] },
        });
        const out = await runEmbedImportFlow({
            context: ctx,
            payload: { version: 1, items: [] },
            targetScope: { kind: 'character', characterFile: 'A.png' },
        });
        expect(ctx.__skillsApi.executeExtractEmbed).toHaveBeenCalledWith(expect.objectContaining({
            targetScope: { kind: 'character', characterFile: 'A.png' },
            conflictStrategies: { newone: 'replace', sameone: 'skip', diffone: 'skip' },
        }));
        expect(out.installed).toEqual(['newone']);
        expect(global.toastr.success).toHaveBeenCalled();

        const cancelCtx = makeContext({ previewItems: [{ name: 'foo', conflict: 'new' }], popupResult: 0 });
        const canceled = await runEmbedImportFlow({
            context: cancelCtx,
            payload: { version: 1, items: [] },
            targetScope: { kind: 'global' },
        });
        expect(canceled.aborted).toBe(true);
        expect(cancelCtx.__skillsApi.executeExtractEmbed).not.toHaveBeenCalled();
    });

    test('preview and execute errors return aborted with error message and toast', async () => {
        const { runEmbedImportFlow } = await import('../../public/scripts/skills/embed-import-dialog.js');
        const prevCtx = makeContext({ previewError: new Error('boom') });
        const prevOut = await runEmbedImportFlow({
            context: prevCtx,
            payload: { version: 1, items: [] },
            targetScope: { kind: 'global' },
        });
        expect(prevOut).toMatchObject({ aborted: true, error: 'boom' });
        expect(prevCtx.__popupCalls).toHaveLength(0);

        const execCtx = makeContext({ previewItems: [{ name: 'x', conflict: 'new' }], executeError: new Error('exec-fail') });
        const execOut = await runEmbedImportFlow({
            context: execCtx,
            payload: { version: 1, items: [] },
            targetScope: { kind: 'global' },
        });
        expect(execOut).toMatchObject({ aborted: true, error: 'exec-fail' });
        expect(global.toastr.error).toHaveBeenCalledTimes(2);
    });
});
