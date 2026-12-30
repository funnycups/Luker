import { afterAll, afterEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

import { diskCache } from '../src/characters/cache.js';
import { storageErrorHandler } from '../src/middleware/storage-errors.js';
import { setupPrivateEndpoints } from '../src/server/private-endpoints.js';
import { setReadOnly } from '../src/storage/read-only-mode.js';
import { isGatedPath } from '../src/sync/in-progress-gate.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function extractPrefix(layer) {
    if (!layer.regexp || layer.regexp.fast_slash) {
        return '';
    }
    let src = layer.regexp.source;
    src = src
        .replace(/^\^/, '')
        .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
        .replace(/\(\?=\\\/\|\$\)$/, '')
        .replace(/\$$/, '');
    let keyIdx = 0;
    const keys = layer.keys || [];
    src = src.replace(/\(\[\^\\\/\]\+\?\)/g, () => `:${keys[keyIdx++]?.name || 'param'}`);
    src = src.replace(/\\\//g, '/');
    return src;
}

async function collectMountedMutatingRoutes(stack, prefix = '', out = []) {
    for (const layer of stack || []) {
        if (layer.route) {
            const routePaths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
            const methods = Object.keys(layer.route.methods || {})
                .filter(method => layer.route.methods[method])
                .map(method => method.toUpperCase());
            for (const routePath of routePaths) {
                const normalized = routePath === '/'
                    ? ''
                    : (routePath.startsWith('/') ? routePath : `/${routePath}`);
                const fullPath = (prefix + normalized) || '/';
                for (const method of methods) {
                    if (MUTATING_METHODS.has(method)) {
                        out.push({ method, path: fullPath });
                    }
                }
            }
        } else if (layer.name === 'router' && layer.handle?.isLazyRouter && typeof layer.handle.load === 'function') {
            const subPrefix = extractPrefix(layer);
            const resolvedRouter = await layer.handle.load();
            if (resolvedRouter?.stack) {
                await collectMountedMutatingRoutes(resolvedRouter.stack, prefix + subPrefix, out);
            }
        } else if (layer.name === 'router' && layer.handle?.stack) {
            const subPrefix = extractPrefix(layer);
            await collectMountedMutatingRoutes(layer.handle.stack, prefix + subPrefix, out);
        }
    }
    return out;
}

function toSampleRequestPath(routePath) {
    return routePath
        .replace(/:[^/()]+(\([^)]+\))?\??/g, 'sample')
        .replace(/\*/g, 'sample');
}

