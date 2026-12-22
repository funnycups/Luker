import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';

import { diskCache, invalidateAllCharacterCaches } from '../src/characters/cache.js';
import * as characterService from '../src/characters/service.js';
import * as characterState from '../src/characters/state.js';
import { flushChatBackups } from '../src/chats/backups.js';
import { invalidateRecentChatIndex } from '../src/chats/recent-index.js';
import * as chatService from '../src/chats/service.js';
import { USER_DIRECTORY_TEMPLATE } from '../src/constants.js';
import { router as charactersRouter } from '../src/endpoints/characters.js';
import { router as chatsRouter } from '../src/endpoints/chats.js';
import { router as presetsRouter } from '../src/endpoints/presets.js';
import * as stateEndpoint from '../src/endpoints/state.js';
import { createHostDescriptor, createPluginContext } from '../src/plugin-context.js';
import * as presetService from '../src/presets/service.js';
import { getNamedDocRepo, getStorageEngine, initStorage, setReadOnly } from '../src/storage/index.js';
import {
    listCharacterStateNamespaces,
    listGlobalStateNamespaces,
} from '../public/scripts/lib/state-list-client.js';
import * as floorState from '../public/scripts/floor-state.js';
import { STATE_ERROR_REASONS } from '../public/scripts/lib/state-errors.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function buildUserDirectories(userRoot) {
    const directories = {};
    for (const [key, relPath] of Object.entries(USER_DIRECTORY_TEMPLATE)) {
        directories[key] = path.join(userRoot, relPath);
    }
    return directories;
}

function makeMountedApp(owner) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = {
            profile: { handle: owner.handle, admin: true },
            directories: owner.directories,
        };
        next();
    });
    app.use('/api/state', stateEndpoint.router);
    app.use('/api/characters', charactersRouter);
    app.use('/api/chats', chatsRouter);
    app.use('/api/presets', presetsRouter);
    return app;
}

afterAll(() => {
    diskCache.dispose();
});

describe('Built-in preset defaults', () => {
    test('plugin-only.json and agent-director.json default to 1M context and 65535 max tokens', () => {
        const pluginOnly = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'public/presets/plugin-only.json'), 'utf8'));
        const agentDirector = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'public/presets/agent-director.json'), 'utf8'));

        expect(pluginOnly.openai_max_context).toBe(1000000);
        expect(pluginOnly.openai_max_tokens).toBe(65535);
        expect(agentDirector.openai_max_context).toBe(1000000);
        expect(agentDirector.openai_max_tokens).toBe(65535);
    });
});

