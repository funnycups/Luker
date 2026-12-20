import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

import { testWithResources } from '../harness/jest.js';
import { makeEndpointHarness } from '../storage/harness/endpoint-harness.js';
import { setSkillMemoryIndexInvalidator } from '../../src/skills/index-invalidation.js';
import { getPresetRepo, getSettingsRepo, getStorageEngine, setReadOnly } from '../../src/storage/index.js';
import { isCompositeWorldMutationActive, withCompositeWorldMutation } from '../../src/storage/world-reference-coordination.js';
import { acquireWriter, getGateState, setDirtyListener } from '../../src/sync/in-progress-gate.js';
import { router as presetsRouter } from '../../src/endpoints/presets.js';
import {
    PresetConflictError,
    PresetDomainError,
    PresetNotFoundError,
    PresetValidationError,
} from '../../src/presets/errors.js';
import {
    deleteAllPresetStates,
    deletePreset,
    deletePresetState,
    deletePresetsBatch,
    getDefaultPreset,
    getPreset,
    getPresetEnvelope,
    getPresetExtension,
    getPresetState,
    listPresetStateNamespaces,
    listPresets,
    patchPreset,
    patchPresetState,
    renamePreset,
    renamePresetStates,
    restoreDefaultPreset,
    savePreset,
    setPresetState,
} from '../../src/presets/service.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function until(predicate) {
    while (!predicate()) {
        await tick();
    }
}

function ownerOf(harness) {
    return {
        handle: harness.handle,
        directories: harness.dirs,
    };
}

function seedPresetSkill(userRoot, presetName, skillName = 'helper-skill') {
    const skillDir = path.join(userRoot, 'skills', 'preset', presetName, skillName);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        `---\nname: ${skillName}\ndescription: "Skill for ${presetName}"\n---\n\nBody\n`,
        'utf8',
    );
    return path.join(userRoot, 'skills', 'preset', presetName);
}