// Read-only POST endpoints (legacy ST convention uses POST for body parameters)
const READ_ONLY_POST_ROUTES = new Set([
    'POST /api/ai/vfs/list',
    'POST /api/ai/vfs/read',
    'POST /api/ai/vfs/stat',
    'POST /api/assets/character',
    'POST /api/avatars/get',
    'POST /api/backgrounds/folders',
    'POST /api/backups/chat/download',
    'POST /api/backups/chat/get',
    'POST /api/bootstrap',
    'POST /api/characters/all',
    'POST /api/characters/chats',
    'POST /api/characters/export',
    'POST /api/characters/get',
    'POST /api/characters/snapshot',
    'POST /api/characters/state/get',
    'POST /api/characters/state/get-batch',
    'POST /api/characters/state/list',
    'POST /api/chats/export',
    'POST /api/chats/export/ticket',
    'POST /api/chats/get',
    'POST /api/chats/group/get',
    'POST /api/chats/group/info',
    'POST /api/chats/group/list',
    'POST /api/chats/recent',
    'POST /api/chats/search',
    'POST /api/chats/state/get',
    'POST /api/chats/state/get-batch',
    'POST /api/chats/state/list',
    'POST /api/content/importURL',
    'POST /api/content/importUUID',
    'POST /api/data-maid/report',
    'POST /api/extensions/version',
    'POST /api/files/list',
    'POST /api/files/sanitize-filename',
    'POST /api/files/verify',
    'POST /api/groups/all',
    'POST /api/images/folders',
    'POST /api/images/list/:folder?',
    'POST /api/luker-chatgpt/status',
    'POST /api/media/deletion-candidates',
    'POST /api/presets/state/get',
    'POST /api/presets/state/get-batch',
    'POST /api/presets/state/list',
    'POST /api/sd/comfy/workflow',
    'POST /api/sd/comfy/workflows',
    'POST /api/settings/bootstrap',
    'POST /api/settings/get',
    'POST /api/settings/get-snapshots',
    'POST /api/state/get',
    'POST /api/state/get-batch',
    'POST /api/state/list',
    'POST /api/stats/get',
    'POST /api/users/announcements/list',
    'POST /api/users/announcements/me/list',
    'POST /api/users/backup',
    'POST /api/users/backup/ticket',
    'POST /api/users/backups/config/get',
    'POST /api/users/config/get',
    'POST /api/users/config/structured/get',
    'POST /api/users/get',
    'POST /api/users/logs/get',
    'POST /api/users/overview',
    'POST /api/users/plugins/list',
    'POST /api/users/restore-backup/probe',
    'POST /api/users/settings/get',
    'POST /api/users/slugify',
    'POST /api/users/storage/inspect',
    'POST /api/users/storage/inspect-any',
    'POST /api/users/storage/status',
    'POST /api/users/update/apk-latest',
    'POST /api/users/update/desktop-latest',
    'POST /api/users/update/status',
    'POST /api/users/whats-new',
    'POST /api/vector/list',
    'POST /api/vector/models',
    'POST /api/vector/query',
    'POST /api/vector/query-by-vector',
    'POST /api/vector/query-multi',
    'POST /api/vector/rerank',
    'POST /api/vector/test',
    'POST /api/worldinfo/get',
    'POST /api/worldinfo/get-batch',
    'POST /api/worldinfo/list',
    'POST /api/worldinfo/list-lite',
]);

// Endpoints that invoke runGatedWrite(...) internally only around their final synced commit
// so long downloads / embedding compute do not starve sync writers.
const INTERNAL_RUN_GATED_WRITE_ROUTES = new Set([
    'POST /api/ai/turns/checkpoint',
    'POST /api/ai/turns/finalize',
    'POST /api/ai/turns/revert',
    'POST /api/ai/vfs/bash',
    'POST /api/ai/vfs/edit',
    'POST /api/ai/vfs/mkdir',
    'POST /api/ai/vfs/mv',
    'PUT /api/ai/vfs/raw',
    'POST /api/ai/vfs/rm',
    'POST /api/ai/vfs/write',
    'POST /api/assets/download',
    'POST /api/extensions/install',
    'POST /api/extensions/update',
    'POST /api/skills/import-from-url',
]);

// Endpoints that invoke runWholesaleWrite(...) internally around the resolved
// target user's exclusive writer lock (supporting cross-user admin restores and
// preventing concurrent readers during destructive restore/reset/cleanup).
const INTERNAL_WHOLESALE_WRITE_ROUTES = new Set([
    'POST /api/data-maid/delete',
    'POST /api/users/import/data-zip',
    'POST /api/users/lan-migration/import',
    'POST /api/users/reset-step2',
    'POST /api/users/restore-backup',
]);

// Transient, ephemeral, or explicitly unsynced local-only state (outside synced categories).
const TRANSIENT_OR_UNSYNCED_ROUTES = new Set([
    'DELETE /api/ai/sessions/:sessionId',
    'POST /api/ai/page/action',
    'POST /api/ai/turns/begin',
    'POST /api/chats/export/ticket/:ticket/cancel',
    'POST /api/data-maid/finalize',
    'POST /api/generation/:request_id/abort',
    // Host-local grant files live outside each user's synced data directory.
    'POST /api/luker-chatgpt/complete',
    'POST /api/luker-chatgpt/login',
    'POST /api/luker-chatgpt/logout',
    'POST /api/luker-chatgpt/switch',
    'POST /api/request-inspector/:id/abort',
    'POST /api/transient-sessions/close',
    'POST /api/trash/commit',
    'POST /api/users/backup/ticket/:ticket/cancel',
    'POST /api/users/lan-migration/address',
    'POST /api/users/lan-migration/offer',
    'POST /api/users/restore-backup/uploads',
    'PUT /api/users/restore-backup/uploads/:uploadId/chunks/:offset',
    'POST /api/users/restore-backup/uploads/:uploadId/finalize',
    'DELETE /api/users/restore-backup/uploads/:uploadId',
    'POST /api/ws-ticket',
]);

