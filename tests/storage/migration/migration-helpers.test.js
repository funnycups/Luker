import {
    CrossModeScratchCredsRequiredError,
    CrossModeScratchConnectionError,
    CrossModeConversionFailedError,
} from '../../../src/storage/migration/cross-mode-errors.js';
import { stripChatEngineMeta, recordsEqual } from '../../../src/storage/migration/equality.js';
import {
    FS_TREE_CATEGORIES,
    classifyBackupDirEntry,
    classifySkillDirEntry,
    selectionToRunnerCategories,
} from '../../../src/storage/migration/selection-mapping.js';
import {
    computeFingerprint, createState, shouldResume,
    pendingHandles, markStart, markStage, markDone, markFailed,
    isAllDone, serializeStatus,
} from '../../../src/storage/migration/state.js';

describe('cross-mode error classes', () => {
    test('CrossModeScratchCredsRequiredError sets kind, requiredCreds, and message', () => {
        const mysqlErr = new CrossModeScratchCredsRequiredError('mysql');
        expect(mysqlErr).toBeInstanceOf(Error);
        expect(mysqlErr.name).toBe('CrossModeScratchCredsRequiredError');
        expect(mysqlErr.kind).toBe('mysql');
        expect(mysqlErr.requiredCreds).toBe('mysql');
        expect(mysqlErr.message).toMatch(/mysql engine/);
        expect(mysqlErr.message).toMatch(/scratch mysql connection/);

        const pgErr = new CrossModeScratchCredsRequiredError('postgres');
        expect(pgErr.kind).toBe('postgres');
        expect(pgErr.requiredCreds).toBe('postgres');
        expect(pgErr.message).toMatch(/postgres engine/);
    });

    test('CrossModeScratchConnectionError preserves Error and non-Error causes', () => {
        const cause = new Error('ECONNREFUSED 127.0.0.1:3306');
        const err = new CrossModeScratchConnectionError('mysql', cause);
        expect(err.name).toBe('CrossModeScratchConnectionError');
        expect(err.kind).toBe('mysql');
        expect(err.cause).toBe(cause);
        expect(err.message).toMatch(/Cannot connect to scratch mysql DB.*ECONNREFUSED/);

        const strErr = new CrossModeScratchConnectionError('postgres', 'plain string failure');
        expect(strErr.cause).toBe('plain string failure');
        expect(strErr.message).toMatch(/plain string failure/);
    });

    test('CrossModeConversionFailedError formats ok, partial, and merge-no-snapshot rollback states', () => {
        const cause = new Error('chat verify mismatch for A::c1');
        const okErr = new CrossModeConversionFailedError(cause, { rollback: 'ok', snapshotPath: '/tmp/snap-1' });
        expect(okErr.name).toBe('CrossModeConversionFailedError');
        expect(okErr.cause).toBe(cause);
        expect(okErr.rollback).toBe('ok');
        expect(okErr.rollbackError).toBeNull();
        expect(okErr.snapshotPath).toBe('/tmp/snap-1');
        expect(okErr.message).toMatch(/chat verify mismatch/);
        expect(okErr.message).toMatch(/Live data restored from snapshot/);

        const rbErr = new Error('rmSync EACCES');
        const partialErr = new CrossModeConversionFailedError(new Error('original'), {
            rollback: 'partial', rollbackError: rbErr, snapshotPath: '/tmp/snap-2',
        });
        expect(partialErr.rollback).toBe('partial');
        expect(partialErr.rollbackError).toBe(rbErr);
        expect(partialErr.message).toMatch(/PARTIAL ROLLBACK.*\/tmp\/snap-2.*rmSync EACCES/);

        const unknownSnapErr = new CrossModeConversionFailedError(new Error('x'), {
            rollback: 'partial', rollbackError: new Error('y'),
        });
        expect(unknownSnapErr.message).toMatch(/snapshot path unknown/);

        const mergeErr = new CrossModeConversionFailedError(new Error('mid-extract io error'), {
            rollback: 'merge-no-snapshot',
        });
        expect(mergeErr.rollback).toBe('merge-no-snapshot');
        expect(mergeErr.snapshotPath).toBeNull();
        expect(mergeErr.message).toMatch(/Merge mode took no snapshot.*partial state/);
    });
});

