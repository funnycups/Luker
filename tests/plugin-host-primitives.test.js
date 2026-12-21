import { afterEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import storage from 'node-persist';

import {
    ENABLE_ACCOUNTS,
    getUserByHandle,
} from '../src/users.js';
import {
    evictUserSkillResources,
    invalidateSkillMemoryIndex,
} from '../src/skills/index-invalidation.js';
import { setBundledSkillsDefaultRoot } from '../src/skills/bundled.js';
import {
    setupPrivateEndpoints,
} from '../src/server/private-endpoints.js';

function watchStorageGetItem() {
    if (typeof storage.getItem === 'function') {
        const spy = jest.spyOn(storage, 'getItem');
        return () => spy.mock.calls.length;
    }
    return () => {
        expect(storage.getItem).toBeUndefined();
        return 0;
    };
}

describe('getUserByHandle', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('returns sanitized DEFAULT_USER in single-user mode without touching node-persist', async () => {
        expect(ENABLE_ACCOUNTS).toBe(false);
        const getCallCount = watchStorageGetItem();

        const profile = await getUserByHandle('default-user');
        expect(profile).not.toBeNull();
        expect(profile).toEqual({
            handle: 'default-user',
            name: 'User',
            created: expect.any(Number),
            enabled: true,
            admin: true,
        });
        expect('password' in profile).toBe(false);
        expect('salt' in profile).toBe(false);
        expect(getCallCount()).toBe(0);
    });

    test('returns null for unknown, empty, whitespace, or non-string handles in single-user mode', async () => {
        const getCallCount = watchStorageGetItem();

        for (const badHandle of ['unknown-user', '', '   ', null, undefined, 123]) {
            const result = await getUserByHandle(/** @type {any} */ (badHandle));
            expect(result).toBeNull();
        }
        expect(getCallCount()).toBe(0);
    });

    test('reads sanitized account profiles from storage in multi-user mode including disabled accounts', async () => {
        const prevEnv = process.env.SILLYTAVERN_ENABLEUSERACCOUNTS;
        const prevDataRoot = globalThis.DATA_ROOT;
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-users-by-handle-'));

        process.env.SILLYTAVERN_ENABLEUSERACCOUNTS = 'true';
        globalThis.DATA_ROOT = tmpRoot;

        try {
            const usersMod = await import('../src/users.js?multi-user-test=1');
            expect(usersMod.ENABLE_ACCOUNTS).toBe(true);

            await usersMod.initUserStorage(tmpRoot);
            await storage.setItem(usersMod.toKey('alice'), {
                handle: 'alice',
                name: 'Alice',
                created: 1700000000000,
                password: 'hashed-password',
                salt: 'salt-value',
                enabled: true,
                admin: false,
            });
            await storage.setItem(usersMod.toKey('bob'), {
                handle: 'bob',
                name: 'Bob',
                created: 1700000001000,
                password: 'bob-password',
                salt: 'bob-salt',
                enabled: false,
                admin: true,
            });

            const alice = await usersMod.getUserByHandle('alice');
            expect(alice).toEqual({
                handle: 'alice',
                name: 'Alice',
                created: 1700000000000,
                enabled: true,
                admin: false,
            });
            expect('password' in alice).toBe(false);
            expect('salt' in alice).toBe(false);

            const bob = await usersMod.getUserByHandle('bob');
            expect(bob).toEqual({
                handle: 'bob',
                name: 'Bob',
                created: 1700000001000,
                enabled: false,
                admin: true,
            });
            expect('password' in bob).toBe(false);
            expect('salt' in bob).toBe(false);

            expect(await usersMod.getUserByHandle('nonexistent')).toBeNull();
            expect(await usersMod.getUserByHandle('')).toBeNull();
            expect(await usersMod.getUserByHandle('   ')).toBeNull();

            // Even after node-persist is initialized, single-user getUserByHandle still never touches storage.
            const getItemSpy = jest.spyOn(storage, 'getItem');
            expect(await getUserByHandle('default-user')).toMatchObject({ handle: 'default-user' });
            expect(getItemSpy).not.toHaveBeenCalled();

            await storage.clear();
        } finally {
            if (prevEnv === undefined) {
                delete process.env.SILLYTAVERN_ENABLEUSERACCOUNTS;
            } else {
                process.env.SILLYTAVERN_ENABLEUSERACCOUNTS = prevEnv;
            }
            globalThis.DATA_ROOT = prevDataRoot;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});

describe('invalidateSkillMemoryIndex', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('is a safe no-op for missing, empty, or non-string handles', () => {
        expect(() => invalidateSkillMemoryIndex('nonexistent')).not.toThrow();
        expect(() => invalidateSkillMemoryIndex('')).not.toThrow();
        expect(() => invalidateSkillMemoryIndex(/** @type {any} */ (null))).not.toThrow();
        expect(() => invalidateSkillMemoryIndex(/** @type {any} */ (undefined))).not.toThrow();
        expect(invalidateSkillMemoryIndex('nonexistent')).toBeUndefined();
        expect(invalidateSkillMemoryIndex('')).toBeUndefined();
    });

    test('invalidates the cached memoryIndex for a user registered via setupPrivateEndpoints', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-skill-invalidate-'));
        const userRoot = path.join(tmpRoot, 'alice');
        const globalSkillsDir = path.join(userRoot, 'skills', 'global');
        fs.mkdirSync(globalSkillsDir, { recursive: true });

        try {
            const app = express();
            app.use((req, _res, next) => {
                req.user = {
                    profile: { handle: 'alice' },
                    directories: { root: userRoot },
                };
                next();
            });
            setupPrivateEndpoints(app);

            const res = await request(app).get('/api/skills?scope=all');
            expect(res.status).toBe(200);

            // Allow the lazy initial memoryIndex.rebuild() kicked off during GET /api/skills to finish.
            await new Promise(resolve => setTimeout(resolve, 30));

            const readdirSpy = jest.spyOn(fs.promises, 'readdir');
            expect(invalidateSkillMemoryIndex('alice')).toBeUndefined();

            await new Promise(resolve => setTimeout(resolve, 30));
            expect(readdirSpy).toHaveBeenCalledWith(globalSkillsDir);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('evictUserSkillResources clears cached resources and re-enables bundled skill population', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-skill-evict-'));
        const defaultRoot = path.join(tmpRoot, 'default');
        const bundledSkillDir = path.join(defaultRoot, 'skills', 'global', 'starter-skill');
        fs.mkdirSync(bundledSkillDir, { recursive: true });
        fs.writeFileSync(path.join(bundledSkillDir, 'SKILL.md'), '---\nname: starter-skill\ndescription: Starter\n---\nHello\n');

        const userRoot = path.join(tmpRoot, 'bob');
        fs.mkdirSync(userRoot, { recursive: true });

        try {
            const app = express();
            app.set('lukerDefaultRoot', defaultRoot);
            app.use((req, _res, next) => {
                req.user = {
                    profile: { handle: 'bob' },
                    directories: { root: userRoot },
                };
                next();
            });
            setupPrivateEndpoints(app);

            const firstRes = await request(app).get('/api/skills?scope=all');
            expect(firstRes.status).toBe(200);
            expect(fs.existsSync(path.join(userRoot, 'skills', 'global', 'starter-skill', 'SKILL.md'))).toBe(true);

            // Simulate account reset / delete wiping userRoot + evicting runtime caches
            fs.rmSync(userRoot, { recursive: true, force: true });
            fs.mkdirSync(userRoot, { recursive: true });
            evictUserSkillResources('bob');

            const secondRes = await request(app).get('/api/skills?scope=all');
            expect(secondRes.status).toBe(200);
            expect(fs.existsSync(path.join(userRoot, 'skills', 'global', 'starter-skill', 'SKILL.md'))).toBe(true);
        } finally {
            setBundledSkillsDefaultRoot(null);
            evictUserSkillResources('bob');
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
