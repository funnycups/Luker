// SPDX-License-Identifier: AGPL-3.0-or-later

import http from 'node:http';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

import {
    listPresetDocuments,
    listThemeDirectory,
    listWorldInfoNames,
    loadNamedDocumentCollection,
    primeNamedDocumentNames,
} from '../../public/scripts/named-resource-read.js';
import { resetResourceReads } from '../../public/scripts/resource-read.js';
import { loadSettingsEnvelope } from '../../public/scripts/settings-resource-read.js';
import { router as movingUIRouter } from '../../src/endpoints/moving-ui.js';
import { router as presetsRouter } from '../../src/endpoints/presets.js';
import { router as quickRepliesRouter } from '../../src/endpoints/quick-replies.js';
import { router as resourcesRouter } from '../../src/endpoints/resources.js';
import { router as settingsRouter } from '../../src/endpoints/settings.js';
import { router as themesRouter } from '../../src/endpoints/themes.js';
import { router as worldInfoRouter } from '../../src/endpoints/worldinfo.js';
import { getNamedDocRepo, getPresetRepo, getSettingsRepo, getWorldInfoRepo } from '../../src/storage/index.js';
import { getBuiltinTheme, listBuiltinThemeNames, stripInternalThemeFields } from '../../src/themes/builtin-themes.js';
import { invalidateLegacyThemeMigration } from '../../src/themes/theme-migration.js';
import { ENDPOINT_HARNESSES, makeEndpointHarness } from '../storage/harness/endpoint-harness.js';

const ALL_PRESET_APIS = [
    'novel',
    'openai',
    'textgenerationwebui',
    'kobold',
    'instruct',
    'context',
    'sysprompt',
    'reasoning',
];

function listen(app) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(app);
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({ server, baseURL: `http://127.0.0.1:${addr.port}` });
        });
    });
}

function closeServer(server) {
    return new Promise((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
    });
}

function mountCatalogApp() {
    return (app) => {
        app.get('/api/bootstrap/metadata', (req, res) => {
            res.json({
                account: req.user.profile.handle,
                enable_extensions: true,
                enable_extensions_auto_update: false,
                enable_accounts: false,
                request_compression: { enabled: false },
            });
        });
        app.use('/api/settings', settingsRouter);
        app.use('/api/presets', presetsRouter);
        app.use('/api/worldinfo', worldInfoRouter);
        app.use('/api/themes', themesRouter);
        app.use('/api/moving-ui', movingUIRouter);
        app.use('/api/quick-replies', quickRepliesRouter);
        app.use('/api/resources', resourcesRouter);
    };
}

async function seedCatalogFixtures(handle) {
    await getSettingsRepo().save(handle, {
        main_api: 'openai',
        preset_settings_novel: 'NovelMain',
        oai_settings: {
            global_preset_settings_openai: 'OpenAIMain',
            preset_settings_openai: 'OpenAIMain',
        },
        textgenerationwebui_settings: { preset: 'TextMain' },
        kai_settings: { preset_settings: 'KoboldMain' },
        power_user: {
            theme: 'CustomTheme',
            theme_source: 'user',
            instruct: { preset: 'ChatML' },
            context: { preset: 'Story' },
            sysprompt: { name: 'Concise' },
            reasoning: { name: 'Think XML' },
        },
    });

    await getPresetRepo().save(handle, 'novel', 'NovelMain', { temperature: 0.7 });
    await getPresetRepo().save(handle, 'openai', 'OpenAIMain', { temperature: 0.8 });
    await getPresetRepo().save(handle, 'openai', 'OpenAICold', { temperature: 1.0 });
    await getPresetRepo().save(handle, 'textgenerationwebui', 'TextMain', { temp: 0.9 });
    await getPresetRepo().save(handle, 'kobold', 'KoboldMain', { temp: 0.6 });
    await getPresetRepo().save(handle, 'instruct', 'ChatML', { input_sequence: '<|im_start|>user\n' });
    await getPresetRepo().save(handle, 'instruct', 'Alpaca', { input_sequence: '### Instruction:\n' });
    await getPresetRepo().save(handle, 'context', 'Story', { story_string: '{{system}}' });
    await getPresetRepo().save(handle, 'sysprompt', 'Concise', { content: 'Be brief.' });
    await getPresetRepo().save(handle, 'reasoning', 'Think XML', { prefix: '<think>', suffix: '</think>' });

    await getWorldInfoRepo().save(handle, 'BetaBook', {
        name: 'Beta Display',
        entries: {},
        extensions: { luker: { tags: ['sci-fi'], pinned: true } },
    });
    await getWorldInfoRepo().save(handle, 'AlphaBook', {
        name: 'Alpha Display',
        entries: {},
        extensions: { luker: { tags: ['fantasy'] } },
    });

    await getNamedDocRepo().save(handle, 'themes', 'CustomTheme', {
        name: 'CustomTheme',
        main_text_color: '#abcdef',
    });
    await getNamedDocRepo().save(handle, 'movingUI', 'Compact', {
        name: 'Compact',
        movingUIState: { a: 1 },
    });
    await getNamedDocRepo().save(handle, 'quickReplies', 'PrimaryQR', {
        name: 'PrimaryQR',
        version: 2,
        qrList: [],
    });
}