// Auth/account metadata and server-wide admin operations (never mutate per-user synced files).
const ACCOUNT_AND_ADMIN_GLOBAL_ROUTES = new Set([
    'DELETE /api/users/tokens/:id',
    'POST /api/users/announcements/create',
    'POST /api/users/announcements/delete',
    'POST /api/users/announcements/me/mark-read',
    'POST /api/users/announcements/update',
    'POST /api/users/backups/config/save',
    'POST /api/users/change-avatar',
    'POST /api/users/change-name',
    'POST /api/users/change-password',
    'POST /api/users/config/save',
    'POST /api/users/config/structured/save',
    'POST /api/users/create',
    'POST /api/users/delete',
    'POST /api/users/demote',
    'POST /api/users/device-auth/approve',
    'POST /api/users/device-auth/deny',
    'POST /api/users/disable',
    'POST /api/users/enable',
    'POST /api/users/import/config',
    'POST /api/users/import/global-extensions',
    'POST /api/users/import-whitelist/add',
    'POST /api/users/logs/clear',
    'POST /api/users/logout',
    'POST /api/users/plugins/delete',
    'POST /api/users/plugins/install',
    'POST /api/users/plugins/install-dependencies',
    'POST /api/users/plugins/update',
    'POST /api/users/promote',
    'POST /api/users/reset-step1',
    'POST /api/users/set-quota',
    'POST /api/users/settings/save',
    'POST /api/users/storage/migrate',
    'POST /api/users/storage/migrate/reset',
    'POST /api/users/tokens',
    'POST /api/users/update/ring',
    'POST /api/users/update/start',
    'POST /api/users/whats-new/ack',
]);

// Stateless external AI/SD/TTS/STT/search/translate/tokenizer proxy prefixes.
const PROXY_AND_TOKENIZER_PREFIXES = [
    '/api/anthropic/',
    '/api/azure/',
    '/api/backends/',
    '/api/extra/',
    '/api/google/',
    '/api/horde/',
    '/api/minimax/',
    '/api/nanogpt/',
    '/api/novelai/',
    '/api/openai/',
    '/api/openrouter/',
    '/api/provider-request/',
    '/api/search/',
    '/api/speech/',
    '/api/tokenizers/',
    '/api/translate/',
    '/api/volcengine/',
];

