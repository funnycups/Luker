import http from 'node:http';
import express from 'express';
import request from 'supertest';

import {
    SETTINGS_GROUP_IDS,
    SETTINGS_STATIC_GROUPS,
    assembleJsonFields,
    buildGroupedSettingsStructure,
    extractSettingsGroupPayload,
} from '../../public/scripts/util/resource-fields.js';
import { loadSettingsDocument } from '../../public/scripts/settings-resource-read.js';
import { invalidateResourceReadsByPrefix, resetResourceReads } from '../../public/scripts/resource-read.js';
import { router as settingsRouter } from '../../src/endpoints/settings.js';
import { getSettingsRepo } from '../../src/storage/index.js';
import { ENDPOINT_HARNESSES, makeEndpointHarness } from '../storage/harness/endpoint-harness.js';

const EXPECTED_SESSION_KEYS = [
    '/active_character',
    '/active_group',
    '/user_avatar',
    '/accountStorage',
];

const EXPECTED_CORE_KEYS = [
    '/firstRun',
    '/currentVersion',
    '/username',
    '/amount_gen',
    '/max_context',
    '/main_api',
    '/swipes',
    '/background',
    '/selected_proxy',
    '/proxies',
    '/textgenerationwebui_settings',
    '/horde_settings',
    '/nai_settings',
    '/kai_settings',
    '/selected_button',
    '/preset_settings',
    '/preset_settings_novel',
    '/preset_settings_openai',
];

const EXPECTED_ORGANIZATION_KEYS = [
    '/tags',
    '/tag_map',
    '/world_info_settings',
    '/world_info',
];

const EXPECTED_EXT_CORE_KEYS = [
    '/extension_settings/notifyUpdates',
    '/extension_settings/disabledExtensions',
    '/extension_settings/caption',
    '/extension_settings/cfg',
    '/extension_settings/randomizer',
    '/extension_settings/translate',
    '/extension_settings/rvc',
    '/extension_settings/vrm',
    '/extension_settings/regex_perf_detection',
    '/extension_settings/disabled_attachments',
    '/extension_settings/gallery',
    '/extension_settings/chromadb',
    '/extension_settings/memory',
    '/extension_settings/dice',
    '/extension_settings/objective',
    '/extension_settings/speech_recognition',
    '/extension_settings/hypebot',
    '/extension_settings/quickReply',
    '/extension_settings/quickReplyV2',
    '/extension_settings/regex_section_collapsed',
    '/extension_settings/search_tools',
    '/extension_settings/memory_lens',
    '/extension_settings/hook_order',
    '/extension_settings/workbench',
    '/extension_settings/luker_workbench',
];

const HEAVY_BUILTIN_EXTENSION_KEYS = [
    'memory_graph',
    'orchestrator',
    'card_app',
    'regex',
    'regex_presets',
    'character_allowed_regex',
    'preset_allowed_regex',
    'variables',
    'vectors',
    'note',
    'expressions',
    'expressionOverrides',
    'tts',
    'sd',
    'connectionManager',
    'attachments',
    'character_attachments',
];