describe.each(ENDPOINT_HARNESSES)('startup resource catalog & worldinfo list metadata on $name', ({ mode }) => {
    let harness;
    const origFetch = globalThis.fetch;

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode,
            mount: mountCatalogApp(),
        });
    });

    afterEach(async () => {
        globalThis.fetch = origFetch;
        primeNamedDocumentNames('quickReplies', null);
        resetResourceReads();
        if (harness) {
            harness.server?.closeAllConnections?.();
            await harness.cleanup();
        }
    });

    test('GET /api/resources/catalog awaits legacy theme migration, returns all collections, enforces 403, and answers 304 on ETag', async () => {
        await seedCatalogFixtures(harness.handle);

        const unmodifiedAzure = stripInternalThemeFields(getBuiltinTheme('Azure'));
        await getNamedDocRepo().save(harness.handle, 'themes', 'Azure', unmodifiedAzure);
        invalidateLegacyThemeMigration(harness.handle);

        await request(harness.server)
            .get('/api/resources/catalog')
            .query({ account: 'other-account' })
            .expect(403);

        const res = await request(harness.server)
            .get('/api/resources/catalog')
            .query({ account: harness.handle })
            .expect(200);

        expect(res.headers['cache-control']).toBe('private, no-cache, max-age=1');
        expect(res.headers.etag).toMatch(/^W\/"[0-9a-f]{64}"$/);

        expect(res.body.presets).toEqual({
            novel: ['NovelMain'],
            openai: ['OpenAICold', 'OpenAIMain'],
            textgenerationwebui: ['TextMain'],
            kobold: ['KoboldMain'],
            instruct: ['Alpaca', 'ChatML'],
            context: ['Story'],
            sysprompt: ['Concise'],
            reasoning: ['Think XML'],
        });

        expect(res.body.worldInfo.names).toEqual(['AlphaBook', 'BetaBook']);
        expect(res.body.worldInfo.items).toEqual([
            {
                file_id: 'AlphaBook',
                name: 'Alpha Display',
                extensions: { luker: { tags: ['fantasy'] } },
            },
            {
                file_id: 'BetaBook',
                name: 'Beta Display',
                extensions: { luker: { tags: ['sci-fi'], pinned: true } },
            },
        ]);

        const builtinThemes = listBuiltinThemeNames();
        expect(res.body.themes.builtin).toEqual(builtinThemes);
        expect(res.body.themes.user).toEqual(['CustomTheme']);
        expect(res.body.themes.names).toEqual([...new Set([...builtinThemes, 'CustomTheme'])].sort((a, b) => a.localeCompare(b)));

        const migratedAzure = await getNamedDocRepo().read(harness.handle, 'themes', 'Azure');
        expect(migratedAzure.exists).toBe(false);

        expect(res.body.movingUI).toEqual(['Compact']);
        expect(res.body.quickReplies).toEqual(['PrimaryQR']);

        await request(harness.server)
            .get('/api/resources/catalog')
            .query({ account: harness.handle })
            .set('If-None-Match', res.headers.etag)
            .expect(304);
    });

    test('GET /api/worldinfo/list returns only names by default and names + items with includeMetadata=true and ETag 304', async () => {
        await seedCatalogFixtures(harness.handle);

        const defaultRes = await request(harness.server)
            .get('/api/worldinfo/list')
            .query({ account: harness.handle })
            .expect(200);

        expect(defaultRes.body).toEqual({ names: ['AlphaBook', 'BetaBook'] });
        expect(defaultRes.body).not.toHaveProperty('items');
        expect(defaultRes.headers['cache-control']).toBe('private, no-cache, max-age=1');
        expect(defaultRes.headers.etag).toMatch(/^W\/"[0-9a-f]{64}"$/);

        const metaRes = await request(harness.server)
            .get('/api/worldinfo/list')
            .query({ account: harness.handle, includeMetadata: 'true' })
            .expect(200);

        expect(metaRes.headers['cache-control']).toBe('private, no-cache, max-age=1');
        expect(metaRes.headers.etag).toMatch(/^W\/"[0-9a-f]{64}"$/);
        expect(metaRes.headers.etag).not.toBe(defaultRes.headers.etag);
        expect(metaRes.body).toEqual({
            names: ['AlphaBook', 'BetaBook'],
            items: [
                {
                    file_id: 'AlphaBook',
                    name: 'Alpha Display',
                    extensions: { luker: { tags: ['fantasy'] } },
                },
                {
                    file_id: 'BetaBook',
                    name: 'Beta Display',
                    extensions: { luker: { tags: ['sci-fi'], pinned: true } },
                },
            ],
        });

        await request(harness.server)
            .get('/api/worldinfo/list')
            .query({ account: harness.handle, includeMetadata: 'true' })
            .set('If-None-Match', metaRes.headers.etag)
            .expect(304);
    });

    test('loadSettingsEnvelope({ bootstrap: true }) fetches catalog in parallel with settings, issues zero /list GETs, attaches world_info_items, and primes quickReplies once', async () => {
        await seedCatalogFixtures(harness.handle);
        const { server, baseURL } = await listen(harness.app);
        try {
            const requests = [];
            let settingsFieldsSettled = false;
            let catalogStartedWhileSettingsPending = false;

            globalThis.fetch = jest.fn(async (input, init) => {
                const rawUrl = String(input);
                const parsed = new URL(rawUrl, baseURL);
                requests.push({ method: init?.method || 'GET', path: parsed.pathname, search: parsed.search });

                if (parsed.pathname === '/api/resources/catalog' && !settingsFieldsSettled) {
                    catalogStartedWhileSettingsPending = true;
                }
                const response = await origFetch(`${baseURL}${parsed.pathname}${parsed.search}`, init);
                if (parsed.pathname === '/api/settings/fields') {
                    await new Promise((resolve) => setImmediate(resolve));
                    settingsFieldsSettled = true;
                }
                return response;
            });

            const envelope = await loadSettingsEnvelope({ bootstrap: true });

            expect(catalogStartedWhileSettingsPending).toBe(true);
            expect(requests.filter((r) => r.path === '/api/resources/catalog')).toHaveLength(1);
            expect(requests.filter((r) => r.method === 'GET' && r.path.endsWith('/list'))).toEqual([]);

            expect(envelope.world_names).toEqual(['AlphaBook', 'BetaBook']);
            expect(envelope.world_info_items).toEqual([
                {
                    file_id: 'AlphaBook',
                    name: 'Alpha Display',
                    extensions: { luker: { tags: ['fantasy'] } },
                },
                {
                    file_id: 'BetaBook',
                    name: 'Beta Display',
                    extensions: { luker: { tags: ['sci-fi'], pinned: true } },
                },
            ]);
            expect(envelope.active_theme).toMatchObject({ name: 'CustomTheme', source: 'user', builtin: false });
            expect(envelope.movingUIPresets).toEqual([{ name: 'Compact', _summary: true }]);
            expect(envelope.openai_setting_names).toEqual(['OpenAICold', 'OpenAIMain']);

            requests.length = 0;
            const qrDocs = await loadNamedDocumentCollection('quickReplies');
            expect(qrDocs).toEqual([{ name: 'PrimaryQR', version: 2, qrList: [] }]);
            expect(requests.some((r) => r.path === '/api/quick-replies/list')).toBe(false);
            expect(requests.filter((r) => r.path === '/api/quick-replies/get')).toHaveLength(1);

            requests.length = 0;
            await loadNamedDocumentCollection('quickReplies');
            expect(requests.filter((r) => r.path === '/api/quick-replies/list')).toHaveLength(1);
        } finally {
            await closeServer(server);
        }
    });

    test('loadSettingsEnvelope({ bootstrap: false }) and direct list helpers keep calling individual /list routes', async () => {
        await seedCatalogFixtures(harness.handle);
        const { server, baseURL } = await listen(harness.app);
        try {
            const requests = [];
            globalThis.fetch = jest.fn(async (input, init) => {
                const parsed = new URL(String(input), baseURL);
                requests.push({ method: init?.method || 'GET', path: parsed.pathname, search: parsed.search });
                return origFetch(`${baseURL}${parsed.pathname}${parsed.search}`, init);
            });

            // Prime quickReplies via a prior bootstrap call to ensure bootstrap: false never consumes stale primes.
            await loadSettingsEnvelope({ bootstrap: true });
            requests.length = 0;

            const fullEnvelope = await loadSettingsEnvelope({ bootstrap: false });
            expect(requests.some((r) => r.path === '/api/resources/catalog')).toBe(false);
            expect(fullEnvelope).not.toHaveProperty('world_info_items');

            const presetListApis = requests
                .filter((r) => r.path === '/api/presets/list')
                .map((r) => new URLSearchParams(r.search).get('apiId'))
                .sort();
            expect(presetListApis).toEqual([...ALL_PRESET_APIS].sort());
            expect(requests.filter((r) => r.path === '/api/worldinfo/list')).toHaveLength(1);
            expect(requests.filter((r) => r.path === '/api/themes/list')).toHaveLength(1);
            expect(requests.filter((r) => r.path === '/api/moving-ui/list')).toHaveLength(1);
            expect(requests.filter((r) => r.path === '/api/quick-replies/list')).toHaveLength(1);

            requests.length = 0;
            expect(await listPresetDocuments('openai')).toEqual(['OpenAICold', 'OpenAIMain']);
            expect(await listWorldInfoNames()).toEqual(['AlphaBook', 'BetaBook']);
            const themeDir = await listThemeDirectory();
            expect(themeDir.user).toEqual(['CustomTheme']);
            expect(requests.some((r) => r.path === '/api/presets/list')).toBe(true);
            expect(requests.some((r) => r.path === '/api/worldinfo/list')).toBe(true);
            expect(requests.some((r) => r.path === '/api/themes/list')).toBe(true);
            expect(requests.some((r) => r.path === '/api/resources/catalog')).toBe(false);
        } finally {
            await closeServer(server);
        }
    });
});