// Explicit non-workflow / non-user-data SD proxy endpoints (workflow writes and character-sources ARE gated).
const SD_PROXY_ROUTES = new Set([
    'POST /api/sd/aimlapi/generate-image',
    'POST /api/sd/aimlapi/models',
    'POST /api/sd/bfl/generate',
    'POST /api/sd/chat-image/generate',
    'POST /api/sd/chat-image/models',
    'POST /api/sd/chutes/generate',
    'POST /api/sd/chutes/models',
    'POST /api/sd/comfy/generate',
    'POST /api/sd/comfy/loras',
    'POST /api/sd/comfy/models',
    'POST /api/sd/comfy/object-info/node',
    'POST /api/sd/comfy/object-info/search',
    'POST /api/sd/comfy/ping',
    'POST /api/sd/comfy/samplers',
    'POST /api/sd/comfy/schedulers',
    'POST /api/sd/comfy/upload-references',
    'POST /api/sd/comfy/vaes',
    'POST /api/sd/comfyrunpod/generate',
    'POST /api/sd/comfyrunpod/ping',
    'POST /api/sd/custom-openai/generate',
    'POST /api/sd/custom-openai/models',
    'POST /api/sd/drawthings/generate',
    'POST /api/sd/drawthings/get-model',
    'POST /api/sd/drawthings/get-upscaler',
    'POST /api/sd/drawthings/ping',
    'POST /api/sd/electronhub/generate',
    'POST /api/sd/electronhub/models',
    'POST /api/sd/electronhub/sizes',
    'POST /api/sd/falai/generate',
    'POST /api/sd/falai/models',
    'POST /api/sd/generate',
    'POST /api/sd/get-model',
    'POST /api/sd/huggingface/generate',
    'POST /api/sd/minimax/generate',
    'POST /api/sd/models',
    'POST /api/sd/nanogpt/generate',
    'POST /api/sd/nanogpt/models',
    'POST /api/sd/ping',
    'POST /api/sd/pollinations/generate',
    'POST /api/sd/pollinations/models',
    'POST /api/sd/samplers',
    'POST /api/sd/schedulers',
    'POST /api/sd/sd-next/upscalers',
    'POST /api/sd/sdcpp/generate',
    'POST /api/sd/sdcpp/models',
    'POST /api/sd/sdcpp/ping',
    'POST /api/sd/set-model',
    'POST /api/sd/stability/generate',
    'POST /api/sd/together/generate',
    'POST /api/sd/together/models',
    'POST /api/sd/upscalers',
    'POST /api/sd/vaes',
    'POST /api/sd/workersai/generate',
    'POST /api/sd/workersai/models',
    'POST /api/sd/xai/generate',
    'POST /api/sd/zai/generate',
    'POST /api/sd/zai/generate-video',
]);

function isExplicitlyExempt(route) {
    const key = `${route.method} ${route.path}`;
    if (READ_ONLY_POST_ROUTES.has(key)) return true;
    if (INTERNAL_RUN_GATED_WRITE_ROUTES.has(key)) return true;
    if (INTERNAL_WHOLESALE_WRITE_ROUTES.has(key)) return true;
    if (TRANSIENT_OR_UNSYNCED_ROUTES.has(key)) return true;
    if (ACCOUNT_AND_ADMIN_GLOBAL_ROUTES.has(key)) return true;
    if (SD_PROXY_ROUTES.has(key)) return true;
    if (route.method === 'POST' && PROXY_AND_TOKENIZER_PREFIXES.some(prefix => route.path.startsWith(prefix))) {
        return true;
    }
    return false;
}

afterAll(() => {
    diskCache.dispose();
});

describe('Express mutating route sync-write-gate audit', () => {
    test('every mounted POST/PUT/PATCH/DELETE route in setupPrivateEndpoints is either gated or explicitly classified', async () => {
        const app = express();
        setupPrivateEndpoints(app);

        const mountedRoutes = await collectMountedMutatingRoutes(app._router.stack);
        expect(mountedRoutes.length).toBeGreaterThan(0);

        const unclassified = [];
        const doubleClassified = [];
        const seenKeys = new Set();

        for (const route of mountedRoutes) {
            const key = `${route.method} ${route.path}`;
            seenKeys.add(key);

            const samplePath = toSampleRequestPath(route.path);
            const gated = isGatedPath(samplePath);
            const exempt = isExplicitlyExempt(route);

            if (!gated && !exempt) {
                unclassified.push(`${key} (sample=${samplePath})`);
            }
            if (gated && exempt) {
                doubleClassified.push(key);
            }
        }

        expect(unclassified).toEqual([]);
        expect(doubleClassified).toEqual([]);

        // Ensure explicit exempt lists stay pruned when routes are removed or migrated to GATED_ROUTES.
        const staleExemptions = [
            ...READ_ONLY_POST_ROUTES,
            ...INTERNAL_RUN_GATED_WRITE_ROUTES,
            ...INTERNAL_WHOLESALE_WRITE_ROUTES,
            ...TRANSIENT_OR_UNSYNCED_ROUTES,
            ...ACCOUNT_AND_ADMIN_GLOBAL_ROUTES,
            ...SD_PROXY_ROUTES,
        ].filter(key => !seenKeys.has(key));
        expect(staleExemptions).toEqual([]);
    });
});