describe('presets domain service', () => {
    let previousInvalidator;
    let invalidatedHandles;

    afterEach(() => {
        setReadOnly(false);
        setDirtyListener(null);
        if (previousInvalidator !== undefined) {
            setSkillMemoryIndexInvalidator(previousInvalidator);
            previousInvalidator = undefined;
        }
        jest.restoreAllMocks();
    });

    function captureSkillInvalidations() {
        invalidatedHandles = [];
        previousInvalidator = setSkillMemoryIndexInvalidator((handle) => {
            invalidatedHandles.push(handle);
        });
    }

    test('exports typed error hierarchy', () => {
        expect(new PresetValidationError('bad')).toBeInstanceOf(PresetDomainError);
        expect(new PresetNotFoundError('missing')).toBeInstanceOf(PresetDomainError);
        expect(new PresetConflictError('conflict')).toBeInstanceOf(PresetDomainError);
    });

    testWithResources('deletePreset cascades preset skill-scope deletion and invalidates skill index', async (scope) => {
        captureSkillInvalidations();
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);

        await savePreset(owner, 'openai', 'CascadePreset', { temperature: 0.7 });
        const skillDir = seedPresetSkill(h.dirs.root, 'CascadePreset');
        expect(fs.existsSync(skillDir)).toBe(true);

        await deletePreset(owner, 'openai', 'CascadePreset');
        expect(await getPresetRepo().exists(h.handle, 'openai', 'CascadePreset')).toBe(false);
        expect(fs.existsSync(skillDir)).toBe(false);
        expect(invalidatedHandles).toEqual([h.handle]);
    });

    testWithResources('deletePreset keeps preset skill scope when another preset category shares the name', async (scope) => {
        captureSkillInvalidations();
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);

        await savePreset(owner, 'openai', 'SharedName', { temperature: 0.7 });
        await savePreset(owner, 'novel', 'SharedName', { temperature: 1.0 });
        const skillDir = seedPresetSkill(h.dirs.root, 'SharedName');

        await deletePreset(owner, 'openai', 'SharedName');
        expect(await getPresetRepo().exists(h.handle, 'openai', 'SharedName')).toBe(false);
        expect(await getPresetRepo().exists(h.handle, 'novel', 'SharedName')).toBe(true);
        expect(fs.existsSync(skillDir)).toBe(true);
        expect(invalidatedHandles).toEqual([]);
    });

    testWithResources('PresetRepo.patchState and patchPresetState execute atomically inside one transaction', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);
        const engine = getStorageEngine();
        const repo = getPresetRepo();

        await savePreset(owner, 'openai', 'StatePreset', { temperature: 0.5 });

        const txSpy = jest.spyOn(engine, 'withTransaction');
        const repoResult = await repo.patchState(h.handle, 'openai', 'StatePreset', 'ns_one', [
            { op: 'add', path: '/alpha', value: 1 },
        ]);
        expect(txSpy).toHaveBeenCalledTimes(1);
        expect(repoResult).toEqual({
            state: { alpha: 1 },
            created: true,
            applied: 1,
        });

        txSpy.mockClear();
        const serviceResult = await patchPresetState(owner, 'openai', 'StatePreset', 'ns_one', [
            { op: 'add', path: '/beta', value: 2 },
        ]);
        expect(txSpy).toHaveBeenCalledTimes(1);
        expect(serviceResult).toEqual({ ok: true, applied: 1, created: false });

        // Concurrent patches serialize through the single-transaction repo method without lost updates.
        const [p1, p2] = await Promise.all([
            patchPresetState(owner, 'openai', 'StatePreset', 'ns_one', [{ op: 'add', path: '/c1', value: 'x' }]),
            patchPresetState(owner, 'openai', 'StatePreset', 'ns_one', [{ op: 'add', path: '/c2', value: 'y' }]),
        ]);
        expect(p1.ok).toBe(true);
        expect(p2.ok).toBe(true);
        expect(await getPresetState(owner, 'openai', 'StatePreset', 'ns_one')).toEqual({
            alpha: 1,
            beta: 2,
            c1: 'x',
            c2: 'y',
        });

        expect(await listPresetStateNamespaces(owner, 'openai', 'StatePreset')).toEqual(['ns_one']);
        await setPresetState(owner, 'openai', 'StatePreset', 'ns_two', { ready: true });
        await renamePresetStates(owner, 'openai', 'StatePreset', 'StatePresetRenamed');
        expect(await getPresetState(owner, 'openai', 'StatePresetRenamed', 'ns_two')).toEqual({ ready: true });
        expect((await deletePresetState(owner, 'openai', 'StatePresetRenamed', 'ns_two')).deleted).toBe(true);
        expect((await deleteAllPresetStates(owner, 'openai', 'StatePresetRenamed')).deleted).toBe(1);
    });

    testWithResources('restoreDefaultPreset overwrites preset doc in-place preserving states, skills, and preset groups', async (scope) => {
        captureSkillInvalidations();
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);
        const repo = getPresetRepo();
        const settingsRepo = getSettingsRepo();

        const defaultInfo = await getDefaultPreset(owner, 'openai', 'Default');
        expect(defaultInfo.isDefault).toBe(true);
        expect(Object.keys(defaultInfo.preset).length).toBeGreaterThan(0);

        await savePreset(owner, 'openai', 'Default', { temperature: 1.99, custom_override: true });
        await setPresetState(owner, 'openai', 'Default', 'assistant_notes', { keep: 'me' });
        const skillDir = seedPresetSkill(h.dirs.root, 'Default');
        await settingsRepo.save(h.handle, {
            oai_settings: { preset_settings_openai: 'Default' },
            power_user: {
                preset_groups: {
                    openai: [{ id: 'grp-1', name: 'Favorites', presets: ['Default'] }],
                },
            },
        });

        const deleteSpy = jest.spyOn(repo, 'delete');
        const restored = await restoreDefaultPreset(owner, { apiId: 'openai', name: 'Default' });

        expect(restored.ok).toBe(true);
        expect(restored.apiId).toBe('openai');
        expect(restored.name).toBe('Default');
        expect(restored.preset).toEqual(defaultInfo.preset);
        expect(deleteSpy).not.toHaveBeenCalled();

        // Preset document was reset to the default template.
        expect(await getPreset(owner, 'openai', 'Default')).toEqual(defaultInfo.preset);
        // Sidecars, skill scopes, and group membership are preserved intact.
        expect(await getPresetState(owner, 'openai', 'Default', 'assistant_notes')).toEqual({ keep: 'me' });
        expect(fs.existsSync(skillDir)).toBe(true);
        expect(invalidatedHandles).toEqual([]);
        const settingsAfter = await settingsRepo.get(h.handle);
        expect(settingsAfter.power_user.preset_groups.openai[0].presets).toEqual(['Default']);
    });

    testWithResources('POST /api/presets/restore stays read-only while POST /api/presets/restore-default mutates atomically', async (scope) => {
        captureSkillInvalidations();
        const h = await makeEndpointHarness({
            scope,
            mode: 'sqlite',
            mount: (app) => { app.use('/api/presets', presetsRouter); },
        });
        const owner = ownerOf(h);
        const settingsRepo = getSettingsRepo();

        await savePreset(owner, 'openai', 'Default', { temperature: 1.75, edited: true });
        await setPresetState(owner, 'openai', 'Default', 'notes', { tag: 'preserved' });
        const skillDir = seedPresetSkill(h.dirs.root, 'Default');
        await settingsRepo.save(h.handle, {
            power_user: {
                preset_groups: {
                    openai: [{ id: 'grp-1', name: 'Pinned', presets: ['Default'] }],
                },
            },
        });

        // Read-only lookup must NOT modify the stored preset doc.
        const readRes = await request(h.server)
            .post('/api/presets/restore')
            .send({ apiId: 'openai', name: 'Default' })
            .expect(200);
        expect(readRes.body.isDefault).toBe(true);
        expect(Object.keys(readRes.body.preset).length).toBeGreaterThan(0);
        expect(await getPreset(owner, 'openai', 'Default')).toEqual({ temperature: 1.75, edited: true });

        // Atomic restore-default overwrites doc while preserving sidecars, skills, and group membership.
        const writeRes = await request(h.server)
            .post('/api/presets/restore-default')
            .send({ apiId: 'openai', name: 'Default' })
            .expect(200);
        expect(writeRes.body).toEqual({
            ok: true,
            apiId: 'openai',
            name: 'Default',
            preset: readRes.body.preset,
        });
        expect(await getPreset(owner, 'openai', 'Default')).toEqual(readRes.body.preset);
        expect(await getPresetState(owner, 'openai', 'Default', 'notes')).toEqual({ tag: 'preserved' });
        expect(fs.existsSync(skillDir)).toBe(true);
        expect(invalidatedHandles).toEqual([]);
        expect((await settingsRepo.get(h.handle)).power_user.preset_groups.openai[0].presets).toEqual(['Default']);

        // Non-default preset returns 404.
        await request(h.server)
            .post('/api/presets/restore-default')
            .send({ apiId: 'openai', name: 'NotADefaultPreset' })
            .expect(404);

        // Read-only storage returns 503.
        setReadOnly(true);
        const roRes = await request(h.server)
            .post('/api/presets/restore-default')
            .send({ apiId: 'openai', name: 'Default' })
            .expect(503);
        expect(roRes.body.error).toBe('storage_read_only');
    });

    testWithResources('service read, patch, rename, batch delete, and sync write gate work consistently', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);
        const dirty = [];
        setDirtyListener((info) => dirty.push(info));

        await savePreset(owner, 'openai', 'Alpha', {
            temperature: 0.4,
            extensions: { extA: { enabled: true } },
        });
        expect((await listPresets(owner, 'openai')).names).toEqual(['Alpha']);
        expect(await getPresetEnvelope(owner, 'openai', 'Alpha')).toMatchObject({
            hasExtensions: true,
            core: { temperature: 0.4 },
            extensionKeys: [expect.objectContaining({ key: 'extA' })],
        });
        expect(await getPresetExtension(owner, 'openai', 'Alpha', 'extA')).toEqual({ enabled: true });
        await expect(getPresetExtension(owner, 'openai', 'Alpha', 'missing')).rejects.toBeInstanceOf(PresetNotFoundError);

        await patchPreset(owner, 'openai', 'Alpha', [{ op: 'replace', path: '/temperature', value: 0.9 }]);
        expect((await getPreset(owner, 'openai', 'Alpha')).temperature).toBe(0.9);

        // Write waits for held writer lock when syncGate is enabled.
        const release = await acquireWriter(h.dirs.root);
        let completed = false;
        const pendingRename = renamePreset(owner, {
            apiId: 'openai',
            oldName: 'Alpha',
            newName: 'Beta',
        }).then((res) => {
            completed = true;
            return res;
        });
        await until(() => getGateState(h.dirs.root).waitingReaders === 1);
        expect(completed).toBe(false);
        release();
        const renameRes = await pendingRename;
        expect(renameRes.newName).toBe('Beta');

        const batchRes = await deletePresetsBatch(owner, { apiId: 'openai', names: ['Beta'], undoable: false });
        expect(batchRes.deleted).toEqual(['Beta']);
        expect((await listPresets(owner, 'openai')).names).toEqual([]);
        expect(dirty.length).toBeGreaterThanOrEqual(4);
    });

    testWithResources('rejects preset state namespaces exceeding 96 characters instead of silently truncating and serializes renamePreset and deletePresetsBatch in withCompositeWorldMutation', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);
        const engine = getStorageEngine();
        const settingsRepo = getSettingsRepo();

        await savePreset(owner, 'openai', 'NsPreset', { temperature: 0.7 });
        const valid96 = 'a'.repeat(96);
        const over96A = `${'a'.repeat(96)}_suffix_one`;
        const over96B = `${'a'.repeat(96)}_suffix_two`;

        await setPresetState(owner, 'openai', 'NsPreset', valid96, { exact: 96 });
        expect(await getPresetState(owner, 'openai', 'NsPreset', valid96)).toEqual({ exact: 96 });

        await expect(setPresetState(owner, 'openai', 'NsPreset', over96A, { bad: 1 }))
            .rejects.toBeInstanceOf(PresetValidationError);
        await expect(getPresetState(owner, 'openai', 'NsPreset', over96B))
            .rejects.toBeInstanceOf(PresetValidationError);
        await expect(patchPresetState(owner, 'openai', 'NsPreset', over96A, [{ op: 'add', path: '/x', value: 1 }]))
            .rejects.toBeInstanceOf(PresetValidationError);
        await expect(deletePresetState(owner, 'openai', 'NsPreset', over96A))
            .rejects.toBeInstanceOf(PresetValidationError);

        // Verify renamePreset and deletePresetsBatch run inside withCompositeWorldMutation
        await savePreset(owner, 'openai', 'LockA', { temperature: 0.5 });
        await savePreset(owner, 'openai', 'LockB', { temperature: 0.6 });
        await settingsRepo.save(h.handle, {
            oai_settings: { preset_settings_openai: 'LockA' },
            power_user: {
                preset_groups: {
                    openai: [{ id: 'g1', name: 'Main', presets: ['LockA', 'LockB'] }],
                },
            },
        });

        let releaseHold;
        const holdEntered = new Promise((resolve) => { releaseHold = resolve; });
        let finishHold;
        const holdGate = new Promise((resolve) => { finishHold = resolve; });

        const holdPromise = withCompositeWorldMutation(engine, h.handle, [], async () => {
            releaseHold();
            await holdGate;
        });
        await holdEntered;

        let renameSettled = false;
        let renameObservedComposite = false;
        const origSettingsGet = settingsRepo.get.bind(settingsRepo);
        const getSpy = jest.spyOn(settingsRepo, 'get').mockImplementation(async (...args) => {
            renameObservedComposite = isCompositeWorldMutationActive(engine, h.handle);
            return origSettingsGet(...args);
        });

        const pendingRename = renamePreset(owner, {
            apiId: 'openai',
            oldName: 'LockA',
            newName: 'LockARenamed',
        }).then((res) => {
            renameSettled = true;
            return res;
        });

        await tick();
        await tick();
        expect(renameSettled).toBe(false);
        finishHold();
        await holdPromise;
        await pendingRename;
        expect(renameObservedComposite).toBe(true);

        renameObservedComposite = false;
        await deletePresetsBatch(owner, { apiId: 'openai', names: ['LockB'], undoable: false });
        expect(renameObservedComposite).toBe(true);
        getSpy.mockRestore();

        const finalSettings = await settingsRepo.get(h.handle);
        expect(finalSettings.oai_settings.preset_settings_openai).toBe('LockARenamed');
        expect(finalSettings.power_user.preset_groups.openai[0].presets).toEqual(['LockARenamed']);
    });
});