function buildFullSettingsDocument() {
    const extSettings = {};
    for (const pointer of EXPECTED_EXT_CORE_KEYS) {
        const key = pointer.split('/')[2];
        extSettings[key] = { marker: key };
    }
    for (const key of HEAVY_BUILTIN_EXTENSION_KEYS) {
        extSettings[key] = { heavy: key };
    }
    extSettings['custom-addon'] = { external: true };
    extSettings['a/b~c'] = 'escaped-ext';

    return JSON.parse(JSON.stringify({
        active_character: 'hero.png',
        active_group: null,
        user_avatar: 'me.png',
        accountStorage: { theme: 'dark' },
        firstRun: false,
        currentVersion: '1.0.0',
        username: 'Alice',
        amount_gen: 200,
        max_context: 8192,
        main_api: 'openai',
        swipes: true,
        background: { name: 'bg.png' },
        selected_proxy: '',
        proxies: [],
        textgenerationwebui_settings: { temp: 0.7 },
        horde_settings: { auto_adjust_response_length: true },
        nai_settings: { temperature: 1 },
        kai_settings: { temp: 0.9 },
        selected_button: 'openai',
        preset_settings: 'Default',
        preset_settings_novel: 'NovelDefault',
        preset_settings_openai: 'OpenAIDefault',
        tags: [{ id: 't1', name: 'tag1' }],
        tag_map: { 'hero.png': ['t1'] },
        world_info_settings: { depth: 4 },
        world_info: { globalSelect: [] },
        power_user: { fast_ui: true, theme: 'Night' },
        unknown_top_level: { custom: 42 },
        oai_settings: {
            temperature: 0.8,
            global_preset_settings_openai: 'OpenAIDefault',
            preset_settings_openai: 'OpenAIDefault',
            extensions: {
                custom_ns: { script: 'payload-a' },
                'ns/with~chars': { script: 'payload-b' },
            },
            stream_openai: true,
        },
        extension_settings: extSettings,
    }));
}

function listen(app) {
    const server = http.createServer(app);
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            resolve({ server, baseURL: `http://127.0.0.1:${port}` });
        });
    });
}

async function closeServer(server) {
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
}

