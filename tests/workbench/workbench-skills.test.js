// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

import { encodeScopePath, decodeScopePath, isValidScope, scopeLabel } from '../../src/skills/scope.js';
import { createSkillRepository } from '../../src/skills/repository.js';
import { createMemoryIndex } from '../../src/skills/memory-index.js';
import {
    ensureFreshInstallPopulate,
    buildBundledManifest,
    importBundledSkills,
} from '../../src/skills/bundled.js';
import { createSkillsRouter } from '../../src/endpoints/skills.js';
import { createSkillsApi } from '../../public/scripts/skills/api-client.js';
import { createLukerVfs } from '../../src/ai/vfs/index.js';
import { createTurnLedgerManager } from '../../src/ai/turn-ledger.js';
import { initStorage, setReadOnly } from '../../src/storage/index.js';
import { saveSettings } from '../../src/settings/service.js';
import {
    askSystemPrompt,
    resolveWorkbenchVisibleSkills,
    buildWorkbenchAvailableSkillsBlock,
    runAsk,
} from '../../public/scripts/extensions/workbench/model/ask.js';
import * as skillManagerPanel from '../../public/scripts/skills/skill-manager-panel.js';
import * as scopePicker from '../../public/scripts/skills/scope-picker.js';
import * as embedImportDialog from '../../public/scripts/skills/embed-import-dialog.js';
import * as bundledBrowser from '../../public/scripts/skills/bundled-browser.js';

