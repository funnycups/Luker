/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import {
    listBuiltinPresetMetas,
    copyBuiltinPresetToLibrary as copyBuiltinPresetToLibraryCore,
    clearBuiltinPresetCache,
} from '../../public/scripts/lib/builtin-presets.js';
import {
    createFeaturePresetsSection,
    isBuiltinPresetImported,
    PRESET_IMPORT_SOURCES,
} from '../../public/scripts/workbench/pages/feature-presets.js';
import { createApiSettingsPage } from '../../public/scripts/workbench/pages/api-settings.js';
import { simpleNavBar } from '../../public/scripts/workbench/ui/components.js';

const META_IDS = listBuiltinPresetMetas().map(m => m.id);

function flush() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

function makeLibrary(initial = []) {
    const names = [...initial];
    return {
        names,
        listLibraryNames: jest.fn(() => [...names]),
        copyToLibrary: jest.fn(async (ref, name) => {
            names.push(name);
            return { saved: true, name };
        }),
        openViewer: jest.fn(async () => {}),
    };
}

function mount(app, deps) {
    const sec = createFeaturePresetsSection(app, deps);
    document.body.appendChild(sec.el);
    sec.paint();
    return sec;
}

function rowFor(sec, id) {
    return sec.el.querySelector(`[data-builtin-preset="${id}"]`);
}

beforeEach(() => {
    document.body.innerHTML = '';
    clearBuiltinPresetCache();
});