describe('stripChatEngineMeta & recordsEqual', () => {
    test('stripChatEngineMeta strips engine metadata while keeping user payload', () => {
        expect(stripChatEngineMeta(null)).toBeNull();
        expect(stripChatEngineMeta(undefined)).toBeUndefined();

        const rec = {
            integrity: 'abc',
            updatedAt: 1234,
            createdAt: 99,
            key: { kind: 'chat', handle: 'u', name: 'c1' },
            header: { user_name: 'U', chat_metadata: { integrity: 'rot', foo: 'bar', variables: { v: 1 } } },
            body: [{ mes: 'hi' }],
        };
        const stripped = stripChatEngineMeta(rec);
        expect(stripped).not.toHaveProperty('integrity');
        expect(stripped).not.toHaveProperty('updatedAt');
        expect(stripped).not.toHaveProperty('createdAt');
        expect(stripped).not.toHaveProperty('key');
        expect(stripped.header).toEqual({ user_name: 'U', chat_metadata: { foo: 'bar', variables: { v: 1 } } });
        expect(stripped.body).toEqual([{ mes: 'hi' }]);

        expect(stripChatEngineMeta({ body: [{ mes: 'hi' }] })).toEqual({ header: {}, body: [{ mes: 'hi' }] });
        expect(stripChatEngineMeta({ header: { user_name: 'U' }, body: [] }))
            .toEqual({ header: { user_name: 'U' }, body: [] });
    });

    test('recordsEqual applies tolerant comparison to chats and strict deep-equal to other kinds', () => {
        const chatA = {
            integrity: 'rot-a', updatedAt: 1,
            header: { user_name: 'U', chat_metadata: { integrity: 'rot-a', x: 1 } },
            body: [{ mes: 'hi' }],
        };
        const chatB = {
            integrity: 'rot-b', updatedAt: 999,
            header: { user_name: 'U', chat_metadata: { integrity: 'rot-b', x: 1 } },
            body: [{ mes: 'hi' }],
        };
        expect(recordsEqual('chat', chatA, chatB)).toBe(true);
        expect(recordsEqual('chat', { header: {}, body: [{ mes: 'hi' }] }, { header: {}, body: [{ mes: 'bye' }] })).toBe(false);
        expect(recordsEqual('chat', { header: { user_name: 'U' }, body: [] }, { header: { user_name: 'V' }, body: [] })).toBe(false);

        expect(recordsEqual('settings', { x: 1 }, { x: 1 })).toBe(true);
        expect(recordsEqual('settings', { x: 1 }, { x: 2 })).toBe(false);
        expect(recordsEqual('settings', { x: 1, updatedAt: 100 }, { x: 1, updatedAt: 200 })).toBe(false);
        expect(recordsEqual('preset', { temp: 0.7 }, { temp: 0.7 })).toBe(true);
        expect(recordsEqual('preset', { temp: 0.7 }, { temp: 0.8 })).toBe(false);

        expect(recordsEqual('settings', null, null)).toBe(true);
        expect(recordsEqual('chat', null, null)).toBe(true);
        expect(recordsEqual('settings', null, { x: 1 })).toBe(false);
        expect(recordsEqual('chat', null, { header: {}, body: [] })).toBe(false);
    });
});

describe('selection-mapping helpers', () => {
    test('classifySkillDirEntry and classifyBackupDirEntry route entries to the right categories', () => {
        expect(classifySkillDirEntry('character/Alice.png/my-skill/SKILL.md')).toBe('characters');
        expect(classifySkillDirEntry('preset/Default/my-skill/SKILL.md')).toBe('presets');
        expect(classifySkillDirEntry('orch-preset/spec/Flow/my-skill/SKILL.md')).toBe('presets');
        expect(classifySkillDirEntry('global/my-skill/SKILL.md')).toBe('settings');
        expect(classifySkillDirEntry('custom/other.md')).toBe('settings');

        expect(classifyBackupDirEntry('chat_alice_20260101-120000.jsonl')).toBe('chats');
        expect(classifyBackupDirEntry('chat______a1b2c3d4_20260101-120000.jsonl')).toBe('chats');
        expect(classifyBackupDirEntry('secrets_migration_1700000000000.json')).toBe('secrets');
        expect(classifyBackupDirEntry('settings_default-user_20260101-120000.json')).toBe('settings');
        expect(classifyBackupDirEntry('_sysprompt/default.json')).toBe('settings');
        expect(classifyBackupDirEntry('nested/chat_alice_20260101-120000.jsonl')).toBe('settings');
    });

    test('FS_TREE_CATEGORIES is frozen with the 6 pure fs-tree categories', () => {
        expect([...FS_TREE_CATEGORIES]).toEqual([
            'secrets', 'characters', 'assets', 'extensions', 'globalExtensions', 'vectors',
        ]);
        expect(() => { FS_TREE_CATEGORIES.push('x'); }).toThrow();
    });

    test('selectionToRunnerCategories maps UI selections accurately', () => {
        const allFalse = {
            settings: false, presets: false, namedDocs: false,
            worlds: false, chats: false, groups: false, stats: false,
        };
        expect(selectionToRunnerCategories(null)).toEqual(allFalse);
        expect(selectionToRunnerCategories(undefined)).toEqual(allFalse);
        expect(selectionToRunnerCategories({})).toEqual(allFalse);
        expect(selectionToRunnerCategories({
            secrets: true, characters: true, assets: true, extensions: true, globalExtensions: true, vectors: true,
        })).toEqual(allFalse);

        expect(selectionToRunnerCategories({
            settings: true, secrets: true, characters: true, chats: true,
            lorebooks: true, presets: true, assets: true, extensions: true,
            globalExtensions: true, vectors: true,
        })).toEqual({
            settings: true, presets: true, namedDocs: true,
            worlds: true, chats: true, groups: true, stats: true,
        });

        expect(selectionToRunnerCategories({ chats: true })).toEqual({
            ...allFalse, chats: true, groups: true, stats: true,
        });
        expect(selectionToRunnerCategories({ presets: true })).toEqual({
            ...allFalse, presets: true, namedDocs: true,
        });
        expect(selectionToRunnerCategories({ lorebooks: true })).toEqual({
            ...allFalse, worlds: true,
        });
    });
});