describe.each([
    { name: 'fs', mode: 'fs' },
    { name: 'sqlite', mode: 'sqlite' },
])('Four-kind state namespace listing parity on $name engine', ({ mode }) => {
    const handle = 'default-user';
    let tmpRoot;
    let directories;
    let owner;
    let app;
    let pluginContext;

    beforeEach(async () => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `luker-state-list-${mode}-`));
        directories = buildUserDirectories(path.join(tmpRoot, handle));
        for (const dirPath of Object.values(directories)) {
            fs.mkdirSync(dirPath, { recursive: true });
        }

        await initStorage({
            mode,
            directoriesByHandle: (requestedHandle) => {
                if (requestedHandle === handle) return directories;
                throw new Error(`Unknown handle: ${requestedHandle}`);
            },
        });
        setReadOnly(false);
        owner = { handle, directories };
        app = makeMountedApp(owner);

        const host = await createHostDescriptor();
        pluginContext = createPluginContext({
            host,
            pluginInfo: { id: 'state-list-test', name: 'State List Test', description: 'Test' },
        });
    });

    afterEach(async () => {
        setReadOnly(false);
        flushChatBackups(directories.backups);
        await invalidateRecentChatIndex(owner);
        invalidateAllCharacterCaches(handle, {
            filePaths: fs.existsSync(directories.characters)
                ? fs.readdirSync(directories.characters).map(name => path.join(directories.characters, name))
                : [],
            avatars: fs.existsSync(directories.characters)
                ? fs.readdirSync(directories.characters)
                : [],
        });
        const engine = getStorageEngine();
        if (engine && typeof engine.close === 'function') {
            await engine.close();
        }
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('Global State: service, GET/POST /api/state/list, and pluginContext.storage.listGlobalStateNamespaces return sorted names', async () => {
        const repo = getNamedDocRepo();
        await repo.save(handle, 'globalStates', 'zeta_ns', { v: 1 });
        await repo.save(handle, 'globalStates', 'alpha_ns', { v: 2 });
        await repo.save(handle, 'globalStates', 'middle.ns', { v: 3 });

        expect(typeof stateEndpoint.listGlobalStateNamespaces).toBe('function');
        const expected = ['alpha_ns', 'middle.ns', 'zeta_ns'];

        expect(await stateEndpoint.listGlobalStateNamespaces(owner)).toEqual(expected);
        expect(await stateEndpoint.listGlobalStateNamespaces(handle)).toEqual(expected);
        expect(await pluginContext.storage.listGlobalStateNamespaces(owner)).toEqual(expected);
        expect(await pluginContext.storage.listGlobalStateNamespaces(handle)).toEqual(expected);

        const getRes = await request(app).get('/api/state/list');
        expect(getRes.status).toBe(200);
        expect(getRes.body).toEqual({ ok: true, namespaces: expected });

        const postRes = await request(app).post('/api/state/list').send({});
        expect(postRes.status).toBe(200);
        expect(postRes.body).toEqual({ ok: true, namespaces: expected });
    });

    test('Character State: sidecar helper, service, POST /api/characters/state/list, and pluginContext.characters.listCharacterStateNamespaces return sorted names', async () => {
        const avatarUrl = 'Alice.png';
        const charPath = path.join(directories.characters, avatarUrl);
        fs.writeFileSync(charPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

        await characterService.setCharacterState(owner, { avatarUrl, namespace: 'zeta', data: { n: 1 }, syncGate: false });
        await characterService.setCharacterState(owner, { avatarUrl, namespace: 'alpha', data: { n: 2 }, syncGate: false });
        await characterService.setCharacterState(owner, { avatarUrl, namespace: 'beta.ext', data: { n: 3 }, syncGate: false });

        const expected = ['alpha', 'beta.ext', 'zeta'];
        expect(typeof characterState.listCharacterStateSidecarNamespaces).toBe('function');
        expect(characterState.listCharacterStateSidecarNamespaces(charPath)).toEqual(expected);

        expect(typeof characterService.listCharacterStateNamespaces).toBe('function');
        expect(await characterService.listCharacterStateNamespaces(owner, { avatarUrl })).toEqual(expected);
        expect(await pluginContext.characters.listCharacterStateNamespaces(owner, { avatarUrl })).toEqual(expected);

        const res = await request(app)
            .post('/api/characters/state/list')
            .send({ avatar_url: avatarUrl });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ ok: true, namespaces: expected });
    });

    test('Chat State: service, POST /api/chats/state/list, and pluginContext.chats.listChatStateNamespaces return sorted names including floor logs', async () => {
        const target = { isGroup: false, charDir: 'Alice', name: 'chat-1' };
        await chatService.saveChat(owner, target, {
            chatData: [
                { user_name: 'You', character_name: 'Alice' },
                { name: 'Alice', is_user: false, mes: 'Hi!' },
            ],
            force: true,
            isNewChat: true,
            syncGate: false,
        });
        await chatService.setChatState(owner, target, { namespace: 'rpg_hud__floor_log', data: { version: 1, commits: [] }, syncGate: false });
        await chatService.setChatState(owner, target, { namespace: 'beta_state', data: { ok: true }, syncGate: false });
        await chatService.setChatState(owner, target, { namespace: 'alpha_state', data: { ok: true }, syncGate: false });

        const expected = ['alpha_state', 'beta_state', 'rpg_hud__floor_log'];
        expect(typeof chatService.listChatStateNamespaces).toBe('function');
        expect(await chatService.listChatStateNamespaces(owner, target)).toEqual(expected);
        expect(await pluginContext.chats.listChatStateNamespaces(owner, target)).toEqual(expected);

        const res = await request(app)
            .post('/api/chats/state/list')
            .send({ is_group: false, avatar_url: 'Alice.png', file_name: 'chat-1' });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ ok: true, namespaces: expected });
    });

    test('Preset State: service, POST /api/presets/state/list, and pluginContext.presets.listPresetStateNamespaces return sorted names', async () => {
        await presetService.savePreset(owner, 'openai', 'StudioPreset', { temperature: 0.7 }, { syncGate: false });
        await presetService.setPresetState(owner, 'openai', 'StudioPreset', 'z_state', { v: 1 }, { syncGate: false });
        await presetService.setPresetState(owner, 'openai', 'StudioPreset', 'a_state', { v: 2 }, { syncGate: false });

        const expected = ['a_state', 'z_state'];
        expect(await presetService.listPresetStateNamespaces(owner, 'openai', 'StudioPreset')).toEqual(expected);
        expect(await pluginContext.presets.listPresetStateNamespaces(owner, 'openai', 'StudioPreset')).toEqual(expected);

        const res = await request(app)
            .post('/api/presets/state/list')
            .send({ apiId: 'openai', name: 'StudioPreset' });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ ok: true, namespaces: expected });
    });
});