describe('workbench feature presets section', () => {
    test('renders one row per real listBuiltinPresetMetas entry, no subtitle text, plus disabled "coming soon" import sources', () => {
        expect(META_IDS).toEqual(expect.arrayContaining(['plugin-only', 'agent-director']));
        const lib = makeLibrary();
        const sec = mount({ toast: jest.fn() }, lib);

        const rows = [...sec.el.querySelectorAll('.wb-fp-row')];
        expect(rows.map(r => r.dataset.builtinPreset)).toEqual(META_IDS);
        for (const meta of listBuiltinPresetMetas()) {
            const row = rowFor(sec, meta.id);
            expect(row.querySelector('.wb-fp-row-name').textContent).toBe(meta.titleKey);
            expect(row.classList.contains('wb-api-card')).toBe(false);
            expect(row.querySelector('.wb-fp-view')).not.toBeNull();
            expect(row.querySelector('.wb-fp-import').textContent).toContain('Import to preset library');
            // 标题下不放解释小字：描述只进 ? 弹窗
            expect(row.textContent).not.toContain(meta.descriptionKey);
            expect(row.querySelector('.wb-note, .wb-api-card-meta, p')).toBeNull();
        }

        expect(sec.el.querySelector('h2').textContent).toBe('Feature presets');
        expect(sec.el.querySelector('.wb-help-btn')).not.toBeNull();

        const srcEls = [...sec.el.querySelectorAll('.wb-fp-src')];
        expect(srcEls.map(s => s.dataset.importSource)).toEqual(PRESET_IMPORT_SOURCES.map(s => s.id));
        expect(srcEls.map(s => s.dataset.importSource)).toEqual(['url', 'file']);
        for (const s of srcEls) {
            const btn = s.querySelector('button');
            expect(btn.disabled).toBe(true);
            expect(btn.title).toBe('Coming soon');
            expect(s.title).toBe('Coming soon');
        }
    });

    test('help dialog lists each preset description from descriptionKey', () => {
        const sec = mount({ toast: jest.fn() }, makeLibrary());
        sec.el.querySelector('.wb-help-btn').click();
        const dlg = document.querySelector('dialog.wb-help-dialog');
        expect(dlg).not.toBeNull();
        for (const meta of listBuiltinPresetMetas()) {
            expect(dlg.textContent).toContain(meta.descriptionKey);
        }
        dlg.remove();
    });

    test('marks presets already in the library (by defaultCopyName, case-insensitive) as imported', () => {
        const [first, second] = listBuiltinPresetMetas();
        expect(isBuiltinPresetImported(first, [first.defaultCopyName.toUpperCase()])).toBe(true);
        expect(isBuiltinPresetImported(first, ['something-else'])).toBe(false);

        const sec = mount({ toast: jest.fn() }, makeLibrary([first.defaultCopyName, 'My preset']));
        expect(rowFor(sec, first.id).dataset.imported).toBe('true');
        expect(rowFor(sec, first.id).textContent).toContain('Imported');
        expect(rowFor(sec, second.id).dataset.imported).toBe('false');
        expect(rowFor(sec, second.id).querySelector('.lw-pilltag')).toBeNull();
    });

    test('imports with defaultCopyName, toasts, notifies and flips to imported', async () => {
        const meta = listBuiltinPresetMetas()[1];
        const lib = makeLibrary();
        const onImported = jest.fn();
        const app = { toast: jest.fn() };
        const sec = mount(app, { ...lib, onImported });

        rowFor(sec, meta.id).querySelector('.wb-fp-import').click();
        await flush();

        expect(lib.copyToLibrary).toHaveBeenCalledWith(meta.ref, meta.defaultCopyName);
        expect(onImported).toHaveBeenCalledWith(meta.defaultCopyName);
        expect(app.toast).toHaveBeenCalledWith(`Imported to preset library as "${meta.defaultCopyName}"`);
        expect(rowFor(sec, meta.id).dataset.imported).toBe('true');
    });

    test('re-importing an imported preset auto-renames via suggestCopyName instead of overwriting', async () => {
        const meta = listBuiltinPresetMetas()[0];
        const lib = makeLibrary([meta.defaultCopyName, `${meta.defaultCopyName} (custom)`]);
        const sec = mount({ toast: jest.fn() }, lib);

        rowFor(sec, meta.id).querySelector('.wb-fp-import').click();
        await flush();

        expect(lib.copyToLibrary).toHaveBeenCalledWith(meta.ref, `${meta.defaultCopyName} (custom 2)`);
    });

    test('cancelled overwrite (saved:false) does not toast success; errors surface as error toast', async () => {
        const meta = listBuiltinPresetMetas()[0];
        const app = { toast: jest.fn() };
        const lib = makeLibrary();
        lib.copyToLibrary.mockResolvedValueOnce({ saved: false, name: meta.defaultCopyName });
        const sec = mount(app, lib);

        rowFor(sec, meta.id).querySelector('.wb-fp-import').click();
        await flush();
        expect(app.toast).not.toHaveBeenCalled();

        lib.copyToLibrary.mockRejectedValueOnce(new Error('OpenAI preset manager is unavailable.'));
        rowFor(sec, meta.id).querySelector('.wb-fp-import').click();
        await flush();
        expect(app.toast).toHaveBeenCalledWith('OpenAI preset manager is unavailable.', { error: true });
        expect(rowFor(sec, meta.id).querySelector('.wb-fp-import').disabled).toBe(false);
    });

    test('view opens the shared viewer with the meta ref and its defaultDeriveMode', async () => {
        const lib = makeLibrary();
        const sec = mount({ toast: jest.fn() }, lib);
        for (const meta of listBuiltinPresetMetas()) {
            rowFor(sec, meta.id).querySelector('.wb-fp-view').click();
            await flush();
            expect(lib.openViewer).toHaveBeenCalledWith(meta.ref, expect.objectContaining({ deriveMode: meta.defaultDeriveMode }));
        }
    });

    test('import sources are a registry: an entry with run() becomes enabled without changing the page', async () => {
        const run = jest.fn(async () => {});
        const sources = [
            { id: 'url', label: () => 'Import from link', iconName: 'globe', run },
            PRESET_IMPORT_SOURCES[1],
        ];
        const app = { toast: jest.fn() };
        const sec = mount(app, { ...makeLibrary(), sources });
        const urlBtn = sec.el.querySelector('[data-import-source="url"] button');
        expect(urlBtn.disabled).toBe(false);
        expect(sec.el.querySelector('[data-import-source="file"] button').disabled).toBe(true);
        urlBtn.click();
        await flush();
        expect(run).toHaveBeenCalledWith(expect.objectContaining({ app }));
    });

    test('end-to-end with the real core copyBuiltinPresetToLibrary: saves into the preset manager without selecting it', async () => {
        const meta = listBuiltinPresetMetas()[0];
        const saved = [];
        const manager = {
            getAllPresets: () => saved.map(s => s.name),
            savePreset: jest.fn(async (name, body, opts) => { saved.push({ name, body, opts }); }),
        };
        const context = { getPresetManager: () => manager };
        const fetchImpl = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({ temperature: 1, prompts: [], prompt_order: [] }),
        }));
        const sec = mount({ toast: jest.fn() }, {
            listLibraryNames: () => manager.getAllPresets(),
            copyToLibrary: (ref, name) => copyBuiltinPresetToLibraryCore(ref, name, { context, fetchImpl }),
            openViewer: jest.fn(),
        });

        rowFor(sec, meta.id).querySelector('.wb-fp-import').click();
        await flush();
        await flush();

        expect(manager.savePreset).toHaveBeenCalledWith(meta.defaultCopyName, expect.objectContaining({ name: meta.defaultCopyName }), { select: false });
        expect(rowFor(sec, meta.id).dataset.imported).toBe('true');
    });
});

