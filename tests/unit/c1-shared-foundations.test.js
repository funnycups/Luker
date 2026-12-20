import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, test } from '@jest/globals';
import express from 'express';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tempDirs = [];

function createTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function makeUserDirs(root) {
    const dirs = {
        root,
        backups: path.join(root, 'backups'),
        cardApps: path.join(root, 'card-apps'),
        characters: path.join(root, 'characters'),
        chats: path.join(root, 'chats'),
        groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'),
        userImages: path.join(root, 'user', 'images'),
        worlds: path.join(root, 'worlds'),
        thumbnailsBg: path.join(root, 'thumbnails', 'bg'),
        thumbnailsAvatar: path.join(root, 'thumbnails', 'avatar'),
        thumbnailsPersona: path.join(root, 'thumbnails', 'persona'),
        themes: path.join(root, 'themes'),
        movingUI: path.join(root, 'movingUI'),
        quickreplies: path.join(root, 'QuickReplies'),
        openAI_Settings: path.join(root, 'OpenAI Settings'),
        koboldAI_Settings: path.join(root, 'KoboldAI Settings'),
        novelAI_Settings: path.join(root, 'NovelAI Settings'),
        textGen_Settings: path.join(root, 'TextGen Settings'),
        instruct: path.join(root, 'instruct'),
        context: path.join(root, 'context'),
        sysprompt: path.join(root, 'sysprompt'),
        reasoning: path.join(root, 'reasoning'),
    };
    for (const dirPath of Object.values(dirs)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
    return dirs;
}

function collectStaticRelativeImports(entryFile) {
    const visited = new Set();
    const stack = [];
    const cycles = [];
    const edges = new Map();

    const importPattern = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;

    function visit(filePath) {
        const resolved = path.resolve(filePath);
        if (stack.includes(resolved)) {
            cycles.push([...stack.slice(stack.indexOf(resolved)), resolved]);
            return;
        }
        if (visited.has(resolved)) {
            return;
        }
        visited.add(resolved);
        stack.push(resolved);
        const source = fs.readFileSync(resolved, 'utf8');
        const deps = [];
        for (const match of source.matchAll(importPattern)) {
            const spec = match[1];
            const depPath = path.resolve(path.dirname(resolved), spec);
            if (!fs.existsSync(depPath)) {
                continue;
            }
            deps.push(depPath);
            visit(depPath);
        }
        edges.set(resolved, deps);
        stack.pop();
    }

    visit(entryFile);
    return { visited, edges, cycles };
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('C1 shared storage foundations', () => {
    test('json-utils exports isPlainRecord, cloneJsonRecord, and RFC 6901 encodeJsonPointerSegment', async () => {
        const { isPlainRecord, cloneJsonRecord, encodeJsonPointerSegment } = await import('../../src/storage/json-utils.js');

        expect(isPlainRecord({})).toBe(true);
        expect(isPlainRecord({ a: 1 })).toBe(true);
        expect(isPlainRecord(null)).toBe(false);
        expect(isPlainRecord(undefined)).toBe(false);
        expect(isPlainRecord([])).toBe(false);
        expect(isPlainRecord('text')).toBe(false);
        expect(isPlainRecord(42)).toBe(false);

        const original = { nested: { list: [1, { ok: true }] } };
        const cloned = cloneJsonRecord(original);
        expect(cloned).toEqual(original);
        expect(cloned).not.toBe(original);
        expect(cloned.nested).not.toBe(original.nested);
        expect(cloneJsonRecord(undefined)).toBeUndefined();

        expect(encodeJsonPointerSegment('plain')).toBe('plain');
        expect(encodeJsonPointerSegment('a/b')).toBe('a~1b');
        expect(encodeJsonPointerSegment('a~b')).toBe('a~0b');
        expect(encodeJsonPointerSegment('~1/a~0')).toBe('~01~1a~00');
    });

    test('world-settings-cleanup clears matching references and yields exact reversible rollbackOps', async () => {
        const { collectWorldSettingsCleanupPlan } = await import('../../src/storage/world-settings-cleanup.js');
        const { applyJsonPatch } = await import('../../src/storage/repositories/json-patch.js');

        const settings = {
            world_info_settings: {
                world_info: {
                    charLore: [
                        { name: 'Alice.png', extraBooks: ['DeletedBook'] },
                        { name: 'Bob.png', extraBooks: ['KeepBook', 'DeletedBook'] },
                        { name: 'Carol.png', extraBooks: ['DeletedBook'] },
                    ],
                    globalSelect: ['DeletedBook', 'KeepBook', 'OtherDeleted'],
                    pinnedWorlds: ['KeepPinned', 'OtherDeleted'],
                },
            },
            world_info: {
                charLore: [
                    { name: 'Legacy.png', extraBooks: ['OtherDeleted', 'KeepLegacy'] },
                ],
                globalSelect: ['DeletedBook'],
                pinnedWorlds: ['DeletedBook', 'KeepLegacy'],
            },
            power_user: {
                persona_description_lorebook: 'DeletedBook',
                persona_descriptions: {
                    'persona/with~slash.png': { lorebook: 'OtherDeleted', description: 'Keep me' },
                    'keep.png': { lorebook: 'KeepBook', description: 'Untouched' },
                },
            },
        };

        const emptyPlan = collectWorldSettingsCleanupPlan(settings, []);
        expect(emptyPlan).toEqual({ patchOps: [], rollbackOps: [], cleared: [] });

        const plan = collectWorldSettingsCleanupPlan(settings, ['DeletedBook', 'OtherDeleted']);
        expect(plan.patchOps.length).toBeGreaterThan(0);
        expect(plan.rollbackOps.length).toBeGreaterThan(0);
        expect(plan.cleared.length).toBeGreaterThan(0);

        const patched = applyJsonPatch(settings, plan.patchOps);
        expect(patched.world_info_settings.world_info.charLore).toEqual([
            { name: 'Bob.png', extraBooks: ['KeepBook'] },
        ]);
        expect(patched.world_info_settings.world_info.globalSelect).toEqual(['KeepBook']);
        expect(patched.world_info_settings.world_info.pinnedWorlds).toEqual(['KeepPinned']);
        expect(patched.world_info.charLore).toEqual([
            { name: 'Legacy.png', extraBooks: ['KeepLegacy'] },
        ]);
        expect(patched.world_info.globalSelect).toEqual([]);
        expect(patched.world_info.pinnedWorlds).toEqual(['KeepLegacy']);
        expect(patched.power_user.persona_description_lorebook).toBe('');
        expect(patched.power_user.persona_descriptions['persona/with~slash.png']).toEqual({
            lorebook: '',
            description: 'Keep me',
        });
        expect(patched.power_user.persona_descriptions['keep.png']).toEqual({
            lorebook: 'KeepBook',
            description: 'Untouched',
        });

        const restored = applyJsonPatch(patched, plan.rollbackOps);
        expect(restored).toEqual(settings);
    });

    test('media-path-guard allows valid user/images files and blocks traversal, _sandbox_tmp, and symlink escapes', async () => {
        const { resolveConfinedMediaPath } = await import('../../src/storage/media-path-guard.js');

        const root = createTempDir('luker-mpg-');
        const outside = createTempDir('luker-mpg-outside-');
        const dirs = makeUserDirs(root);

        const validFile = path.join(dirs.userImages, 'album', 'ok.png');
        fs.mkdirSync(path.dirname(validFile), { recursive: true });
        fs.writeFileSync(validFile, 'img');

        const sandboxFile = path.join(dirs.userImages, '_sandbox_tmp', 'sess', 'temp.png');
        fs.mkdirSync(path.dirname(sandboxFile), { recursive: true });
        fs.writeFileSync(sandboxFile, 'tmp');

        const secretFile = path.join(root, 'secrets.json');
        fs.writeFileSync(secretFile, '{}');

        const outsideFile = path.join(outside, 'leak.png');
        fs.writeFileSync(outsideFile, 'secret');

        const leafEscape = path.join(dirs.userImages, 'escape.png');
        fs.symlinkSync(outsideFile, leafEscape);

        const dirEscapeTarget = path.join(dirs.userImages, 'symdir');
        fs.symlinkSync(outside, dirEscapeTarget);

        const charCard = path.join(dirs.characters, 'Alice.png');
        fs.writeFileSync(charCard, 'card');
        const charSprite = path.join(dirs.characters, 'Alice', 'joy.png');
        fs.mkdirSync(path.dirname(charSprite), { recursive: true });
        fs.writeFileSync(charSprite, 'sprite');

        const resolvedRel = await resolveConfinedMediaPath(root, '/user/images/album/ok.png');
        expect(resolvedRel).not.toBeNull();
        expect(resolvedRel.diskPath).toBe(path.resolve(validFile));
        expect(resolvedRel.clientPath).toBe('/user/images/album/ok.png');
        expect(resolvedRel.exists).toBe(true);

        const resolvedAbs = await resolveConfinedMediaPath(root, validFile);
        expect(resolvedAbs).not.toBeNull();
        expect(resolvedAbs.diskPath).toBe(path.resolve(validFile));

        expect(await resolveConfinedMediaPath(root, '/user/images/../secrets.json')).toBeNull();
        expect(await resolveConfinedMediaPath(root, outsideFile)).toBeNull();
        expect(await resolveConfinedMediaPath(root, '/user/images/escape.png')).toBeNull();
        expect(await resolveConfinedMediaPath(root, '/user/images/symdir/leak.png')).toBeNull();
        expect(await resolveConfinedMediaPath(root, '/user/images/_sandbox_tmp/sess/temp.png')).toBeNull();

        const allowedSandbox = await resolveConfinedMediaPath(root, '/user/images/_sandbox_tmp/sess/temp.png', {
            allowSandboxTmp: true,
        });
        expect(allowedSandbox).not.toBeNull();
        expect(allowedSandbox.diskPath).toBe(path.resolve(sandboxFile));

        const charOptions = {
            allowedRoots: [dirs.userImages, dirs.characters],
            subdirOnlyRoots: [dirs.characters],
            userImagesDir: dirs.userImages,
        };
        expect(await resolveConfinedMediaPath(root, '/characters/Alice.png', charOptions)).toBeNull();
        const resolvedSprite = await resolveConfinedMediaPath(root, '/characters/Alice/joy.png', charOptions);
        expect(resolvedSprite).not.toBeNull();
        expect(resolvedSprite.diskPath).toBe(path.resolve(charSprite));
    });

    test('SecretManager mutations and card-app file writes/deletes throw StorageReadOnlyError when storage is read-only', async () => {
        const { initStorage, setReadOnly } = await import('../../src/storage/index.js');
        const { StorageReadOnlyError } = await import('../../src/storage/errors.js');
        const { SecretManager, SECRET_KEYS } = await import('../../src/secrets/manager.js');
        const { extractCardAppFiles, deleteCardAppFiles } = await import('../../src/characters/card-app-files.js');

        const root = createTempDir('luker-ro-');
        const dirs = makeUserDirs(root);

        const manager = new SecretManager(dirs);
        const secretId = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-test-1234', 'Initial');

        const appDir = path.join(dirs.cardApps, 'Alice');
        fs.mkdirSync(appDir, { recursive: true });
        fs.writeFileSync(path.join(appDir, 'index.js'), 'export const x = 1;');

        await initStorage({ mode: 'fs', directoriesByHandle: () => dirs });
        setReadOnly(true);
        try {
            expect(() => manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-blocked')).toThrow(StorageReadOnlyError);
            expect(() => manager.deleteSecret(SECRET_KEYS.OPENAI, secretId)).toThrow(StorageReadOnlyError);
            expect(() => manager.rotateSecret(SECRET_KEYS.OPENAI, secretId)).toThrow(StorageReadOnlyError);
            expect(() => manager.renameSecret(SECRET_KEYS.OPENAI, secretId, 'Renamed')).toThrow(StorageReadOnlyError);
            expect(() => manager.migrateFlatSecrets()).toThrow(StorageReadOnlyError);

            expect(() => extractCardAppFiles(
                { data: { extensions: { card_app: { files: { 'a.js': 'console.log(1);' } } } } },
                'Bob',
                dirs.cardApps,
            )).toThrow(StorageReadOnlyError);
            expect(() => deleteCardAppFiles('Alice', dirs.cardApps)).toThrow(StorageReadOnlyError);

            expect(fs.existsSync(path.join(dirs.cardApps, 'Bob', 'a.js'))).toBe(false);
            expect(fs.existsSync(path.join(appDir, 'index.js'))).toBe(true);
            expect(manager.readSecret(SECRET_KEYS.OPENAI, secretId)).toBe('sk-test-1234');
        } finally {
            setReadOnly(false);
        }
    });

    test('plugin-context has no static import cycle and no direct import of server private-endpoints or endpoints/secrets', () => {
        const pluginContextPath = path.join(REPO_ROOT, 'src', 'plugin-context.js');
        const source = fs.readFileSync(pluginContextPath, 'utf8');
        expect(source).not.toMatch(/from\s+['"]\.\/server\/private-endpoints\.js['"]/);
        expect(source).not.toMatch(/from\s+['"]\.\/endpoints\/secrets\.js['"]/);

        const { visited, cycles } = collectStaticRelativeImports(pluginContextPath);
        const privateEndpointsPath = path.join(REPO_ROOT, 'src', 'server', 'private-endpoints.js');
        const usersAdminPath = path.join(REPO_ROOT, 'src', 'endpoints', 'users-admin.js');
        const pluginLoaderPath = path.join(REPO_ROOT, 'src', 'plugin-loader.js');

        expect(visited.has(privateEndpointsPath)).toBe(false);
        expect(visited.has(usersAdminPath)).toBe(false);
        expect(visited.has(pluginLoaderPath)).toBe(false);

        const pluginContextCycles = cycles.filter(chain => chain.includes(pluginContextPath));
        expect(pluginContextCycles).toEqual([]);
    });

    test('endpoint modules re-export legacy helper symbols with identity parity', async () => {
        const secretsMod = await import('../../src/secrets/manager.js');
        const secretsEndpoint = await import('../../src/endpoints/secrets.js');
        for (const name of [
            'SECRET_KEYS',
            'SECRETS_FILE',
            'SecretManager',
            'readSecret',
            'writeSecret',
            'deleteSecret',
            'readSecretState',
            'getAllSecrets',
            'SecretResolutionError',
            'parseRequestedSecretId',
            'resolveSecretValue',
            'resolveRequestSecret',
            'requireRequestSecret',
            'migrateFlatSecrets',
        ]) {
            expect(secretsEndpoint[name]).toBe(secretsMod[name]);
        }

        const seedingMod = await import('../../src/content-seeding/index.js');
        const contentEndpoint = await import('../../src/endpoints/content-manager.js');
        for (const name of [
            'CONTENT_TYPES',
            'CONTENT_SCOPE',
            'seedContentForUser',
            'checkForNewContent',
            'getDefaultPresets',
            'getDefaultPresetFile',
            'getContentOfType',
            'getUserTargetByType',
            'getGlobalTargetByType',
        ]) {
            expect(contentEndpoint[name]).toBe(seedingMod[name]);
        }

        const cardAppMod = await import('../../src/characters/card-app-files.js');
        const cardAppEndpoint = await import('../../src/endpoints/card-app.js');
        for (const name of ['deleteCardAppFiles', 'extractCardAppFiles', 'packCardAppFiles']) {
            expect(cardAppEndpoint[name]).toBe(cardAppMod[name]);
        }

        const thumbMod = await import('../../src/media/thumbnails.js');
        const thumbEndpoint = await import('../../src/endpoints/thumbnails.js');
        expect(thumbEndpoint.invalidateThumbnail).toBe(thumbMod.invalidateThumbnail);

        const spriteMod = await import('../../src/media/sprites.js');
        const spriteEndpoint = await import('../../src/endpoints/sprites.js');
        expect(spriteEndpoint.importRisuSprites).toBe(spriteMod.importRisuSprites);
    });

    test('media-cleanup normalizes owner shapes and skips symlinks escaping userRoot on delete', async () => {
        const { initStorage } = await import('../../src/storage/index.js');
        const { collectCharactersBatchCandidates, router } = await import('../../src/endpoints/media-cleanup.js');

        const root = createTempDir('luker-mc-');
        const outside = createTempDir('luker-mc-outside-');
        const dirs = makeUserDirs(root);

        const outsideFile = path.join(outside, 'keep.png');
        fs.writeFileSync(outsideFile, 'outside-data');
        const symlinkPath = path.join(dirs.userImages, 'evil-link.png');
        fs.symlinkSync(outsideFile, symlinkPath);

        const normalFile = path.join(dirs.userImages, 'safe.png');
        fs.writeFileSync(normalFile, 'safe-data');

        await initStorage({ mode: 'fs', directoriesByHandle: () => dirs });

        const byOwner = await collectCharactersBatchCandidates(
            { handle: 'alice', directories: dirs },
            ['Missing.png'],
            { includeChats: false },
        );
        const byProfile = await collectCharactersBatchCandidates(
            { profile: { handle: 'alice' }, directories: dirs },
            ['Missing.png'],
            { includeChats: false },
        );
        expect(byOwner).toEqual(byProfile);

        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { profile: { handle: 'alice' }, directories: dirs };
            next();
        });
        app.use('/media', router);

        const server = app.listen(0, '127.0.0.1');
        await new Promise(resolve => server.once('listening', resolve));
        try {
            const { port } = server.address();
            const res = await fetch(`http://127.0.0.1:${port}/media/delete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    paths: ['/user/images/evil-link.png', '/user/images/safe.png'],
                }),
            });
            expect(res.status).toBe(200);
            const body = await res.json();
            expect(body.deleted).toEqual(['/user/images/safe.png']);
            expect(body.skipped).toEqual(['/user/images/evil-link.png']);
            expect(fs.existsSync(outsideFile)).toBe(true);
            expect(fs.existsSync(symlinkPath)).toBe(true);
            expect(fs.existsSync(normalFile)).toBe(false);
        } finally {
            await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
        }
    });

    test('media-cleanup POST /delete enforces transient session auth through in-root directory symlinks to _sandbox_tmp', async () => {
        const { initStorage } = await import('../../src/storage/index.js');
        const {
            TRANSIENT_SESSION_HEADER,
            closeTransientSession,
            createTransientSession,
            writeTransientImage,
        } = await import('../../src/transient-sessions.js');
        const { router } = await import('../../src/endpoints/media-cleanup.js');

        const root = createTempDir('luker-mc-sym-');
        const dirs = makeUserDirs(root);
        dirs.states = path.join(root, 'states');
        fs.mkdirSync(dirs.states, { recursive: true });

        await initStorage({ mode: 'fs', directoriesByHandle: () => dirs });

        const owner = { readyState: 1, OPEN: 1 };
        const session = await createTransientSession({ userHandle: 'alice', directories: dirs, owner });
        try {
            const stagedClientPath = await writeTransientImage(
                session,
                'file.png',
                Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            );
            const stagedDiskPath = path.join(dirs.root, stagedClientPath);
            const symdirPath = path.join(dirs.userImages, 'symdir');
            fs.symlinkSync(session.directory, symdirPath);

            const formalFile = path.join(dirs.userImages, 'formal.png');
            fs.writeFileSync(formalFile, 'keep-me');

            const app = express();
            app.use(express.json());
            app.use((req, _res, next) => {
                req.user = { profile: { handle: 'alice' }, directories: dirs };
                next();
            });
            app.use('/api/media', router);

            const server = app.listen(0, '127.0.0.1');
            await new Promise(resolve => server.once('listening', resolve));
            try {
                const { port } = server.address();
                const url = `http://127.0.0.1:${port}/api/media/delete`;

                // Unauthorized request through directory symlink must return 403 and keep both files intact.
                const blockedRes = await fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        paths: ['/user/images/formal.png', '/user/images/symdir/file.png'],
                    }),
                });
                expect(blockedRes.status).toBe(403);
                expect(fs.existsSync(stagedDiskPath)).toBe(true);
                expect(fs.existsSync(formalFile)).toBe(true);

                // Authorized transient session request must be allowed to delete its own staged file.
                const allowedRes = await fetch(url, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        [TRANSIENT_SESSION_HEADER]: session.id,
                    },
                    body: JSON.stringify({
                        paths: ['/user/images/symdir/file.png'],
                    }),
                });
                expect(allowedRes.status).toBe(200);
                const allowedBody = await allowedRes.json();
                expect(allowedBody.deleted).toEqual(['/user/images/symdir/file.png']);
                expect(fs.existsSync(stagedDiskPath)).toBe(false);
            } finally {
                await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
            }
        } finally {
            owner.readyState = 3;
            await closeTransientSession(session);
        }
    });

    test('packCardAppFiles and deleteCardAppFiles reject empty sanitized charId values', async () => {
        const { initStorage } = await import('../../src/storage/index.js');
        const { packCardAppFiles, deleteCardAppFiles } = await import('../../src/characters/card-app-files.js');

        const root = createTempDir('luker-cardapp-sanitize-');
        const dirs = makeUserDirs(root);
        const siblingDir = path.join(dirs.cardApps, 'Alice');
        fs.mkdirSync(siblingDir, { recursive: true });
        fs.writeFileSync(path.join(siblingDir, 'index.js'), 'export const keep = true;');

        await initStorage({ mode: 'fs', directoriesByHandle: () => dirs });

        const charData = { data: { extensions: { card_app: { enabled: true } } } };
        expect(packCardAppFiles(charData, '..', dirs.cardApps)).toBe(false);
        expect(charData.data.extensions.card_app.files).toBeUndefined();

        deleteCardAppFiles('..', dirs.cardApps);
        expect(fs.existsSync(path.join(siblingDir, 'index.js'))).toBe(true);
    });

    test('SecretManager read paths skip file creation under read-only mode and migrateFlatSecrets rethrows StorageReadOnlyError', async () => {
        const { initStorage, setReadOnly } = await import('../../src/storage/index.js');
        const { StorageReadOnlyError } = await import('../../src/storage/errors.js');
        const { SecretManager, migrateFlatSecrets, SECRETS_FILE } = await import('../../src/secrets/manager.js');

        const root = createTempDir('luker-secrets-ro-');
        const dirs = makeUserDirs(root);
        const secretsPath = path.join(dirs.root, SECRETS_FILE);
        const manager = new SecretManager(dirs);

        await initStorage({ mode: 'fs', directoriesByHandle: () => dirs });
        setReadOnly(true);
        try {
            const state = manager.getSecretState();
            expect(Object.values(state).every(v => v === null)).toBe(true);
            expect(manager.getAllSecrets()).toEqual({});
            expect(fs.existsSync(secretsPath)).toBe(false);

            expect(() => migrateFlatSecrets([dirs])).toThrow(StorageReadOnlyError);
        } finally {
            setReadOnly(false);
        }
    });

    test('media-path-guard rejects dangling intermediate directory symlinks when mustExist is false', async () => {
        const { resolveConfinedMediaPath } = await import('../../src/storage/media-path-guard.js');

        const root = createTempDir('luker-mpg-dangling-');
        const dirs = makeUserDirs(root);
        const danglingDir = path.join(dirs.userImages, 'dangling_dir');
        fs.symlinkSync('/nonexistent/outside', danglingDir);

        const resolved = await resolveConfinedMediaPath(root, '/user/images/dangling_dir/file.png', {
            allowedRoots: [dirs.userImages],
            rejectSymlinks: true,
            mustExist: false,
        });
        expect(resolved).toBeNull();
    });
});