describe('migration state machine', () => {
    test('computeFingerprint hashes targetMode and connection URL deterministically', () => {
        const pg1 = computeFingerprint({ targetMode: 'postgres', postgresConfig: { url: 'postgresql://u:p@h/d' } });
        const pg1Copy = computeFingerprint({ targetMode: 'postgres', postgresConfig: { url: 'postgresql://u:p@h/d' } });
        const pg2 = computeFingerprint({ targetMode: 'postgres', postgresConfig: { url: 'postgresql://u:p@h2/d' } });
        const mysql = computeFingerprint({ targetMode: 'mysql', mysqlConfig: { url: 'mysql://u:p@h/d' } });
        expect(pg1).toBe(pg1Copy);
        expect(pg1).toMatch(/^[a-f0-9]{64}$/);
        expect(pg1).not.toBe(pg2);
        expect(pg1).not.toBe(mysql);
        expect(computeFingerprint({ targetMode: 'fs' })).toBe(computeFingerprint({ targetMode: 'fs' }));
    });

    test('shouldResume, pendingHandles, isAllDone, serializeStatus, and progress transitions', () => {
        expect(shouldResume(null, 'fp1').kind).toBe('fresh');
        expect(serializeStatus(null, '2026-06-19T00:00:00.000Z')).toBeNull();

        const state = createState({
            targetMode: 'postgres', fingerprint: 'fp1', handles: ['a', 'b', 'c'], now: '2026-06-19T00:00:00.000Z',
        });
        expect(shouldResume(state, 'fp1').kind).toBe('resume');
        expect(shouldResume(state, 'fp2').kind).toBe('conflict');
        expect(pendingHandles(state)).toEqual(['a', 'b', 'c']);
        expect(isAllDone(state)).toBe(false);

        const view = serializeStatus(state, '2026-06-19T00:05:00.000Z');
        expect(view.targetMode).toBe('postgres');
        expect(view.staleSeconds).toBe(300);
        expect(view.perUser.a).toEqual({ status: 'pending' });

        markStart(state, 'a', '2026-06-19T00:00:01.000Z');
        expect(state.perUser.a.status).toBe('in_flight');
        expect(state.perUser.a.startedAt).toBe('2026-06-19T00:00:01.000Z');
        expect(state.lastProgressAt).toBe('2026-06-19T00:00:01.000Z');

        markStage(state, 'a', { stage: 'chats-copied', counts: { chats: 12 } }, '2026-06-19T00:00:05.000Z');
        expect(state.perUser.a.stage).toBe('chats-copied');
        expect(state.perUser.a.counts.chats).toBe(12);
        expect(state.lastProgressAt).toBe('2026-06-19T00:00:05.000Z');

        markDone(state, 'a', '2026-06-19T00:00:10.000Z', { chats: 100 });
        markStage(state, 'a', { stage: 'verifying', counts: { chats: 50 } }, '2026-06-19T00:00:11.000Z');
        expect(state.perUser.a.status).toBe('done');
        expect(state.perUser.a.counts.chats).toBe(100);

        markStart(state, 'b', '2026-06-19T00:00:12.000Z');
        markStage(state, 'b', { stage: 'chats-copied', counts: { chats: 7 } }, '2026-06-19T00:00:13.000Z');
        markFailed(state, 'b', 'boom', '2026-06-19T00:00:14.000Z');
        expect(state.perUser.b).toMatchObject({ status: 'failed', error: 'boom', stage: 'chats-copied', counts: { chats: 7 } });
        expect(pendingHandles(state)).toEqual(['b', 'c']);
        expect(isAllDone(state)).toBe(false);

        markDone(state, 'b', '2026-06-19T00:00:15.000Z');
        markDone(state, 'c', '2026-06-19T00:00:16.000Z');
        expect(isAllDone(state)).toBe(true);
    });
});
