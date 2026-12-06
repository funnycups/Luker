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
    importPresetFromUrlToLibrary,
    importPresetJsonFileToLibrary,
    isBuiltinPresetImported,
    PRESET_IMPORT_SOURCES,
} from '../../public/scripts/extensions/workbench/pages/feature-presets.js';
import { createApiSettingsPage } from '../../public/scripts/extensions/workbench/pages/api-settings.js';
import { simpleNavBar } from '../../public/scripts/extensions/workbench/ui/components.js';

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
    test('renders one row per real listBuiltinPresetMetas entry with role tag, no subtitle text, and active file upload button (no disabled placeholders)', () => {
        expect(META_IDS).toEqual(expect.arrayContaining(['plugin-only', 'agent-director']));
        const lib = makeLibrary();
        const sec = mount({ toast: jest.fn() }, lib);

        const rows = [...sec.el.querySelectorAll('.wb-fp-row')];
        expect(rows.map(r => r.dataset.builtinPreset)).toEqual(META_IDS);
        for (const meta of listBuiltinPresetMetas()) {
            const row = rowFor(sec, meta.id);
            expect(row.querySelector('.wb-fp-row-name').textContent).toBe(meta.titleKey);
            expect(row.querySelector('.wb-fp-role-tag')).not.toBeNull();
            expect(row.classList.contains('wb-api-card')).toBe(false);
            expect(row.querySelector('.wb-fp-view')).not.toBeNull();
            expect(row.querySelector('.wb-fp-import').textContent).toContain('Import to preset library');
            // 标题下不放解释小字：描述只进 ? 弹窗
            expect(row.textContent).not.toContain(meta.descriptionKey);
            expect(row.querySelector('.wb-note, .wb-api-card-meta, p')).toBeNull();
        }
        expect(rowFor(sec, 'plugin-only').querySelector('.wb-fp-role-tag').textContent).toBe('Tools default');
        expect(rowFor(sec, 'agent-director').querySelector('.wb-fp-role-tag').textContent).toBe('Director default');

        expect(sec.el.querySelector('h2').textContent).toBe('Feature presets');
        expect(sec.el.querySelector('.wb-help-btn')).not.toBeNull();

        const srcEls = [...sec.el.querySelectorAll('.wb-fp-src')];
        expect(srcEls.map(s => s.dataset.importSource)).toEqual(PRESET_IMPORT_SOURCES.map(s => s.id));
        expect(srcEls.map(s => s.dataset.importSource)).toEqual(['url', 'file']);
        for (const s of srcEls) {
            const btn = s.querySelector('button');
            expect(btn.disabled).toBe(false);
            expect(btn.title).not.toBe('Coming soon');
            expect(s.dataset.ready).toBe('true');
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
        expect(app.toast).toHaveBeenCalledWith(`Imported to preset library as "${meta.defaultCopyName}" (main preset unchanged)`);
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

    test('import sources are a registry: entries with run() are enabled and entries without run() stay disabled', async () => {
        const run = jest.fn(async () => ({ saved: true, name: 'Remote Preset' }));
        const onImported = jest.fn();
        const sources = [
            { id: 'url', label: () => 'Import from link', iconName: 'globe', run },
            { id: 'future', label: () => 'Future source', iconName: 'upload', run: null },
        ];
        const app = { toast: jest.fn() };
        const sec = mount(app, { ...makeLibrary(), sources, onImported });
        const urlBtn = sec.el.querySelector('[data-import-source="url"] button');
        const futureBtn = sec.el.querySelector('[data-import-source="future"] button');
        expect(urlBtn.disabled).toBe(false);
        expect(futureBtn.disabled).toBe(true);
        expect(futureBtn.title).toBe('Coming soon');
        urlBtn.click();
        await flush();
        expect(run).toHaveBeenCalledWith(expect.objectContaining({ app }));
        expect(onImported).toHaveBeenCalledWith('Remote Preset');
    });

    test('importPresetJsonFileToLibrary strips connection fields, saves with select:false, handles overwrite prompts, and rejects invalid/unsafe JSON', async () => {
        const saved = [];
        const manager = {
            getAllPresets: () => saved.map(s => s.name),
            savePreset: jest.fn(async (name, body, opts) => {
                const idx = saved.findIndex(s => s.name === name);
                if (idx >= 0) saved[idx] = { name, body, opts };
                else saved.push({ name, body, opts });
            }),
        };
        const context = { getPresetManager: () => manager };
        const confirmOverwrite = jest.fn(async () => false);

        const raw = JSON.stringify({
            temperature: 0.7,
            openai_model: 'gpt-4o',
            custom_url: 'https://secret.example.com/v1',
            reverse_proxy: 'https://proxy.example.com',
            proxy_password: 'sk-should-be-stripped',
            prompts: [{ identifier: 'main', content: 'clean tool prompt' }],
        });

        // 首次导入：去掉 .json 后缀、剥离连接与密钥字段、严格 select: false 不切主聊天预设
        const res1 = await importPresetJsonFileToLibrary('My Tool Preset.json', raw, { context, confirmOverwrite });
        expect(res1).toEqual({ saved: true, name: 'My Tool Preset' });
        expect(confirmOverwrite).not.toHaveBeenCalled();
        expect(manager.savePreset).toHaveBeenCalledWith(
            'My Tool Preset',
            expect.objectContaining({ name: 'My Tool Preset', temperature: 0.7 }),
            { select: false },
        );
        expect(saved[0].body).not.toHaveProperty('openai_model');
        expect(saved[0].body).not.toHaveProperty('custom_url');
        expect(saved[0].body).not.toHaveProperty('reverse_proxy');
        expect(saved[0].body).not.toHaveProperty('proxy_password');

        // 同名撞名取消覆盖
        const res2 = await importPresetJsonFileToLibrary('my tool preset.json', raw, { context, confirmOverwrite });
        expect(confirmOverwrite).toHaveBeenCalledWith('my tool preset');
        expect(res2).toEqual({ saved: false, name: 'my tool preset' });
        expect(manager.savePreset).toHaveBeenCalledTimes(1);

        // 同名撞名确认覆盖，依然传 select: false
        confirmOverwrite.mockResolvedValueOnce(true);
        const res3 = await importPresetJsonFileToLibrary('My Tool Preset.json', raw, { context, confirmOverwrite });
        expect(res3).toEqual({ saved: true, name: 'My Tool Preset' });
        expect(manager.savePreset).toHaveBeenCalledTimes(2);
        expect(manager.savePreset).toHaveBeenLastCalledWith('My Tool Preset', expect.any(Object), { select: false });

        // 非法输入与安全边界拦截
        await expect(importPresetJsonFileToLibrary('empty.json', '   ', { context })).rejects.toThrow('Preset file is empty');
        await expect(importPresetJsonFileToLibrary('bad.json', '{not json', { context })).rejects.toThrow('Preset file is not valid JSON');
        await expect(importPresetJsonFileToLibrary('arr.json', '[1,2]', { context })).rejects.toThrow('Preset file must be a JSON object');
        await expect(importPresetJsonFileToLibrary('proto.json', '{"__proto__":{"polluted":1}}', { context })).rejects.toThrow('Preset file must be a JSON object');
        await expect(importPresetJsonFileToLibrary('luker:builtin:plugin-only.json', '{}', { context })).rejects.toThrow('This preset name is reserved by Luker');
        await expect(importPresetJsonFileToLibrary('luker:current-preset.json', '{}', { context })).rejects.toThrow('This preset name is reserved by Luker');
    });

    test('clicking "Upload preset file" reads chosen JSON file, toasts non-activating notice, and notifies onImported', async () => {
        const app = { toast: jest.fn() };
        const importFile = jest.fn(async (fileName) => ({ saved: true, name: fileName.replace(/\.json$/i, '') }));
        const onImported = jest.fn();
        const sec = mount(app, { ...makeLibrary(), importFile, onImported });

        const clickSpy = jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
        try {
            sec.el.querySelector('[data-import-source="file"] button').click();
            const fileInput = document.querySelector('input[data-wb-fp-file-input="true"]');
            expect(fileInput).not.toBeNull();
            expect(clickSpy).toHaveBeenCalledTimes(1);

            const fakeFile = { name: 'Custom Director.json', text: async () => '{"temperature":0.8}' };
            Object.defineProperty(fileInput, 'files', { value: [fakeFile], configurable: true });
            fileInput.dispatchEvent(new Event('change'));
            await flush();
            await flush();

            expect(importFile).toHaveBeenCalledWith('Custom Director.json', '{"temperature":0.8}');
            expect(app.toast).toHaveBeenCalledWith('Imported to preset library as "Custom Director" (main preset unchanged)');
            expect(onImported).toHaveBeenCalledWith('Custom Director');
            expect(document.querySelector('input[data-wb-fp-file-input="true"]')).toBeNull();
        } finally {
            clickSpy.mockRestore();
        }
    });

    test('importPresetFromUrlToLibrary calls /api/presets/import-url, strips secrets, and saves with select:false', async () => {
        const saved = [];
        const manager = {
            getAllPresets: () => saved.map(s => s.name),
            savePreset: jest.fn(async (name, body, opts) => { saved.push({ name, body, opts }); }),
        };
        const context = {
            getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok-123' }),
            getPresetManager: () => manager,
        };
        const fetchImpl = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                ok: true,
                suggestedName: 'Remote Tool Preset',
                preset: {
                    temperature: 0.6,
                    openai_model: 'gpt-4o',
                    proxy_password: 'sk-remote-secret',
                    prompts: [{ identifier: 'main', content: 'from link' }],
                },
            }),
        }));

        const res = await importPresetFromUrlToLibrary('https://github.com/user/repo/blob/main/tool.json', {
            context,
            fetchImpl,
            confirmOverwrite: jest.fn(async () => true),
        });
        expect(res).toEqual({ saved: true, name: 'Remote Tool Preset' });
        expect(fetchImpl).toHaveBeenCalledWith('/api/presets/import-url', expect.objectContaining({
            method: 'POST',
            headers: expect.objectContaining({ 'X-CSRF-Token': 'tok-123', 'Content-Type': 'application/json' }),
        }));
        expect(manager.savePreset).toHaveBeenCalledWith(
            'Remote Tool Preset',
            expect.objectContaining({ name: 'Remote Tool Preset', temperature: 0.6 }),
            { select: false },
        );
        expect(saved[0].body).not.toHaveProperty('openai_model');
        expect(saved[0].body).not.toHaveProperty('proxy_password');

        // Rejects non-http(s) URLs before issuing fetch
        await expect(importPresetFromUrlToLibrary('file:///etc/passwd', { context, fetchImpl }))
            .rejects.toThrow('Invalid preset URL');
    });

    test('clicking "Import from link" opens URL dialog, submits link, toasts non-activating notice, and notifies onImported', async () => {
        const app = { toast: jest.fn() };
        const importUrl = jest.fn(async () => ({ saved: true, name: 'Link Director' }));
        const onImported = jest.fn();
        const sec = mount(app, { ...makeLibrary(), importUrl, onImported });

        sec.el.querySelector('[data-import-source="url"] button').click();
        const dlg = document.querySelector('dialog[data-fp-url-dialog="true"]');
        expect(dlg).not.toBeNull();
        const input = dlg.querySelector('input[type="url"]');
        input.value = 'https://example.com/director.json';
        dlg.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await flush();
        await flush();

        expect(importUrl).toHaveBeenCalledWith('https://example.com/director.json');
        expect(app.toast).toHaveBeenCalledWith('Imported to preset library as "Link Director" (main preset unchanged)');
        expect(onImported).toHaveBeenCalledWith('Link Director');
        expect(document.querySelector('dialog[data-fp-url-dialog="true"]')).toBeNull();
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
