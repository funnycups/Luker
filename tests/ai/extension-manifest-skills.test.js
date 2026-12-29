import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';

import { createLukerVfs } from '../../src/ai/vfs/index.js';
import {
    listEnabledExtensionSkills,
    resolveExtensionSkillFile,
} from '../../src/ai/vfs/extension-skills.js';
import { createSkillsRouter } from '../../src/endpoints/skills.js';
import { createSkillRepository } from '../../src/skills/repository.js';
import { flushSettingsBackups, saveSettings } from '../../src/settings/service.js';
import { initStorage } from '../../src/storage/index.js';
import { event_types } from '../../public/scripts/events.js';
import { createSkillsApi } from '../../public/scripts/skills/api-client.js';
import {
    disposeDeferredChatRehydrations,
    flushDeferredChatRehydrations,
    rehydrateMutations,
} from '../../public/scripts/ai-bridge/rehydrate.js';
import {
    buildWorkbenchAvailableSkillsBlock,
    resolveWorkbenchVisibleSkills,
} from '../../public/scripts/extensions/workbench/model/ask.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function writeText(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
}

function makeSkillMd(name, description, body = '# Skill\n') {
    return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`;
}

function createFakeUserDirs(rootDir) {
    const dirs = {
        root: rootDir,
        extensions: path.join(rootDir, 'extensions'),
        characters: path.join(rootDir, 'characters'),
        chats: path.join(rootDir, 'chats'),
        groups: path.join(rootDir, 'groups'),
        groupChats: path.join(rootDir, 'group chats'),
        worlds: path.join(rootDir, 'worlds'),
        openAI_Settings: path.join(rootDir, 'OpenAI Settings'),
        themes: path.join(rootDir, 'themes'),
        backups: path.join(rootDir, 'backups'),
        states: path.join(rootDir, 'states'),
        user: path.join(rootDir, 'user'),
    };
    for (const d of Object.values(dirs)) {
        fs.mkdirSync(d, { recursive: true });
    }
    return dirs;
}

describe('Extension manifest skills, /skills/index.json, Workbench visibility, and VFS_MUTATED', () => {
    let tmpRoot;
    let builtInDir;
    let globalExtDir;
    let userDirs;
    let owner;

    beforeEach(async () => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-ext-skills-'));
        builtInDir = path.join(tmpRoot, 'builtin-extensions');
        globalExtDir = path.join(tmpRoot, 'global-extensions');
        userDirs = createFakeUserDirs(path.join(tmpRoot, 'user-root'));
        fs.mkdirSync(builtInDir, { recursive: true });
        fs.mkdirSync(globalExtDir, { recursive: true });

        owner = { handle: 'ext-skill-tester', directories: userDirs };
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => userDirs,
        });
        await saveSettings(owner, {
            main_api: 'openai',
            power_user: {},
            oai_settings: {},
            extension_settings: {
                disabledExtensions: [],
            },
        });
    });

    afterEach(async () => {
        await flushSettingsBackups(userDirs.root);
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('discovers manifest.json skills (string & array), applies user-over-global precedence, and projects read-only /skills/extensions/', async () => {
        // Built-in extension with array skills and nested reference doc
        writeText(path.join(builtInDir, 'alpha-ext', 'manifest.json'), JSON.stringify({
            display_name: 'Alpha',
            skills: ['ai', 'docs/extra-skill'],
        }));
        writeText(
            path.join(builtInDir, 'alpha-ext', 'ai', 'SKILL.md'),
            makeSkillMd('alpha-guide', 'Alpha primary guide', 'Alpha primary content\n'),
        );
        writeText(
            path.join(builtInDir, 'alpha-ext', 'ai', 'references', 'api.md'),
            'Alpha API reference\n',
        );
        writeText(
            path.join(builtInDir, 'alpha-ext', 'docs', 'extra-skill', 'SKILL.md'),
            makeSkillMd('alpha-extra', 'Alpha extra guide', 'Extra body\n'),
        );

        // Built-in third-party/ subfolder inside built-in dir must be ignored
        writeText(path.join(builtInDir, 'third-party', 'ignored-ext', 'manifest.json'), JSON.stringify({
            skills: 'ai',
        }));
        writeText(
            path.join(builtInDir, 'third-party', 'ignored-ext', 'ai', 'SKILL.md'),
            makeSkillMd('should-not-appear', 'Should be ignored'),
        );

        // Global extension with single string skill + overridden by user extension of same folder name
        writeText(path.join(globalExtDir, 'shared-ext', 'manifest.json'), JSON.stringify({
            skills: 'ai',
        }));
        writeText(
            path.join(globalExtDir, 'shared-ext', 'ai', 'SKILL.md'),
            makeSkillMd('shared-skill', 'Global version', 'Global body\n'),
        );
        writeText(path.join(userDirs.extensions, 'shared-ext', 'manifest.json'), JSON.stringify({
            skills: 'ai',
        }));
        writeText(
            path.join(userDirs.extensions, 'shared-ext', 'ai', 'SKILL.md'),
            makeSkillMd('shared-skill', 'User version', 'User body\n'),
        );

        const vfs = createLukerVfs({
            owner,
            builtInExtensionsDir: builtInDir,
            globalExtensionsDir: globalExtDir,
        });

        // Root /skills contains index.json and extensions
        expect((await vfs.readdir('/skills')).sort()).toEqual([
            'character',
            'extensions',
            'global',
            'index.json',
            'orch-preset',
            'preset',
            'workbench',
        ]);

        // /skills/extensions lists enabled extensions with skills (user overrides global)
        expect(await vfs.readdir('/skills/extensions')).toEqual(['alpha-ext', 'shared-ext']);
        expect(await vfs.readdir('/skills/extensions/alpha-ext')).toEqual(['alpha-extra', 'alpha-guide']);
        expect(await vfs.readdir('/skills/extensions/alpha-ext/alpha-guide')).toEqual(['references', 'SKILL.md'].sort((a, b) => a.localeCompare(b)));

        // Read skill text & buffer
        const alphaMd = await vfs.readFile('/skills/extensions/alpha-ext/alpha-guide/SKILL.md');
        expect(alphaMd).toContain('Alpha primary content');
        const refBuf = await vfs.readFileBuffer('/skills/extensions/alpha-ext/alpha-guide/references/api.md');
        expect(Buffer.from(refBuf).toString('utf8')).toBe('Alpha API reference\n');

        // User extension wins over global extension of the same name
        const sharedMd = await vfs.readFile('/skills/extensions/shared-ext/shared-skill/SKILL.md');
        expect(sharedMd).toContain('User body');
        expect(sharedMd).not.toContain('Global body');

        // Strictly read-only: write, mkdir, rm all throw EROFS
        await expect(vfs.writeFile('/skills/extensions/alpha-ext/alpha-guide/SKILL.md', 'overwrite')).rejects.toThrow(/EROFS/);
        await expect(vfs.mkdir('/skills/extensions/alpha-ext/alpha-guide/newdir')).rejects.toThrow(/EROFS/);
        await expect(vfs.rm('/skills/extensions/alpha-ext/alpha-guide/SKILL.md')).rejects.toThrow(/EROFS/);
        await expect(vfs.writeFile('/skills/index.json', '{}')).rejects.toThrow(/EROFS/);
        await expect(vfs.rm('/skills/index.json')).rejects.toThrow(/EROFS/);
    });

    test('real built-in orchestrator and memory-graph manifests expose valid AI skills', async () => {
        const skills = await listEnabledExtensionSkills({
            owner,
            builtInExtensionsDir: path.join(REPO_ROOT, 'public', 'scripts', 'extensions'),
            globalExtensionsDir: globalExtDir,
        });
        const byExt = new Map(skills.map((s) => [`${s.extension}/${s.name}`, s]));

        expect(byExt.has('orchestrator/orchestrator')).toBe(true);
        expect(byExt.get('orchestrator/orchestrator')).toMatchObject({
            name: 'orchestrator',
            extension: 'orchestrator',
            scope: { kind: 'extension', extension: 'orchestrator' },
            readOnly: true,
            path: '/skills/extensions/orchestrator/orchestrator/SKILL.md',
            dir: '/skills/extensions/orchestrator/orchestrator',
        });

        expect(byExt.has('memory-graph/memory-graph')).toBe(true);
        expect(byExt.get('memory-graph/memory-graph')).toMatchObject({
            name: 'memory-graph',
            extension: 'memory-graph',
            scope: { kind: 'extension', extension: 'memory-graph' },
            readOnly: true,
            path: '/skills/extensions/memory-graph/memory-graph/SKILL.md',
            dir: '/skills/extensions/memory-graph/memory-graph',
        });
    });

    test('filters disabledExtensions with normalized matching and hides them with ENOENT', async () => {
        writeText(path.join(builtInDir, 'memory-graph', 'manifest.json'), JSON.stringify({ skills: ['ai'] }));
        writeText(
            path.join(builtInDir, 'memory-graph', 'ai', 'SKILL.md'),
            makeSkillMd('memory-graph', 'MG guide'),
        );
        writeText(path.join(globalExtDir, 'cool-plugin', 'manifest.json'), JSON.stringify({ skills: ['ai'] }));
        writeText(
            path.join(globalExtDir, 'cool-plugin', 'ai', 'SKILL.md'),
            makeSkillMd('cool-skill', 'Cool plugin skill'),
        );
        writeText(path.join(builtInDir, 'active-ext', 'manifest.json'), JSON.stringify({ skills: ['ai'] }));
        writeText(
            path.join(builtInDir, 'active-ext', 'ai', 'SKILL.md'),
            makeSkillMd('active-skill', 'Active skill'),
        );

        await saveSettings(owner, {
            main_api: 'openai',
            power_user: {},
            oai_settings: {},
            extension_settings: {
                // Normalized match: memory_graph matches memory-graph, third-party/cool_plugin matches cool-plugin
                disabledExtensions: ['memory_graph', 'third-party/cool_plugin'],
            },
        });

        const vfs = createLukerVfs({
            owner,
            builtInExtensionsDir: builtInDir,
            globalExtensionsDir: globalExtDir,
        });

        expect(await vfs.readdir('/skills/extensions')).toEqual(['active-ext']);
        await expect(vfs.readdir('/skills/extensions/memory-graph')).rejects.toThrow(/ENOENT/);
        await expect(vfs.readFile('/skills/extensions/memory-graph/memory-graph/SKILL.md')).rejects.toThrow(/ENOENT/);
        await expect(vfs.readFile('/skills/extensions/cool-plugin/cool-skill/SKILL.md')).rejects.toThrow(/ENOENT/);
        expect(await vfs.readFile('/skills/extensions/active-ext/active-skill/SKILL.md')).toContain('Active skill');

        const indexDoc = JSON.parse(await vfs.readFile('/skills/index.json'));
        const names = indexDoc.skills.map((s) => s.name);
        expect(names).toContain('active-skill');
        expect(names).not.toContain('memory-graph');
        expect(names).not.toContain('cool-skill');
    });

    test('rejects .. traversal, dot-prefixed/.git paths, and symlink escapes inside manifest and skill dirs', async () => {
        // Secret file outside extension directory
        const outsideDir = path.join(tmpRoot, 'outside-secret');
        writeText(path.join(outsideDir, 'SKILL.md'), makeSkillMd('escaped', 'Escaped skill', 'TOP SECRET\n'));
        writeText(path.join(outsideDir, 'secret.txt'), 'OUTSIDE_SECRET_PAYLOAD\n');

        const extDir = path.join(builtInDir, 'unsafe-ext');
        writeText(path.join(extDir, 'manifest.json'), JSON.stringify({
            skills: [
                '../outside-secret',
                '/etc',
                '.hidden-skill',
                'symlink-skill',
                'safe-ai',
            ],
        }));
        writeText(path.join(extDir, '.hidden-skill', 'SKILL.md'), makeSkillMd('hidden-skill', 'Hidden'));
        fs.symlinkSync(outsideDir, path.join(extDir, 'symlink-skill'));

        // Safe skill dir containing malicious symlinks and hidden/.git entries
        const safeSkillDir = path.join(extDir, 'safe-ai');
        writeText(path.join(safeSkillDir, 'SKILL.md'), makeSkillMd('safe-skill', 'Safe skill', 'Clean body\n'));
        writeText(path.join(safeSkillDir, 'references', 'ok.md'), 'Allowed ref\n');
        writeText(path.join(safeSkillDir, '.secret'), 'DOTFILE_SECRET\n');
        writeText(path.join(safeSkillDir, '.git', 'config'), '[core]\n');
        fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(safeSkillDir, 'escape-link.txt'));
        fs.symlinkSync(path.join(safeSkillDir, '.secret'), path.join(safeSkillDir, 'dot-link.txt'));

        const ctx = {
            owner,
            builtInExtensionsDir: builtInDir,
            globalExtensionsDir: globalExtDir,
        };

        const discovered = await listEnabledExtensionSkills(ctx);
        expect(discovered.map((s) => s.name)).toEqual(['safe-skill']);
        expect(discovered[0].files).toEqual(['SKILL.md', 'references/ok.md']);

        // Direct API traversal / escape rejection
        expect(await resolveExtensionSkillFile(ctx, 'unsafe-ext', 'safe-skill', ['..', 'manifest.json'])).toBeNull();
        expect(await resolveExtensionSkillFile(ctx, 'unsafe-ext', 'safe-skill', ['.git', 'config'])).toBeNull();
        expect(await resolveExtensionSkillFile(ctx, 'unsafe-ext', 'safe-skill', ['.secret'])).toBeNull();
        expect(await resolveExtensionSkillFile(ctx, 'unsafe-ext', 'safe-skill', ['escape-link.txt'])).toBeNull();
        expect(await resolveExtensionSkillFile(ctx, 'unsafe-ext', 'safe-skill', ['dot-link.txt'])).toBeNull();

        // VFS projection enforcement
        const vfs = createLukerVfs(ctx);
        expect(await vfs.readdir('/skills/extensions/unsafe-ext/safe-skill')).toEqual(['references', 'SKILL.md'].sort((a, b) => a.localeCompare(b)));
        await expect(vfs.readFile('/skills/extensions/unsafe-ext/safe-skill/escape-link.txt')).rejects.toThrow(/ENOENT/);
        await expect(vfs.readFile('/skills/extensions/unsafe-ext/safe-skill/dot-link.txt')).rejects.toThrow(/ENOENT/);
        await expect(vfs.readFile('/skills/extensions/unsafe-ext/safe-skill/.secret')).rejects.toThrow(/ENOENT/);
        await expect(vfs.readFile('/skills/extensions/unsafe-ext/safe-skill/.git/config')).rejects.toThrow(/ENOENT/);
        expect(await vfs.readFile('/skills/extensions/unsafe-ext/safe-skill/references/ok.md')).toBe('Allowed ref\n');
    });

    test('/skills/index.json aggregates all 5 user skill scopes alongside enabled extension skills', async () => {
        const repo = createSkillRepository(userDirs.root);
        await repo.install({
            scope: { kind: 'workbench' },
            payload: {
                files: [
                    { path: 'SKILL.md', encoding: 'utf8', content: makeSkillMd('wb-skill', 'Workbench skill') },
                    { path: 'references/guide.md', encoding: 'utf8', content: 'Guide\n' },
                ],
            },
        });
        await repo.install({
            scope: { kind: 'global' },
            payload: { files: [{ path: 'SKILL.md', encoding: 'utf8', content: makeSkillMd('gl-skill', 'Global skill') }] },
        });
        await repo.install({
            scope: { kind: 'preset', name: 'MyPreset' },
            payload: { files: [{ path: 'SKILL.md', encoding: 'utf8', content: makeSkillMd('pr-skill', 'Preset skill') }] },
        });
        await repo.install({
            scope: { kind: 'orch-preset', mode: 'loop', name: 'Default' },
            payload: { files: [{ path: 'SKILL.md', encoding: 'utf8', content: makeSkillMd('op-skill', 'Orch preset skill') }] },
        });
        await repo.install({
            scope: { kind: 'character', characterFile: 'Alice.png' },
            payload: { files: [{ path: 'SKILL.md', encoding: 'utf8', content: makeSkillMd('ch-skill', 'Char skill') }] },
        });

        writeText(path.join(builtInDir, 'demo-ext', 'manifest.json'), JSON.stringify({ skills: ['ai'] }));
        writeText(path.join(builtInDir, 'demo-ext', 'ai', 'SKILL.md'), makeSkillMd('demo-skill', 'Demo ext skill'));
        writeText(path.join(builtInDir, 'demo-ext', 'ai', 'references', 'ref.md'), 'Ref\n');

        const vfs = createLukerVfs({
            owner,
            builtInExtensionsDir: builtInDir,
            globalExtensionsDir: globalExtDir,
        });

        const stat = await vfs.stat('/skills/index.json');
        expect(stat.isFile).toBe(true);
        const indexDoc = JSON.parse(await vfs.readFile('/skills/index.json'));
        expect(Array.isArray(indexDoc.skills)).toBe(true);

        const byKey = new Map(indexDoc.skills.map((s) => [`${s.scope}:${s.extension || ''}:${s.name}`, s]));
        expect(byKey.get('workbench::wb-skill')).toEqual({
            name: 'wb-skill',
            scope: 'workbench',
            extension: null,
            readOnly: false,
            description: 'Workbench skill',
            path: '/skills/workbench/wb-skill/SKILL.md',
            dir: '/skills/workbench/wb-skill',
            files: ['SKILL.md', 'references/guide.md'],
        });
        expect(byKey.get('global::gl-skill')).toMatchObject({
            scope: 'global',
            extension: null,
            readOnly: false,
            path: '/skills/global/gl-skill/SKILL.md',
        });
        expect(byKey.get('preset/MyPreset::pr-skill')).toMatchObject({
            scope: 'preset/MyPreset',
            readOnly: false,
            path: '/skills/preset/MyPreset/pr-skill/SKILL.md',
        });
        expect(byKey.get('orch-preset/loop/Default::op-skill')).toMatchObject({
            scope: 'orch-preset/loop/Default',
            readOnly: false,
            path: '/skills/orch-preset/loop/Default/op-skill/SKILL.md',
        });
        expect(byKey.get('character/Alice.png::ch-skill')).toMatchObject({
            scope: 'character/Alice.png',
            readOnly: false,
            path: '/skills/character/Alice.png/ch-skill/SKILL.md',
        });
        expect(byKey.get('extension:demo-ext:demo-skill')).toEqual({
            name: 'demo-skill',
            scope: 'extension',
            extension: 'demo-ext',
            readOnly: true,
            description: 'Demo ext skill',
            path: '/skills/extensions/demo-ext/demo-skill/SKILL.md',
            dir: '/skills/extensions/demo-ext/demo-skill',
            files: ['SKILL.md', 'references/ref.md'],
        });
    });

    test('GET /api/skills?includeExtensions=1 returns extension skills and api-client forwards includeExtensions', async () => {
        const repo = createSkillRepository(userDirs.root);
        await repo.install({
            scope: { kind: 'workbench' },
            payload: { files: [{ path: 'SKILL.md', encoding: 'utf8', content: makeSkillMd('wb-one', 'WB One') }] },
        });
        writeText(path.join(builtInDir, 'orchestrator', 'manifest.json'), JSON.stringify({ skills: ['ai'] }));
        writeText(path.join(builtInDir, 'orchestrator', 'ai', 'SKILL.md'), makeSkillMd('orchestrator', 'Orch skill'));

        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { profile: { handle: owner.handle }, directories: userDirs };
            next();
        });
        app.use('/api/skills', createSkillsRouter({
            getRepository: () => repo,
            getExtensionSkills: (req) => listEnabledExtensionSkills({
                owner: { handle: req.user.profile.handle, directories: req.user.directories },
                builtInExtensionsDir: builtInDir,
                globalExtensionsDir: globalExtDir,
            }),
        }));

        const withoutExt = await request(app).get('/api/skills?scope=all');
        expect(withoutExt.status).toBe(200);
        expect(withoutExt.body.map((e) => e.name)).toEqual(['wb-one']);

        const withExt = await request(app).get('/api/skills?scope=all&includeExtensions=1');
        expect(withExt.status).toBe(200);
        expect(withExt.body).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: 'wb-one', scope: { kind: 'workbench' } }),
            expect.objectContaining({
                name: 'orchestrator',
                scope: { kind: 'extension', extension: 'orchestrator' },
                readOnly: true,
                vfsPath: '/skills/extensions/orchestrator/orchestrator/SKILL.md',
            }),
        ]));

        // Verify browser api-client passes includeExtensions=1 when requested
        const seenUrls = [];
        const prevFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async (url) => {
            seenUrls.push(String(url));
            return { ok: true, status: 200, json: async () => [] };
        });
        try {
            const client = createSkillsApi({ getRequestHeaders: () => ({}) });
            await client.list({ scope: 'all' });
            await client.list({ scope: 'all', includeExtensions: true });
            expect(seenUrls).toEqual([
                '/api/skills?scope=all',
                '/api/skills?scope=all&includeExtensions=1',
            ]);
        } finally {
            globalThis.fetch = prevFetch;
        }
    });

    test('Workbench resolveWorkbenchVisibleSkills includes extension skills on wildcard, enforces workbench > extension > global precedence, respects deny, and renders /skills/extensions paths', async () => {
        const inventory = [
            { name: 'luker-vfs-and-schemas', scope: { kind: 'workbench' }, description: 'VFS schemas' },
            { name: 'collide-wb-ext', scope: { kind: 'workbench' }, description: 'Workbench wins' },
            {
                name: 'collide-wb-ext',
                scope: { kind: 'extension', extension: 'some-ext' },
                readOnly: true,
                vfsPath: '/skills/extensions/some-ext/collide-wb-ext/SKILL.md',
                description: 'Extension loses to workbench',
            },
            {
                name: 'collide-ext-global',
                scope: { kind: 'extension', extension: 'ext-a' },
                readOnly: true,
                vfsPath: '/skills/extensions/ext-a/collide-ext-global/SKILL.md',
                description: 'Extension beats global',
            },
            { name: 'collide-ext-global', scope: { kind: 'global' }, description: 'Global loses to extension' },
            {
                name: 'orchestrator',
                scope: { kind: 'extension', extension: 'orchestrator' },
                readOnly: true,
                vfsPath: '/skills/extensions/orchestrator/orchestrator/SKILL.md',
                description: 'Orchestrator skill',
            },
            {
                name: 'memory-graph',
                scope: { kind: 'extension', extension: 'memory-graph' },
                readOnly: true,
                description: 'Memory Graph skill without explicit vfsPath',
            },
            { name: 'rp-global-only', scope: { kind: 'global' }, description: 'Global RP skill' },
        ];

        const listSpy = jest.fn(async () => inventory);
        const ctx = { skills: { list: listSpy } };

        // Default wildcard includes workbench + extension skills (workbench > extension), excludes global
        const defaults = await resolveWorkbenchVisibleSkills(ctx, {});
        expect(listSpy).toHaveBeenCalledWith({ scope: 'all', includeExtensions: true });
        expect(defaults.map((s) => `${s.scope.kind}:${s.name}`)).toEqual([
            'extension:collide-ext-global',
            'workbench:collide-wb-ext',
            'workbench:luker-vfs-and-schemas',
            'extension:memory-graph',
            'extension:orchestrator',
        ]);

        // Deny filters extension skills; explicit global opt-in works and still yields to extension on collision
        const filtered = await resolveWorkbenchVisibleSkills(ctx, {
            skills: {
                visible: ['*', 'rp-global-only', 'collide-ext-global'],
                deny: ['orchestrator'],
            },
        });
        expect(filtered.map((s) => `${s.scope.kind}:${s.name}`)).toEqual([
            'extension:collide-ext-global',
            'workbench:collide-wb-ext',
            'workbench:luker-vfs-and-schemas',
            'extension:memory-graph',
            'global:rp-global-only',
        ]);

        const block = buildWorkbenchAvailableSkillsBlock(defaults);
        expect(block).toContain('- orchestrator (/skills/extensions/orchestrator/orchestrator/SKILL.md): Orchestrator skill');
        expect(block).toContain('- memory-graph (/skills/extensions/memory-graph/memory-graph/SKILL.md): Memory Graph skill without explicit vfsPath');
        expect(block).toContain('- luker-vfs-and-schemas (/skills/workbench/luker-vfs-and-schemas/SKILL.md): VFS schemas');
    });

    test('rehydrateMutations broadcasts VFS_MUTATED when mutations are applied and skips when none apply', async () => {
        expect(event_types.VFS_MUTATED).toBe('ai_vfs_mutated');

        const emitEvent = jest.fn(async () => {});
        const baseDeps = {
            invalidateResourceReadsByPrefix: jest.fn(),
            invalidateStateResources: jest.fn(async () => {}),
            invalidateChatStateCache: jest.fn(async () => {}),
            invalidateFloorStateCache: jest.fn(),
            reconcileServerSettingsDelta: jest.fn(),
            isGenerationInFlight: jest.fn(() => false),
            getActiveChatKey: jest.fn(() => 'Alice/chat1'),
            emitEvent,
            eventTypes: {
                SETTINGS_UPDATED: event_types.SETTINGS_UPDATED,
                VFS_MUTATED: event_types.VFS_MUTATED,
            },
        };

        const mutations = [
            { domain: 'ext_settings', target: 'orchestrator', action: 'write' },
            { domain: 'floor_state', target: { chatKey: 'Alice/chat1', namespace: 'luker_orchestrator_anchors' }, action: 'write' },
        ];
        const res = await rehydrateMutations(mutations, baseDeps);
        expect(res.errors).toEqual([]);
        expect(res.applied).toEqual(['ext_settings', 'floor_state']);
        expect(emitEvent).toHaveBeenCalledWith('ai_vfs_mutated', {
            mutations,
            applied: ['ext_settings', 'floor_state'],
        });

        // Unknown domain fails and produces empty applied -> VFS_MUTATED must not fire
        emitEvent.mockClear();
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const unknownRes = await rehydrateMutations(
                [{ domain: 'nonexistent_domain', target: 'x', action: 'write' }],
                baseDeps,
            );
            expect(unknownRes.applied).toEqual([]);
            expect(unknownRes.errors).toHaveLength(1);
            expect(emitEvent).not.toHaveBeenCalledWith('ai_vfs_mutated', expect.anything());
        } finally {
            errSpy.mockRestore();
        }
    });

    test('extensionsEnabled: false hides third-party extension skills and /runtime/code/user-extensions while keeping built-in skills', async () => {
        const gateBuiltIn = path.join(tmpRoot, 'gate-builtin');
        const gateGlobal = path.join(tmpRoot, 'gate-global');
        const gateUserExt = path.join(tmpRoot, 'gate-user');
        writeText(path.join(gateBuiltIn, 'orchestrator', 'ai', 'SKILL.md'), makeSkillMd('orchestrator', 'Built-in orchestrator skill'));
        writeText(path.join(gateBuiltIn, 'orchestrator', 'manifest.json'), JSON.stringify({ display_name: 'Orchestrator', skills: ['ai'] }));
        writeText(path.join(gateGlobal, 'ext-global', 'ai', 'SKILL.md'), makeSkillMd('ext-global', 'Global third-party skill'));
        writeText(path.join(gateGlobal, 'ext-global', 'manifest.json'), JSON.stringify({ display_name: 'Global Ext', skills: ['ai'] }));
        writeText(path.join(gateUserExt, 'ext-local', 'ai', 'SKILL.md'), makeSkillMd('ext-local', 'Local third-party skill'));
        writeText(path.join(gateUserExt, 'ext-local', 'manifest.json'), JSON.stringify({ display_name: 'Local Ext', skills: ['ai'] }));

        const gatedVfs = createLukerVfs({
            owner: { handle: owner.handle, directories: { ...userDirs, extensions: gateUserExt } },
            builtInExtensionsDir: gateBuiltIn,
            globalExtensionsDir: gateGlobal,
            thirdPartyExtensionsDir: gateGlobal,
            extensionsEnabled: false,
        });

        const indexDoc = JSON.parse(await gatedVfs.readFile('/skills/index.json'));
        const extNames = indexDoc.skills.filter((s) => s.scope === 'extension').map((s) => s.name);
        expect(extNames).toEqual(['orchestrator']);

        const codeEntries = await gatedVfs.readdir('/runtime/code');
        expect(codeEntries).not.toContain('user-extensions');
        await expect(gatedVfs.readdir('/runtime/code/user-extensions')).rejects.toThrow(/ENOENT/);
        await expect(gatedVfs.readFile('/runtime/code/user-extensions/ext-local/manifest.json')).rejects.toThrow(/ENOENT/);
    });

    test('flushDeferredChatRehydrations re-emits VFS_MUTATED with deferred flag once generation finishes', async () => {
        disposeDeferredChatRehydrations({ clearQueue: true });
        let generating = true;
        const emitEvent = jest.fn(async () => {});
        const deps = {
            invalidateResourceReadsByPrefix: jest.fn(),
            invalidateStateResources: jest.fn(async () => {}),
            invalidateChatStateCache: jest.fn(async () => {}),
            invalidateFloorStateCache: jest.fn(),
            reconcileServerSettingsDelta: jest.fn(),
            hasActiveChat: jest.fn(() => true),
            reloadCurrentChat: jest.fn(async () => {}),
            isGenerationInFlight: jest.fn(() => generating),
            getActiveChatKey: jest.fn(() => 'Alice/chat1'),
            emitEvent,
            eventTypes: {
                VFS_MUTATED: event_types.VFS_MUTATED,
            },
        };

        const deferredMutation = {
            domain: 'floor_state',
            target: { chatKey: 'Alice/chat1', namespace: 'luker_orchestrator_anchors' },
            action: 'write',
        };
        await rehydrateMutations([deferredMutation], deps);
        emitEvent.mockClear();

        generating = false;
        const flushed = await flushDeferredChatRehydrations(deps);
        expect(flushed.flushed).toBe(1);
        expect(flushed.errors).toEqual([]);
        expect(emitEvent).toHaveBeenCalledWith('ai_vfs_mutated', {
            mutations: [deferredMutation],
            applied: ['floor_state'],
            deferred: true,
        });
        disposeDeferredChatRehydrations({ clearQueue: true });
    });
});