describe('settings static group definitions and structure', () => {
    test('defines the exact frozen static groups and group IDs', () => {
        expect(SETTINGS_GROUP_IDS).toEqual(['session', 'core', 'organization', 'ext-core', 'oai-core']);
        expect(Object.isFrozen(SETTINGS_GROUP_IDS)).toBe(true);
        expect(Object.isFrozen(SETTINGS_STATIC_GROUPS)).toBe(true);
        expect(SETTINGS_STATIC_GROUPS.session).toEqual(EXPECTED_SESSION_KEYS);
        expect(SETTINGS_STATIC_GROUPS.core).toEqual(EXPECTED_CORE_KEYS);
        expect(SETTINGS_STATIC_GROUPS.organization).toEqual(EXPECTED_ORGANIZATION_KEYS);
        expect(SETTINGS_STATIC_GROUPS['ext-core']).toEqual(EXPECTED_EXT_CORE_KEYS);
        expect(SETTINGS_STATIC_GROUPS['ext-core']).toHaveLength(25);
        expect(SETTINGS_STATIC_GROUPS['ext-core']).toContain('/extension_settings/cfg');
        for (const groupId of ['session', 'core', 'organization', 'ext-core']) {
            expect(Object.isFrozen(SETTINGS_STATIC_GROUPS[groupId])).toBe(true);
        }
    });

    test('partitions bounded core keys into groups and isolates heavy and unknown keys as independent fields', () => {
        const document = buildFullSettingsDocument();
        const { containers, groups, fields } = buildGroupedSettingsStructure(document);

        expect(containers).toEqual([
            { path: '', keys: Object.keys(document) },
            { path: '/extension_settings', keys: Object.keys(document.extension_settings) },
            { path: '/oai_settings', keys: Object.keys(document.oai_settings) },
            { path: '/oai_settings/extensions', keys: Object.keys(document.oai_settings.extensions) },
        ]);

        expect([...groups.keys()]).toEqual(['session', 'core', 'organization', 'ext-core', 'oai-core']);
        expect(Object.keys(groups.get('session'))).toEqual(EXPECTED_SESSION_KEYS);
        expect(Object.keys(groups.get('core'))).toEqual(EXPECTED_CORE_KEYS);
        expect(Object.keys(groups.get('organization'))).toEqual(EXPECTED_ORGANIZATION_KEYS);
        expect(Object.keys(groups.get('ext-core'))).toEqual(EXPECTED_EXT_CORE_KEYS);
        expect(Object.keys(groups.get('oai-core'))).toEqual([
            '/oai_settings/temperature',
            '/oai_settings/global_preset_settings_openai',
            '/oai_settings/preset_settings_openai',
            '/oai_settings/stream_openai',
        ]);

        const expectedFieldPointers = [
            '/power_user',
            '/unknown_top_level',
            ...HEAVY_BUILTIN_EXTENSION_KEYS.map(key => `/extension_settings/${key}`),
            '/extension_settings/custom-addon',
            '/extension_settings/a~1b~0c',
            '/oai_settings/extensions/custom_ns',
            '/oai_settings/extensions/ns~1with~0chars',
        ];
        expect([...fields.keys()].sort()).toEqual(expectedFieldPointers.sort());

        for (const groupPayload of groups.values()) {
            expect(groupPayload).not.toHaveProperty('/power_user');
            expect(groupPayload).not.toHaveProperty('/unknown_top_level');
            expect(groupPayload).not.toHaveProperty('/extension_settings/custom-addon');
            expect(groupPayload).not.toHaveProperty('/oai_settings/extensions/custom_ns');
            for (const heavyKey of HEAVY_BUILTIN_EXTENSION_KEYS) {
                expect(groupPayload).not.toHaveProperty(`/extension_settings/${heavyKey}`);
            }
        }
    });

    test('keeps non-plain-object oai_settings.extensions inside oai-core and omits oai-core when oai_settings is absent or non-object', () => {
        for (const extensionsValue of ['legacy', ['a', 'b'], null, 42, false]) {
            const doc = {
                username: 'Alice',
                oai_settings: { temperature: 0.5, extensions: extensionsValue },
            };
            const { containers, groups, fields } = buildGroupedSettingsStructure(doc);
            expect(containers).toEqual([
                { path: '', keys: ['username', 'oai_settings'] },
                { path: '/oai_settings', keys: ['temperature', 'extensions'] },
            ]);
            expect(groups.get('oai-core')).toEqual({
                '/oai_settings/temperature': 0.5,
                '/oai_settings/extensions': extensionsValue,
            });
            expect([...fields.keys()]).toEqual([]);

            const rebuilt = assembleJsonFields(
                {
                    containers,
                    groups: [...groups.keys()].map(id => ({ id, etag: `W/"${id}"` })),
                    fields: [],
                },
                new Map(Object.entries({ ...groups.get('core'), ...groups.get('oai-core') })),
            );
            expect(rebuilt).toEqual(doc);
            expect(Object.keys(rebuilt.oai_settings)).toEqual(['temperature', 'extensions']);
        }

        const absentDoc = { username: 'Alice' };
        const absent = buildGroupedSettingsStructure(absentDoc);
        expect(absent.groups.has('oai-core')).toBe(false);
        expect(absent.fields.has('/oai_settings')).toBe(false);

        for (const badOai of ['raw', ['list'], null, 123]) {
            const doc = { username: 'Alice', oai_settings: badOai };
            const parsed = buildGroupedSettingsStructure(doc);
            expect(parsed.groups.has('oai-core')).toBe(false);
            expect(parsed.fields.get('/oai_settings')).toEqual(badOai);
        }

        const emptyOai = { oai_settings: {} };
        const emptyOaiParsed = buildGroupedSettingsStructure(emptyOai);
        expect(emptyOaiParsed.groups.has('oai-core')).toBe(false);
        expect(assembleJsonFields(
            { containers: emptyOaiParsed.containers, groups: [], fields: [] },
            new Map(),
        )).toEqual(emptyOai);

        const emptyOaiExt = { oai_settings: { extensions: {} } };
        const emptyOaiExtParsed = buildGroupedSettingsStructure(emptyOaiExt);
        expect(emptyOaiExtParsed.groups.has('oai-core')).toBe(false);
        expect(assembleJsonFields(
            { containers: emptyOaiExtParsed.containers, groups: [], fields: [] },
            new Map(),
        )).toEqual(emptyOaiExt);
    });

    test('round-trips grouped assembly preserving exact values, container key order, __proto__, and deleted keys', () => {
        const document = buildFullSettingsDocument();
        document.oai_settings.extensions = JSON.parse('{"first":1,"__proto__":"own","last":2}');
        delete document.horde_settings;
        delete document.extension_settings.rvc;

        const { containers, groups, fields } = buildGroupedSettingsStructure(document);
        const mergedValues = new Map();
        for (const groupFields of groups.values()) {
            for (const [pointer, value] of Object.entries(groupFields)) {
                mergedValues.set(pointer, value);
            }
        }
        for (const [pointer, value] of fields.entries()) {
            mergedValues.set(pointer, value);
        }

        const directory = {
            containers,
            groups: [...groups.keys()].map(id => ({ id, etag: `W/"g-${id}"` })),
            fields: [...fields.keys()].map(p => ({ path: p, etag: `W/"f-${p}"` })),
        };
        const rebuilt = assembleJsonFields(directory, mergedValues);

        expect(rebuilt).toEqual(document);
        expect(JSON.stringify(rebuilt)).toBe(JSON.stringify(document));
        expect(Object.keys(rebuilt)).toEqual(Object.keys(document));
        expect(Object.keys(rebuilt.extension_settings)).toEqual(Object.keys(document.extension_settings));
        expect(Object.keys(rebuilt.oai_settings)).toEqual(Object.keys(document.oai_settings));
        expect(Object.keys(rebuilt.oai_settings.extensions)).toEqual(['first', '__proto__', 'last']);
        expect(Object.prototype.hasOwnProperty.call(rebuilt.oai_settings.extensions, '__proto__')).toBe(true);
        expect(rebuilt).not.toHaveProperty('horde_settings');
        expect(rebuilt.extension_settings).not.toHaveProperty('rvc');
    });

    test('extractSettingsGroupPayload matches buildGroupedSettingsStructure and rejects unknown group IDs', () => {
        const document = buildFullSettingsDocument();
        const { groups } = buildGroupedSettingsStructure(document);
        for (const id of SETTINGS_GROUP_IDS) {
            expect(extractSettingsGroupPayload(document, id)).toEqual({
                exists: true,
                payload: { group: id, fields: groups.get(id) },
            });
        }
        expect(extractSettingsGroupPayload({}, 'session')).toEqual({ exists: false });
        expect(extractSettingsGroupPayload({ username: 'Alice' }, 'oai-core')).toEqual({ exists: false });
        expect(() => extractSettingsGroupPayload(document, 'not-a-group')).toThrow(/Unknown settings group/);
    });

    test('assembleJsonFields rejects a grouped directory missing a declared pointer value', () => {
        const directory = {
            containers: [{ path: '', keys: ['username', 'main_api'] }],
            groups: [{ id: 'core', etag: 'W/"core"' }],
            fields: [],
        };
        expect(() => assembleJsonFields(directory, new Map([['/username', 'Alice']])))
            .toThrow('Missing field value: /main_api');
    });
});