describe('API page integration and renamed tab', () => {
    function makeApp(mode = 'simple') {
        return {
            uiMode: () => mode,
            go: jest.fn(),
            toast: jest.fn(),
            getApiConnectionsState: () => ({ available: true, selectedProfileId: '', auxiliaryProfile: '', auxiliaryPreset: '', profiles: [], embedProfiles: [], rerankProfiles: [] }),
            readSplitAuxiliaryModels: () => ({ splitEnabled: false, overrides: {} }),
            source: { listAiChoices: jest.fn(async () => ({ connections: [], presets: [] })) },
        };
    }

    test('full page places Feature presets between saved connections and the guide; wizard embeds omit it', async () => {
        for (const mode of ['simple', 'advanced']) {
            const page = createApiSettingsPage(makeApp(mode), { featurePresets: makeLibrary() });
            document.body.appendChild(page.el);
            page.show();
            await flush();
            const order = [...page.el.children].map(c => c.dataset?.apiSection).filter(Boolean);
            expect(order).toEqual(['assign', 'profiles', 'feature-presets', 'guide']);
            expect(page.el.querySelectorAll('.wb-fp-row')).toHaveLength(META_IDS.length);
            page.destroy();
            page.el.remove();
        }
        for (const embed of ['main', 'aux']) {
            const page = createApiSettingsPage(makeApp(), { embed, featurePresets: makeLibrary() });
            document.body.appendChild(page.el);
            page.show();
            await flush();
            expect(page.el.querySelector('[data-api-section="feature-presets"]')).toBeNull();
            page.destroy();
            page.el.remove();
        }
    });

    test('importing from the page refreshes the preset choices', async () => {
        const app = makeApp();
        const lib = makeLibrary();
        const page = createApiSettingsPage(app, { featurePresets: lib });
        document.body.appendChild(page.el);
        page.show();
        await flush();
        const before = app.source.listAiChoices.mock.calls.length;
        page.el.querySelector(`[data-builtin-preset="${META_IDS[0]}"] .wb-fp-import`).click();
        await flush();
        expect(app.source.listAiChoices.mock.calls.length).toBeGreaterThan(before);
        page.destroy();
    });

    test('simple nav shows the full "API & Feature Presets" label with a compact short label and tooltip', () => {
        const nav = simpleNavBar({ uiMode: () => 'simple', go: jest.fn() }, 'api');
        const btns = [...nav.querySelectorAll('.lw-seg-btn')];
        expect(btns).toHaveLength(4);
        const apiBtn = btns[3];
        expect(apiBtn.querySelector('.lw-seg-label').textContent).toBe('API & Feature Presets');
        expect(apiBtn.querySelector('.lw-seg-label-short').textContent).toBe('API & Presets');
        expect(apiBtn.classList.contains('has-short-label')).toBe(true);
        expect(apiBtn.title).toBe('API & Feature Presets');
        for (const b of btns.slice(0, 3)) {
            expect(b.querySelector('.lw-seg-label-short')).toBeNull();
        }
        expect(simpleNavBar({ uiMode: () => 'advanced' }, 'api')).toBeNull();
    });
});