describe('Leaf frontend client public/scripts/lib/state-list-client.js', () => {
    test('lists all 4 state kinds without importing public/script.js and returns structured error envelopes', async () => {
        const mod = await import('../public/scripts/lib/state-list-client.js');
        const source = fs.readFileSync(path.join(REPO_ROOT, 'public/scripts/lib/state-list-client.js'), 'utf8');
        expect(source).not.toMatch(/script\.js/);

        const calls = [];
        const fetchOk = jest.fn(async (url, init) => {
            calls.push({ url, body: init?.body ? JSON.parse(init.body) : null, headers: init?.headers });
            return {
                ok: true,
                status: 200,
                json: async () => ({ ok: true, namespaces: ['a', 'b'] }),
            };
        });
        const getHeaders = () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' });

        expect(await mod.listGlobalStateNamespaces({ getHeaders, fetchImpl: fetchOk }))
            .toEqual({ ok: true, namespaces: ['a', 'b'] });
        expect(await mod.listCharacterStateNamespaces('Alice.png', { getHeaders, fetchImpl: fetchOk }))
            .toEqual({ ok: true, namespaces: ['a', 'b'] });
        expect(await mod.listChatStateNamespaces({}, {
            resolveTarget: () => ({ is_group: false, avatar_url: 'Alice.png', file_name: 'chat-1' }),
            getHeaders,
            fetchImpl: fetchOk,
        })).toEqual({ ok: true, namespaces: ['a', 'b'] });
        expect(await mod.listPresetStateNamespaces({ collection: 'openai', target: 'Default' }, {
            resolvePresetTarget: () => ({ apiId: 'openai', name: 'Default' }),
            getHeaders,
            fetchImpl: fetchOk,
        })).toEqual({ ok: true, namespaces: ['a', 'b'] });

        expect(calls.map(c => c.url)).toEqual([
            '/api/state/list',
            '/api/characters/state/list',
            '/api/chats/state/list',
            '/api/presets/state/list',
        ]);
        expect(calls[1].body).toEqual({ avatar_url: 'Alice.png' });
        expect(calls[2].body).toEqual({ is_group: false, avatar_url: 'Alice.png', file_name: 'chat-1' });
        expect(calls[3].body).toEqual({ apiId: 'openai', name: 'Default' });

        // Validation errors return structured failure envelopes with empty namespaces
        const badAvatar = await mod.listCharacterStateNamespaces('   ', { getHeaders, fetchImpl: fetchOk });
        expect(badAvatar).toMatchObject({ ok: false, namespaces: [], reason: STATE_ERROR_REASONS.VALIDATION_ARGS });

        const badChat = await mod.listChatStateNamespaces({}, { resolveTarget: () => null, getHeaders, fetchImpl: fetchOk });
        expect(badChat).toMatchObject({ ok: false, namespaces: [], reason: STATE_ERROR_REASONS.VALIDATION_TARGET });

        const badPreset = await mod.listPresetStateNamespaces({}, { resolvePresetTarget: () => null, getHeaders, fetchImpl: fetchOk });
        expect(badPreset).toMatchObject({ ok: false, namespaces: [], reason: STATE_ERROR_REASONS.VALIDATION_TARGET });

        // HTTP error
        const fetch500 = jest.fn(async () => ({
            ok: false,
            status: 500,
            statusText: 'Server Error',
            text: async () => 'boom',
        }));
        const httpErr = await mod.listGlobalStateNamespaces({ getHeaders, fetchImpl: fetch500 });
        expect(httpErr).toMatchObject({ ok: false, namespaces: [], reason: STATE_ERROR_REASONS.HTTP_ERROR });

        // Transport error
        const fetchFail = jest.fn(async () => { throw new Error('offline'); });
        const netErr = await mod.listGlobalStateNamespaces({ getHeaders, fetchImpl: fetchFail });
        expect(netErr).toMatchObject({ ok: false, namespaces: [], reason: STATE_ERROR_REASONS.TRANSPORT_ERROR });
    });
});