describe('Storage read-only mode write-route 503 guard audit', () => {
    afterEach(() => {
        setReadOnly(false);
    });

    test.each([
        ['POST', '/api/ai/turns/revert'],
        ['POST', '/api/ai/vfs/edit'],
        ['POST', '/api/ai/vfs/mkdir'],
        ['POST', '/api/ai/vfs/mv'],
        ['PUT', '/api/ai/vfs/raw'],
        ['POST', '/api/ai/vfs/rm'],
        ['POST', '/api/ai/vfs/write'],
        ['POST', '/api/media/delete'],
        ['POST', '/api/sprites/delete'],
        ['POST', '/api/sprites/upload-zip'],
        ['POST', '/api/sprites/upload'],
        ['POST', '/api/skills/extract-embed/execute'],
        ['POST', '/api/skills/import-bundled'],
        ['POST', '/api/skills/import-from-url'],
        ['POST', '/api/skills/rename-scope'],
        ['POST', '/api/skills/copy-scope'],
        ['POST', '/api/skills/global'],
        ['DELETE', '/api/skills/global/demo'],
        ['DELETE', '/api/skills/global/demo/file'],
        ['POST', '/api/skills/global/demo/file/rename'],
        ['POST', '/api/skills/global/demo/rename'],
        ['POST', '/api/skills/global/demo/move-scope'],
        ['POST', '/api/skills/global/demo/file/write'],
        ['POST', '/api/skills/global/demo/file/edit'],
        ['POST', '/api/image-metadata/folders/create'],
        ['POST', '/api/image-metadata/folders/set-thumbnails'],
        ['POST', '/api/image-metadata/folders/update'],
        ['POST', '/api/image-metadata/folders/delete'],
        ['POST', '/api/image-metadata/folders/assign'],
        ['POST', '/api/image-metadata/folders/unassign'],
        ['POST', '/api/image-metadata/cleanup'],
        ['POST', '/api/sd/character-sources/fetch-image'],
        ['POST', '/api/sd/character-sources/promote-local-image'],
        ['POST', '/api/sd/character-sources/promote-staged'],
        ['POST', '/api/sd/character-sources/rollback-staged-promotion'],
        ['POST', '/api/sd/character-sources/complete-staged-promotion'],
        ['POST', '/api/extensions/install'],
        ['POST', '/api/extensions/update'],
        ['POST', '/api/extensions/branches'],
        ['POST', '/api/extensions/switch'],
        ['POST', '/api/extensions/move'],
        ['POST', '/api/extensions/delete'],
        ['POST', '/api/backups/chat/delete'],
        ['POST', '/api/backups/chat/prune'],
        ['POST', '/api/users/backups/prune'],
        ['POST', '/api/users/restore-backup'],
        ['POST', '/api/users/lan-migration/import'],
        ['POST', '/api/users/import/data-zip'],
        ['POST', '/api/users/reset-step2'],
    ])('%s %s returns 503 storage_read_only when storage is read-only', async (method, routePath) => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-ro-audit-'));
        try {
            const app = express();
            app.use(express.json());
            app.use((req, _res, next) => {
                req.user = {
                    profile: { handle: 'admin-ro', admin: true },
                    directories: {
                        root: tmpRoot,
                        backups: path.join(tmpRoot, 'backups'),
                        characters: path.join(tmpRoot, 'characters'),
                        userImages: path.join(tmpRoot, 'user/images'),
                        extensions: path.join(tmpRoot, 'extensions'),
                    },
                };
                next();
            });
            setupPrivateEndpoints(app);
            app.use(storageErrorHandler);

            setReadOnly(true, 'storage migration in progress');
            const res = await request(app)[method.toLowerCase()](routePath).send({});
            expect(res.status).toBe(503);
            expect(res.body).toMatchObject({ error: 'storage_read_only' });
        } finally {
            setReadOnly(false);
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