function makeOwnerDirs(rootDir, handle) {
    const userRoot = path.join(rootDir, handle);
    const dirs = {
        root: userRoot,
        characters: path.join(userRoot, 'characters'),
        chats: path.join(userRoot, 'chats'),
        groupChats: path.join(userRoot, 'group chats'),
        groups: path.join(userRoot, 'groups'),
        worlds: path.join(userRoot, 'worlds'),
        openAI_Settings: path.join(userRoot, 'OpenAI Settings'),
        novelAI_Settings: path.join(userRoot, 'NovelAI Settings'),
        koboldAI_Settings: path.join(userRoot, 'KoboldAI Settings'),
        textGen_Settings: path.join(userRoot, 'TextGen Settings'),
        instruct: path.join(userRoot, 'instruct'),
        context: path.join(userRoot, 'context'),
        sysprompt: path.join(userRoot, 'sysprompt'),
        reasoning: path.join(userRoot, 'reasoning'),
        states: path.join(userRoot, 'states'),
        themes: path.join(userRoot, 'themes'),
        quickReplies: path.join(userRoot, 'QuickReplies'),
        movingUI: path.join(userRoot, 'movingUI'),
        backups: path.join(userRoot, 'backups'),
        extensions: path.join(userRoot, 'extensions'),
        skills: path.join(userRoot, 'skills'),
        cardApps: path.join(userRoot, 'card-apps'),
        thumbnailsAvatar: path.join(userRoot, 'thumbnails', 'avatar'),
    };
    for (const dirPath of Object.values(dirs)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
    return dirs;
}

async function seedSkill(root, scopeDir, name, description, body = 'Body\n') {
    const dir = path.join(root, 'skills', scopeDir, name);
    await fsPromises.mkdir(dir, { recursive: true });
    await fsPromises.writeFile(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`,
        'utf8',
    );
}

describe('Task 10: Unified workbench skill scope, bundled migration & Skill Manager integration', () => {
    let tempRoot;
    let defaultRoot;
    let userRoot;

    beforeEach(async () => {
        tempRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'luker-wb-skills-'));
        defaultRoot = path.join(tempRoot, 'default');
        userRoot = path.join(tempRoot, 'user');
        await fsPromises.mkdir(defaultRoot, { recursive: true });
        await fsPromises.mkdir(userRoot, { recursive: true });
    });

    afterEach(async () => {
        setReadOnly(false);
        jest.restoreAllMocks();
        await fsPromises.rm(tempRoot, { recursive: true, force: true });
    });

    describe('5th canonical SkillScope: workbench', () => {
        test('encodeScopePath, decodeScopePath, isValidScope, and scopeLabel handle workbench scope', () => {
            expect(encodeScopePath({ kind: 'workbench' })).toBe('workbench');
            expect(decodeScopePath('workbench')).toEqual({ kind: 'workbench' });
            expect(isValidScope({ kind: 'workbench' })).toBe(true);
            expect(scopeLabel({ kind: 'workbench' })).toBe('workbench');
            expect(() => decodeScopePath('workbench/extra')).toThrow(/no sub-path/i);
        });

        test('SkillRepository.list({ scope: "all" }) includes workbench while createMemoryIndex excludes workbench', async () => {
            const repo = createSkillRepository(userRoot);
            await repo.install({
                scope: { kind: 'workbench' },
                payload: { files: [{ path: 'SKILL.md', encoding: 'utf8', content: '---\nname: wb-helper\ndescription: WB helper\n---\nBody\n' }] },
            });
            await repo.install({
                scope: { kind: 'global' },
                payload: { files: [{ path: 'SKILL.md', encoding: 'utf8', content: '---\nname: rp-rule\ndescription: RP rule\n---\nBody\n' }] },
            });

            const all = await repo.list({ scope: 'all' });
            expect(all.map(s => `${s.scope.kind}:${s.name}`).sort()).toEqual([
                'global:rp-rule',
                'workbench:wb-helper',
            ]);
            const wbOnly = await repo.list({ scope: { kind: 'workbench' } });
            expect(wbOnly.map(s => s.name)).toEqual(['wb-helper']);

            const memIdx = createMemoryIndex(repo);
            await memIdx.rebuild();
            const visibleInRp = memIdx.getVisible({});
            expect(visibleInRp.map(s => s.name)).toEqual(['rp-rule']);
        });
    });

    describe('Multi-scope bundled skills & targeted restore', () => {
        beforeEach(async () => {
            await seedSkill(defaultRoot, 'global', 'director-turn-workflow-zh', 'Bundled global skill', 'Default global body\n');
            await seedSkill(defaultRoot, 'workbench', 'luker-authoring-playbooks', 'Bundled authoring playbook', 'Default authoring body\n');
            await seedSkill(defaultRoot, 'workbench', 'luker-ui-and-code-map', 'Bundled UI map', 'Default UI body\n');
        });

        test('ensureFreshInstallPopulate seeds workbench for upgrading users who already have global, and never overwrites edits or resurrects deleted skills', async () => {
            const repo = createSkillRepository(userRoot);
            // Existing upgrading user already has a global skill, no skills/workbench/ dir yet
            await repo.install({
                scope: { kind: 'global' },
                payload: { files: [{ path: 'SKILL.md', encoding: 'utf8', content: '---\nname: user-custom-global\ndescription: Custom\n---\nMine\n' }] },
            });

            const first = await ensureFreshInstallPopulate({ defaultRoot, userRoot });
            expect(first.populated).toBe(true);
            expect(first.installed).toBe(2);
            // Global was NOT overwritten/populated with bundled global skill
            expect(await repo.get('director-turn-workflow-zh', { kind: 'global' })).toBeNull();
            expect(await repo.get('user-custom-global', { kind: 'global' })).not.toBeNull();
            // Workbench WAS populated
            expect(await repo.get('luker-authoring-playbooks', { kind: 'workbench' })).not.toBeNull();
            expect(await repo.get('luker-ui-and-code-map', { kind: 'workbench' })).not.toBeNull();

            // User edits one workbench skill and deletes ALL workbench skills
            await repo.writeFile({
                scope: { kind: 'workbench' },
                name: 'luker-authoring-playbooks',
                path: 'SKILL.md',
                content: '---\nname: luker-authoring-playbooks\ndescription: User edited\n---\nEdited body\n',
            });
            const second = await ensureFreshInstallPopulate({ defaultRoot, userRoot });
            expect(second.populated).toBe(false);
            expect((await repo.get('luker-authoring-playbooks', { kind: 'workbench' })).description).toBe('User edited');

            // User deletes ALL workbench skills; directory skills/workbench/ remains intact on disk
            await repo.delete('luker-authoring-playbooks', { kind: 'workbench' });
            await repo.delete('luker-ui-and-code-map', { kind: 'workbench' });
            expect(await repo.list({ scope: { kind: 'workbench' } })).toEqual([]);

            const third = await ensureFreshInstallPopulate({ defaultRoot, userRoot });
            expect(third.populated).toBe(false);
            expect(await repo.list({ scope: { kind: 'workbench' } })).toEqual([]);
        });

        test('buildBundledManifest includes scope and importBundledSkills({ scope, name }) restores only the targeted skill', async () => {
            const repo = createSkillRepository(userRoot);
            await importBundledSkills({ defaultRoot, repository: repo });

            const manifest = await buildBundledManifest({ defaultRoot });
            expect(manifest).toEqual(expect.arrayContaining([
                expect.objectContaining({ name: 'director-turn-workflow-zh', scope: { kind: 'global' } }),
                expect.objectContaining({ name: 'luker-authoring-playbooks', scope: { kind: 'workbench' } }),
                expect.objectContaining({ name: 'luker-ui-and-code-map', scope: { kind: 'workbench' } }),
            ]));

            // Edit both a global skill and two workbench skills
            await repo.writeFile({
                scope: { kind: 'global' },
                name: 'director-turn-workflow-zh',
                path: 'SKILL.md',
                content: '---\nname: director-turn-workflow-zh\ndescription: Edited global\n---\nCustom global\n',
            });
            await repo.writeFile({
                scope: { kind: 'workbench' },
                name: 'luker-authoring-playbooks',
                path: 'SKILL.md',
                content: '---\nname: luker-authoring-playbooks\ndescription: Edited authoring\n---\nCustom authoring\n',
            });
            await repo.writeFile({
                scope: { kind: 'workbench' },
                name: 'luker-ui-and-code-map',
                path: 'SKILL.md',
                content: '---\nname: luker-ui-and-code-map\ndescription: Edited UI\n---\nCustom UI\n',
            });

            // Restore ONLY luker-authoring-playbooks in workbench scope
            const targeted = await importBundledSkills({
                defaultRoot,
                repository: repo,
                scope: { kind: 'workbench' },
                name: 'luker-authoring-playbooks',
            });
            expect(targeted).toEqual({ installed: 0, replaced: 1, alreadyInstalled: 0 });
            expect((await repo.get('luker-authoring-playbooks', { kind: 'workbench' })).description).toBe('Bundled authoring playbook');
            // Unrelated edited skills remain untouched
            expect((await repo.get('director-turn-workflow-zh', { kind: 'global' })).description).toBe('Edited global');
            expect((await repo.get('luker-ui-and-code-map', { kind: 'workbench' })).description).toBe('Edited UI');
        });

        test('REST POST /api/skills/import-bundled forwards { scope, name } and protects workbench from rename/copy/deleteScope', async () => {
            const repo = createSkillRepository(userRoot);
            const app = express();
            app.set('lukerDefaultRoot', defaultRoot);
            app.use(express.json());
            app.use('/api/skills', createSkillsRouter({ getRepository: () => repo }));

            const res = await request(app)
                .post('/api/skills/import-bundled')
                .send({ scope: { kind: 'workbench' }, name: 'luker-authoring-playbooks' })
                .expect(200);
            expect(res.body).toEqual({ installed: 1, replaced: 0, alreadyInstalled: 0 });
            expect(await repo.get('luker-authoring-playbooks', { kind: 'workbench' })).not.toBeNull();
            expect(await repo.get('director-turn-workflow-zh', { kind: 'global' })).toBeNull();

            const listWb = await request(app).get('/api/skills?scope=workbench').expect(200);
            expect(listWb.body.map(s => s.name)).toEqual(['luker-authoring-playbooks']);

            await request(app).post('/api/skills/rename-scope').send({ scope: { kind: 'workbench' }, newName: 'x' }).expect(400);
            await request(app).post('/api/skills/copy-scope').send({ fromScope: { kind: 'workbench' }, toScope: { kind: 'preset', name: 'p' } }).expect(400);
            await request(app).delete('/api/skills/workbench').expect(400);
        });

        test('importBundledSkills, REST route, and api-client reject empty or non-string name filter without clobbering edited skills', async () => {
            const repo = createSkillRepository(userRoot);
            await importBundledSkills({ defaultRoot, repository: repo });

            // Edit a workbench skill so any accidental bulk overwrite would be caught immediately
            await repo.writeFile({
                scope: { kind: 'workbench' },
                name: 'luker-authoring-playbooks',
                path: 'SKILL.md',
                content: '---\nname: luker-authoring-playbooks\ndescription: User edited\n---\nKeep me\n',
            });

            for (const badName of ['', '   ', 123, ['luker-authoring-playbooks'], {}]) {
                await expect(importBundledSkills({
                    defaultRoot,
                    repository: repo,
                    scope: { kind: 'workbench' },
                    name: badName,
                })).rejects.toThrow(/invalid bundled skill name/i);
            }
            expect((await repo.get('luker-authoring-playbooks', { kind: 'workbench' })).description).toBe('User edited');

            const app = express();
            app.set('lukerDefaultRoot', defaultRoot);
            app.use(express.json());
            app.use('/api/skills', createSkillsRouter({ getRepository: () => repo }));

            await request(app)
                .post('/api/skills/import-bundled')
                .send({ scope: { kind: 'workbench' }, name: '' })
                .expect(400);
            await request(app)
                .post('/api/skills/import-bundled')
                .send({ scope: { kind: 'workbench' }, name: '   ' })
                .expect(400);
            await request(app)
                .post('/api/skills/import-bundled')
                .send({ name: 123 })
                .expect(400);
            expect((await repo.get('luker-authoring-playbooks', { kind: 'workbench' })).description).toBe('User edited');

            // api-client preserves explicit empty name so server rejects with HTTP 400 instead of running bulk overwrite
            const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({ installed: 0, replaced: 0, alreadyInstalled: 0 }),
            });
            const api = createSkillsApi({ getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok' }) });
            await api.importBundled({ scope: { kind: 'workbench' }, name: '' });
            expect(fetchSpy).toHaveBeenLastCalledWith(
                '/api/skills/import-bundled',
                expect.objectContaining({
                    method: 'POST',
                    body: JSON.stringify({ scope: { kind: 'workbench' }, name: '' }),
                }),
            );
            await api.importBundled({ name: '' });
            expect(fetchSpy).toHaveBeenLastCalledWith(
                '/api/skills/import-bundled',
                expect.objectContaining({
                    method: 'POST',
                    body: JSON.stringify({ name: '' }),
                }),
            );
        });
    });

    describe('LukerVfs unified /skills/ mount', () => {
        test('/skills/workbench/<name>/SKILL.md supports read/write/diff3 revert and /skills/system & /skills/user return ENOENT', async () => {
            const handle = 'vfs-wb-user';
            const directories = makeOwnerDirs(tempRoot, handle);
            const owner = { handle, directories, isAdmin: true };
            await initStorage({
                mode: 'fs',
                directoriesByHandle: () => directories,
            });
            await saveSettings(owner, { main_api: 'openai', power_user: {}, oai_settings: {}, extension_settings: {} });

            const repo = createSkillRepository(directories.root);
            await repo.install({
                scope: { kind: 'workbench' },
                payload: {
                    files: [{
                        path: 'SKILL.md',
                        encoding: 'utf8',
                        content: '---\nname: luker-troubleshooting\ndescription: Initial desc\n---\nLine A\nLine B\nLine C\n',
                    }],
                },
            });

            const ledger = createTurnLedgerManager();
            ledger.beginTurn(owner, { sessionId: 's-wb', turnId: 't-wb-1', tabId: 'tab-1' });
            const vfs = createLukerVfs({ owner, sessionId: 's-wb', turnId: 't-wb-1', turnLedger: ledger });

            // /skills/system and /skills/user are physically removed
            await expect(vfs.stat('/skills/system')).rejects.toThrow(/ENOENT/);
            await expect(vfs.stat('/skills/user')).rejects.toThrow(/ENOENT/);
            const rootSkills = await vfs.readdir('/skills');
            expect(rootSkills.sort()).toEqual(['character', 'extensions', 'global', 'index.json', 'orch-preset', 'preset', 'workbench']);

            // Read & edit /skills/workbench/luker-troubleshooting/SKILL.md
            const initial = await vfs.readFile('/skills/workbench/luker-troubleshooting/SKILL.md');
            expect(initial).toContain('Line A');
            await vfs.writeFile(
                '/skills/workbench/luker-troubleshooting/SKILL.md',
                initial.replace('Line A', 'Line A (AI edited)'),
            );
            const fin = await ledger.finalizeTurn(owner, { sessionId: 's-wb', turnId: 't-wb-1' });
            expect(fin.changes).toHaveLength(1);
            expect(fin.changes[0].path).toBe('/skills/workbench/luker-troubleshooting/SKILL.md');

            // Concurrent manual edit on Line C
            const currentAfterTurn = await vfs.readFile('/skills/workbench/luker-troubleshooting/SKILL.md');
            await createLukerVfs({ owner }).writeFile(
                '/skills/workbench/luker-troubleshooting/SKILL.md',
                currentAfterTurn.replace('Line C', 'Line C (user edited)'),
            );

            // 3-way diff3 revert restores Line A while keeping Line C
            const rev = await ledger.revertTurn(owner, {
                turnId: 't-wb-1',
                readResourceState: (rec) => vfs.readResourceState(rec),
                applyResourceState: (payload) => vfs.applyResourceState(payload),
            });
            expect(rev.ok).toBe(true);
            expect(rev.conflicts).toEqual([]);
            const afterRevert = await vfs.readFile('/skills/workbench/luker-troubleshooting/SKILL.md');
            expect(afterRevert).toContain('Line A\n');
            expect(afterRevert).not.toContain('Line A (AI edited)');
            expect(afterRevert).toContain('Line C (user edited)');
        });
    });

    describe('Workbench visible skill resolution & Orchestrator RP isolation', () => {
        const mockInventory = [
            { name: 'luker-vfs-and-schemas', scope: { kind: 'workbench' }, description: 'VFS schemas' },
            { name: 'luker-ui-and-code-map', scope: { kind: 'workbench' }, description: 'UI map' },
            { name: 'shared-name', scope: { kind: 'workbench' }, description: 'Workbench version' },
            { name: 'shared-name', scope: { kind: 'global' }, description: 'Global version' },
            { name: 'director-turn-workflow-zh', scope: { kind: 'global' }, description: 'Director RP workflow' },
            { name: 'my-global-skill', scope: { kind: 'global' }, description: 'Custom global skill' },
            { name: 'card-only-skill', scope: { kind: 'character', characterFile: 'Alice.png' }, description: 'Card skill' },
        ];

        test('resolveWorkbenchVisibleSkills honors wildcard workbench-only default, explicit global opt-in, workbench collision precedence, and deny', async () => {
            const ctx = {
                skills: { list: jest.fn(async () => mockInventory) },
            };

            // Default (unset skills config -> { visible: ['*'], deny: [] }): only workbench skills, excludes global director-*
            const defaultVisible = await resolveWorkbenchVisibleSkills(ctx, {});
            expect(defaultVisible.map(s => `${s.scope.kind}:${s.name}`)).toEqual([
                'workbench:luker-ui-and-code-map',
                'workbench:luker-vfs-and-schemas',
                'workbench:shared-name',
            ]);

            // Explicit global opt-in + deny a workbench default
            const customized = await resolveWorkbenchVisibleSkills(ctx, {
                skills: {
                    visible: ['*', 'my-global-skill', 'shared-name'],
                    deny: ['luker-ui-and-code-map'],
                },
            });
            expect(customized.map(s => `${s.scope.kind}:${s.name}`)).toEqual([
                'workbench:luker-vfs-and-schemas',
                'global:my-global-skill',
                'workbench:shared-name',
            ]);

            // buildWorkbenchAvailableSkillsBlock & askSystemPrompt render VFS paths cleanly
            const block = buildWorkbenchAvailableSkillsBlock(customized);
            expect(block).toContain('<available_skills>');
            expect(block).toContain('- luker-vfs-and-schemas (/skills/workbench/luker-vfs-and-schemas/SKILL.md): VFS schemas');
            expect(block).toContain('- my-global-skill (/skills/global/my-global-skill/SKILL.md): Custom global skill');
            expect(block).not.toContain('luker-ui-and-code-map');
            expect(block).not.toContain('director-turn-workflow-zh');

            const fullPrompt = askSystemPrompt('', customized);
            expect(fullPrompt).toContain('<available_skills>');
            expect(fullPrompt).not.toContain('/skills/system/');

            // Explicit empty visible: [] yields 0 skills
            const empty = await resolveWorkbenchVisibleSkills(ctx, { skills: { visible: [], deny: [] } });
            expect(empty).toEqual([]);
        });

        test('runAsk injects dynamically resolved <available_skills> into outbound system prompt', async () => {
            const seenPrompts = [];
            const ctx = {
                getRequestHeaders: () => ({}),
                skills: { list: jest.fn(async () => mockInventory) },
                extensionSettings: {
                    workbench: {
                        skills: { visible: ['*', 'my-global-skill'], deny: ['luker-ui-and-code-map'] },
                    },
                },
            };
            const fetchFn = jest.fn(async (url, init = {}) => {
                const body = init.body ? JSON.parse(init.body) : {};
                if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
                if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
                throw new Error(`Unexpected url ${url}`);
            });

            await runAsk({
                question: 'Hello',
                context: ctx,
                fetchFn,
                request: async (messages) => {
                    seenPrompts.push(messages[0].content);
                    return { text: 'Done.', calls: [] };
                },
            });

            expect(seenPrompts).toHaveLength(1);
            expect(seenPrompts[0]).toContain('/skills/workbench/luker-vfs-and-schemas/SKILL.md');
            expect(seenPrompts[0]).toContain('/skills/global/my-global-skill/SKILL.md');
            expect(seenPrompts[0]).not.toContain('luker-ui-and-code-map');
            expect(seenPrompts[0]).not.toContain('director-turn-workflow-zh');
        });

        test('orchestrator/skill-resolution.js visible:["*"] never leaks workbench-scoped skills', async () => {
            const origLuker = globalThis.Luker;
            globalThis.Luker = {
                getContext: () => ({
                    skills: { list: jest.fn(async () => mockInventory) },
                }),
            };
            try {
                jest.resetModules();
                const { resolveAgentVisibleSkills, invalidateSkillInventory } = await import(
                    '../../public/scripts/extensions/orchestrator/skill-resolution.js'
                );
                invalidateSkillInventory();
                const directorVisible = await resolveAgentVisibleSkills({
                    modeProfile: { mode: 'director', skills: { visible: ['*'], deny: [] } },
                    agentConfig: null,
                    runtimeContext: {},
                });
                expect(directorVisible.some(s => s.scope?.kind === 'workbench')).toBe(false);
                expect(directorVisible.map(s => s.name)).toContain('director-turn-workflow-zh');
            } finally {
                if (origLuker === undefined) delete globalThis.Luker;
                else globalThis.Luker = origLuker;
            }
        });
    });

    describe('Core Skills UI & Workbench Settings integration', () => {
        test('skill-manager-panel, scope-picker, embed-import-dialog, api-client, and bundled-browser support workbench scope', async () => {
            expect(skillManagerPanel.formatScopeLabel({ kind: 'workbench' })).toBe('workbench');
            expect(skillManagerPanel.scopeKey({ kind: 'workbench' })).toBe('workbench');
            expect(skillManagerPanel.scopesEqual({ kind: 'workbench' }, { kind: 'workbench' })).toBe(true);
            expect(embedImportDialog.formatScopeLabel({ kind: 'workbench' })).toBe('workbench');

            const pickerHtml = scopePicker.buildScopePickerHtml({
                title: 'Pick',
                t: s => s,
                suggestKind: 'workbench',
                suggestPreset: '',
                suggestChar: '',
                presets: [],
                characters: [],
            });
            expect(pickerHtml).toMatch(/value="workbench"\s+checked/);

            // bundled-browser matches by (scope.kind, name) and shows Scope column
            const states = bundledBrowser.computeInstallStates(
                [
                    { name: 'same-skill', scope: { kind: 'global' }, installedHash: 'h1', fileCount: 1, totalBytes: 10, description: 'g' },
                    { name: 'same-skill', scope: { kind: 'workbench' }, installedHash: 'h2', fileCount: 1, totalBytes: 10, description: 'w' },
                ],
                [
                    { name: 'same-skill', scope: { kind: 'workbench' }, installedHash: 'h2' },
                ],
            );
            expect(states.find(r => r.scope.kind === 'global').state).toBe('not_installed');
            expect(states.find(r => r.scope.kind === 'workbench').state).toBe('installed_match');

            const tableHtml = bundledBrowser.buildBundledTableHtml(states, s => s, s => String(s));
            expect(tableHtml).toContain('Workbench');
            expect(tableHtml).toContain('data-bundled-scope="global"');

            // api-client forwards { scope, name } to POST /api/skills/import-bundled
            const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({ installed: 1, replaced: 0, alreadyInstalled: 0 }),
            });
            const api = createSkillsApi({ getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok' }) });
            await api.importBundled({ scope: { kind: 'workbench' }, name: 'luker-troubleshooting' });
            expect(fetchSpy).toHaveBeenCalledWith(
                '/api/skills/import-bundled',
                expect.objectContaining({
                    method: 'POST',
                    body: JSON.stringify({ scope: { kind: 'workbench' }, name: 'luker-troubleshooting' }),
                }),
            );
        });
    });
});