describe.each(ENDPOINT_HARNESSES)('settings grouped HTTP contract on $name', ({ mode }) => {
    let harness;

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => {
                app.use('/api/settings', settingsRouter);
            },
        });
        await getSettingsRepo().save(harness.handle, buildFullSettingsDocument());
    });

    afterEach(async () => {
        resetResourceReads();
        if (harness) await harness.cleanup();
    });

    test('keeps legacy /fields unchanged and serves /fields?mode=grouped with matching /group and /field validators', async () => {
        const legacy = await request(harness.server)
            .get('/api/settings/fields')
            .query({ account: harness.handle })
            .expect(200);
        expect(legacy.body).not.toHaveProperty('groups');
        expect(legacy.body.fields.some(f => f.path === '/username')).toBe(true);
        expect(legacy.body.fields.some(f => f.path === '/oai_settings')).toBe(true);

        const grouped = await request(harness.server)
            .get('/api/settings/fields')
            .query({ account: harness.handle, mode: 'grouped' })
            .expect(200);
        expect(grouped.body.groups.map(g => g.id)).toEqual(SETTINGS_GROUP_IDS);
        expect(grouped.body.fields.some(f => f.path === '/username')).toBe(false);
        expect(grouped.body.fields.some(f => f.path === '/oai_settings/extensions/custom_ns')).toBe(true);
        expect(grouped.body.fields.some(f => f.path === '/oai_settings/extensions/ns~1with~0chars')).toBe(true);
        expect(grouped.body.fields.some(f => f.path === '/power_user')).toBe(true);

        for (const groupEntry of grouped.body.groups) {
            const res = await request(harness.server)
                .get('/api/settings/group')
                .query({ account: harness.handle, group: groupEntry.id })
                .expect(200);
            expect(res.headers.etag).toBe(groupEntry.etag);
            expect(res.body.group).toBe(groupEntry.id);
            await request(harness.server)
                .get('/api/settings/group')
                .query({ account: harness.handle, group: groupEntry.id })
                .set('If-None-Match', groupEntry.etag)
                .expect(304);
        }

        const extEntry = grouped.body.fields.find(f => f.path === '/oai_settings/extensions/custom_ns');
        const extRes = await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/oai_settings/extensions/custom_ns' })
            .expect(200);
        expect(extRes.headers.etag).toBe(extEntry.etag);
        expect(extRes.body).toEqual({ script: 'payload-a' });
        await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/oai_settings/extensions/custom_ns' })
            .set('If-None-Match', extEntry.etag)
            .expect(304);

        const legacyField = await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/username' })
            .expect(200);
        expect(legacyField.body).toBe('Alice');

        const legacyOai = await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/oai_settings' })
            .expect(200);
        expect(legacyOai.body.temperature).toBe(0.8);
    });

    test('editing an oai_settings extension namespace leaves oai-core and other group ETags unchanged', async () => {
        const doc = buildFullSettingsDocument();
        const before = await request(harness.server)
            .get('/api/settings/fields')
            .query({ account: harness.handle, mode: 'grouped' })
            .expect(200);
        const beforeGroupEtags = Object.fromEntries(before.body.groups.map(g => [g.id, g.etag]));
        const beforeFieldEtags = Object.fromEntries(before.body.fields.map(f => [f.path, f.etag]));

        doc.oai_settings.extensions.custom_ns = { script: 'payload-updated' };
        await getSettingsRepo().save(harness.handle, doc);

        const after = await request(harness.server)
            .get('/api/settings/fields')
            .query({ account: harness.handle, mode: 'grouped' })
            .expect(200);
        const afterGroupEtags = Object.fromEntries(after.body.groups.map(g => [g.id, g.etag]));
        const afterFieldEtags = Object.fromEntries(after.body.fields.map(f => [f.path, f.etag]));

        expect(afterGroupEtags).toEqual(beforeGroupEtags);
        expect(afterFieldEtags['/oai_settings/extensions/custom_ns'])
            .not.toBe(beforeFieldEtags['/oai_settings/extensions/custom_ns']);
        expect(afterFieldEtags['/oai_settings/extensions/ns~1with~0chars'])
            .toBe(beforeFieldEtags['/oai_settings/extensions/ns~1with~0chars']);
    });

    test('validates group IDs, empty groups, account isolation, and oai_settings leaf boundaries', async () => {
        const badGroup = await request(harness.server)
            .get('/api/settings/group')
            .query({ account: harness.handle, group: 'unknown' })
            .expect(400);
        expect(badGroup.body.code).toBe('invalid_args');

        const mismatchGrouped = await request(harness.server)
            .get('/api/settings/fields')
            .query({ account: 'other', mode: 'grouped' })
            .expect(403);
        expect(mismatchGrouped.body.code).toBe('forbidden');

        const mismatchGroup = await request(harness.server)
            .get('/api/settings/group')
            .query({ account: 'other', group: 'core' })
            .expect(403);
        expect(mismatchGroup.body.code).toBe('forbidden');

        const mismatchField = await request(harness.server)
            .get('/api/settings/field')
            .query({ account: 'other', path: '/oai_settings/extensions/custom_ns' })
            .expect(403);
        expect(mismatchField.body.code).toBe('forbidden');

        await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/oai_settings/extensions' })
            .expect(400);
        await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/oai_settings/temperature' })
            .expect(400);
        await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/oai_settings/extensions/custom_ns/script' })
            .expect(400);
        await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/oai_settings/extensions/missing' })
            .expect(404);

        await getSettingsRepo().save(harness.handle, {
            username: 'Alice',
            oai_settings: { temperature: 0.5, extensions: 'not-an-object' },
        });
        const emptyGroup = await request(harness.server)
            .get('/api/settings/group')
            .query({ account: harness.handle, group: 'session' })
            .expect(404);
        expect(emptyGroup.body.code).toBe('not_found');

        const mismatchEmptyGroup = await request(harness.server)
            .get('/api/settings/group')
            .query({ account: 'other', group: 'session' })
            .expect(403);
        expect(mismatchEmptyGroup.body.code).toBe('forbidden');

        await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/oai_settings/extensions/custom_ns' })
            .expect(400);
    });
});