describe('invalidateFloorStateCache', () => {
    test('invalidates targeted or all FloorState instances in memory without touching disk or creating orphans', async () => {
        expect(typeof floorState.invalidateFloorStateCache).toBe('function');

        const chat = [{ mes: 'hello', swipe_id: 0 }];
        const backing = new Map([
            ['ns_a__floor_log', { version: 1, commits: [{ floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/hp', value: 10 }] }] }],
            ['ns_b__floor_log', { version: 1, commits: [{ floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/mp', value: 5 }] }] }],
        ]);
        const writes = [];
        const deletes = [];
        const deps = {
            getChatState: jest.fn(async (ns) => ({ ok: true, state: backing.has(ns) ? structuredClone(backing.get(ns)) : null })),
            updateChatState: jest.fn(async (ns, updater) => {
                writes.push(ns);
                const next = updater(backing.get(ns) ?? null);
                backing.set(ns, structuredClone(next));
                return { ok: true, state: next, updated: true };
            }),
            deleteChatState: jest.fn(async (ns) => {
                deletes.push(ns);
                backing.delete(ns);
                return { ok: true };
            }),
            buildObjectPatchOperationsAsync: jest.fn(async () => []),
            getChat: () => chat,
            getCurrentChatId: () => 'chat-1',
        };

        const instA = floorState.createFloorStateWithDeps({ namespace: 'ns_a' }, deps);
        const instB = floorState.createFloorStateWithDeps({ namespace: 'ns_b' }, deps);

        try {
            // Prime caches
            expect(await instA.get()).toEqual({ ok: true, state: { hp: 10 } });
            expect(await instB.get()).toEqual({ ok: true, state: { mp: 5 } });

            // External server-side write appends a commit directly to both floor logs
            backing.get('ns_a__floor_log').commits.push({
                floor: 0,
                swipeId: 0,
                patches: [{ op: 'replace', path: '/hp', value: 99 }],
            });
            backing.get('ns_b__floor_log').commits.push({
                floor: 0,
                swipeId: 0,
                patches: [{ op: 'replace', path: '/mp', value: 42 }],
            });

            // Before invalidation, cached replays are served
            expect(await instA.get()).toEqual({ ok: true, state: { hp: 10 } });
            expect(await instB.get()).toEqual({ ok: true, state: { mp: 5 } });

            // Targeted invalidation refreshes only ns_a without writing anything
            floorState.invalidateFloorStateCache('ns_a');
            expect(await instA.get()).toEqual({ ok: true, state: { hp: 99 } });
            expect(await instB.get()).toEqual({ ok: true, state: { mp: 5 } });

            // Global invalidation (no namespace arg) refreshes ns_b as well
            floorState.invalidateFloorStateCache();
            expect(await instB.get()).toEqual({ ok: true, state: { mp: 42 } });

            // Must never create __orphans or mutate logs on disk
            expect(writes).toEqual([]);
            expect(deletes).toEqual([]);
            expect(backing.has('ns_a__orphans')).toBe(false);
            expect(backing.has('ns_b__orphans')).toBe(false);
        } finally {
            await instA.destroy();
            await instB.destroy();
        }
    });

    test('state-list-client normalizes Headers instances and defaults Content-Type to application/json', async () => {
        const calls = [];
        const fetchImpl = jest.fn(async (url, init) => {
            calls.push({ url, headers: init.headers });
            return {
                ok: true,
                status: 200,
                json: async () => ({ namespaces: ['alpha'] }),
            };
        });

        const resFromHeaders = await listGlobalStateNamespaces({
            getHeaders: () => new Headers({ 'X-CSRF-Token': 'tok-123' }),
            fetchImpl,
        });
        expect(resFromHeaders).toEqual({ ok: true, namespaces: ['alpha'] });
        expect(calls[0].headers).toMatchObject({
            'x-csrf-token': 'tok-123',
            'Content-Type': 'application/json',
        });

        const resFromAuthOnlyObject = await listCharacterStateNamespaces('Alice.png', {
            getHeaders: () => ({ Authorization: 'Bearer abc' }),
            fetchImpl,
        });
        expect(resFromAuthOnlyObject).toEqual({ ok: true, namespaces: ['alpha'] });
        expect(calls[1].headers).toEqual({
            Authorization: 'Bearer abc',
            'Content-Type': 'application/json',
        });
    });
});