describe('loadSettingsDocument grouped browser loader', () => {
    const origFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = origFetch;
        resetResourceReads();
    });

    test('hydrates the exact settings document from real /fields?mode=grouped, /group, and /field routes', async () => {
        const harness = await makeEndpointHarness({
            mode: 'fs',
            mount: (app) => {
                app.get('/api/bootstrap/metadata', (req, res) => {
                    res.json({ account: req.user.profile.handle });
                });
                app.use('/api/settings', settingsRouter);
            },
        });
        const doc = buildFullSettingsDocument();
        await getSettingsRepo().save(harness.handle, doc);

        const requestedUrls = [];
        const { port } = harness.server.address();
        const baseURL = `http://127.0.0.1:${port}`;
        globalThis.fetch = (input, init) => {
            const url = String(input);
            requestedUrls.push(url);
            return origFetch(new URL(url, baseURL), init);
        };

        try {
            const loaded = await loadSettingsDocument();
            expect(loaded).toEqual(doc);
            expect(JSON.stringify(loaded)).toBe(JSON.stringify(doc));
            expect(requestedUrls.some(u => u.includes('/api/settings/fields?') && u.includes('mode=grouped'))).toBe(true);
            expect(requestedUrls.filter(u => u.includes('/api/settings/group?'))).toHaveLength(SETTINGS_GROUP_IDS.length);
            expect(requestedUrls.some(u => u.includes('/api/settings/field?') && u.includes('oai_settings%2Fextensions%2Fcustom_ns'))).toBe(true);
            expect(requestedUrls.some(u => u.includes('path=%2Fusername'))).toBe(false);
        } finally {
            await harness.cleanup();
        }
    });

    test.each([
        ['group ETag mismatch', { groupStatus: 200, groupEtag: 'W/"stale"' }, { code: 'read_conflict', group: 'core', expected: 'W/"core-v1"', actual: 'W/"stale"' }],
        ['group 404', { groupStatus: 404 }, { code: 'read_conflict', group: 'core', expected: 'W/"core-v1"', actual: null }],
        ['field ETag mismatch', { fieldStatus: 200, fieldEtag: 'W/"stale"' }, { code: 'read_conflict', path: '/power_user', expected: 'W/"pu-v1"', actual: 'W/"stale"' }],
        ['field 404', { fieldStatus: 404 }, { code: 'read_conflict', path: '/power_user', expected: 'W/"pu-v1"', actual: null }],
        ['missing groups array', { omitGroups: true }, { code: 'invalid_resource' }],
    ])('surfaces %s without silent fallback', async (_label, behavior, expectedError) => {
        const app = express();
        app.get('/api/bootstrap/metadata', (_req, res) => res.json({ account: 'tester' }));
        app.get('/api/settings/fields', (_req, res) => {
            if (behavior.omitGroups) {
                return res.json({
                    containers: [{ path: '', keys: ['username'] }],
                    fields: [{ path: '/username', etag: 'W/"u"' }],
                });
            }
            return res.json({
                containers: [{ path: '', keys: ['username', 'power_user'] }],
                groups: [{ id: 'core', etag: 'W/"core-v1"' }],
                fields: [{ path: '/power_user', etag: 'W/"pu-v1"' }],
            });
        });
        app.get('/api/settings/group', (_req, res) => {
            if (behavior.groupStatus === 404) return res.sendStatus(404);
            res.set('ETag', behavior.groupEtag || 'W/"core-v1"');
            return res.json({ group: 'core', fields: { '/username': 'Alice' } });
        });
        app.get('/api/settings/field', (_req, res) => {
            if (behavior.fieldStatus === 404) return res.sendStatus(404);
            res.set('ETag', behavior.fieldEtag || 'W/"pu-v1"');
            return res.json({ fast_ui: true });
        });

        const { server, baseURL } = await listen(app);
        globalThis.fetch = (input, init) => origFetch(new URL(String(input), baseURL), init);
        try {
            await expect(loadSettingsDocument()).rejects.toMatchObject(expectedError);
        } finally {
            await closeServer(server);
        }
    });

    test('retries from round 1 when invalidated mid-assembly even if the in-flight field ETag is unchanged', async () => {
        let dirReads = 0;
        let fieldReads = 0;
        let markFieldStarted;
        const fieldStarted = new Promise((resolve) => { markFieldStarted = resolve; });
        let releaseFirstField;
        const firstFieldGate = new Promise((resolve) => { releaseFirstField = resolve; });

        const app = express();
        app.get('/api/bootstrap/metadata', (_req, res) => res.json({ account: 'tester' }));
        app.get('/api/settings/fields', (_req, res) => {
            dirReads += 1;
            const coreEtag = dirReads === 1 ? 'W/"core-v1"' : 'W/"core-v2"';
            return res.json({
                containers: [{ path: '', keys: ['username', 'power_user'] }],
                groups: [{ id: 'core', etag: coreEtag }],
                fields: [{ path: '/power_user', etag: 'W/"pu-same"' }],
            });
        });
        app.get('/api/settings/group', (_req, res) => {
            const version = dirReads === 1 ? 1 : 2;
            res.set('ETag', `W/"core-v${version}"`);
            return res.json({ group: 'core', fields: { '/username': version === 1 ? 'StaleAlice' : 'FreshAlice' } });
        });
        app.get('/api/settings/field', async (_req, res) => {
            fieldReads += 1;
            if (fieldReads === 1) {
                markFieldStarted();
                await firstFieldGate;
                if (res.writableEnded || res.destroyed) return;
            }
            res.set('ETag', 'W/"pu-same"');
            return res.json({ fast_ui: true });
        });

        const { server, baseURL } = await listen(app);
        globalThis.fetch = (input, init) => origFetch(new URL(String(input), baseURL), init);
        try {
            const pending = loadSettingsDocument();
            await fieldStarted;
            invalidateResourceReadsByPrefix('/api/settings/');
            releaseFirstField();

            const doc = await pending;
            expect(doc).toEqual({
                username: 'FreshAlice',
                power_user: { fast_ui: true },
            });
            expect(dirReads).toBe(2);
        } finally {
            releaseFirstField();
            await closeServer(server);
        }
    });
});
