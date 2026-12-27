import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import git from 'isomorphic-git';

import {
    runSyncCycle,
    readUndoPoint,
    MAIN_REF,
    PENDING_REF,
    SEED_THEIRS_REF,
    BACKUP_TAG_PREFIX,
} from '../../../src/sync/pipeline/cycle.js';
import { readReconcileJournal, writeReconcileJournal } from '../../../src/sync/pipeline/reconcile-journal.js';
import { blobOidOf, readBlobBytes, readCommitFiles, writeTreeFromFiles } from '../../../src/sync/pipeline/git-tree.js';
import { atomicFs } from '../../../src/sync/pipeline/atomic-fs.js';
import { hasObjectLocally } from '../../../src/sync/objects.js';
import { ensureShadowRepo, snapshotLiveToShadow } from '../../../src/sync/shadow.js';
import { readSnapshotCategories } from '../../../src/sync/pipeline/snapshot-categories.js';
import { CONFLICTS_PATH, readEntries } from '../../../src/sync/pipeline/conflict-records.js';
import { localConflictSidesPath } from '../../../src/sync/pipeline/local-conflict-sides.js';
import { createConflictPolicy } from '../../../src/sync/pipeline/conflict-policy.js';
import { mergeCommitTrees, writeMergeCommit, SYNC_AUTHOR } from '../../../src/sync/pipeline/merge.js';
import { BACKEND_ID, makeDevice, makeRemote, readAllReachable, remoteHead, resolveRefOrNull } from '../_lib/devices.js';

/**
 * Read every object reachable from every ref of the repository.
 *
 * @returns {Promise<string[]>} the refs walked, sorted
 */
async function readEveryRef(gitdir) {
    const refs = (await git.listRefs({ fs: atomicFs, gitdir, filepath: 'refs' })).map(name => `refs/${name}`).sort();
    for (const ref of refs) {
        await readAllReachable(gitdir, await git.resolveRef({ fs: atomicFs, gitdir, ref }));
    }
    return refs;
}

async function presentIn(gitdir, oids) {
    const present = [];
    for (const oid of oids) {
        if (await hasObjectLocally({ dir: gitdir, gitdir, oid })) present.push(oid);
    }
    return present;
}

async function fileText(gitdir, commitOid, relPath) {
    const file = (await readCommitFiles({ gitdir, commitOid })).get(relPath);
    return file ? (await readBlobBytes({ gitdir, oid: file.oid })).toString('utf8') : null;
}

const chatText = mes => `${JSON.stringify({ user_name: 'U', character_name: 'Seraphina', chat_metadata: {} })}\n${JSON.stringify({ name: 'Seraphina', is_user: false, mes })}\n`;

describe('sync cycle recovers from interrupted on-disk and transport states', () => {
    let remote;
    const devices = [];
    const device = () => {
        const d = makeDevice({ remoteDir: remote.remoteDir });
        devices.push(d);
        return d;
    };

    beforeEach(async () => {
        remote = await makeRemote();
    });
    afterEach(() => {
        for (const d of devices.splice(0)) d.cleanup();
        remote.cleanup();
    });

    test('an interrupted snapshot staged in workdir and index before commit leaves the repo intact and the next cycle publishes', async () => {
        const A = device();
        A.write('characters/a.png', 'A');
        await runSyncCycle(A.ctx);
        const before = await resolveRefOrNull(A.shadow.gitDir, MAIN_REF);
        A.write('characters/b.png', 'B');

        // Simulate a crash after staging into shadow workdir + index, before git.commit updates MAIN_REF.
        fs.mkdirSync(path.join(A.shadow.workdir, 'characters'), { recursive: true });
        fs.writeFileSync(path.join(A.shadow.workdir, 'characters', 'b.png'), 'B');
        await git.add({ fs: atomicFs, dir: A.shadow.workdir, gitdir: A.shadow.gitDir, filepath: 'characters/b.png' });
        expect(await resolveRefOrNull(A.shadow.gitDir, MAIN_REF)).toBe(before);
        expect(await readEveryRef(A.shadow.gitDir)).toContain(MAIN_REF);

        const outcome = await runSyncCycle(A.ctx);
        expect(outcome).toMatchObject({ status: 'synced', mergeCase: 'ahead', pushed: true });
        expect(await remoteHead(remote.remoteDir)).toBe(outcome.localHead);
        expect([...(await readCommitFiles({ gitdir: A.shadow.gitDir, commitOid: outcome.localHead })).keys()].sort()).toEqual(['characters/a.png', 'characters/b.png']);
        expect(await fileText(A.shadow.gitDir, outcome.localHead, 'characters/a.png')).toBe('A');
        expect(await fileText(A.shadow.gitDir, outcome.localHead, 'characters/b.png')).toBe('B');
        expect(await readEveryRef(A.shadow.gitDir)).toContain(MAIN_REF);
        expect(await readEveryRef(remote.remoteDir)).toEqual([MAIN_REF]);
    });

    test('an interrupted reconcile after the first live write is finished by recovery on the next cycle', async () => {
        const A = device();
        A.write('characters/a.png', 'A');
        A.write('characters/b.png', 'B');
        A.write('characters/c.png', 'C');
        await runSyncCycle(A.ctx);
        const B = device();

        const target = await remoteHead(remote.remoteDir);
        await ensureShadowRepo({ userRoot: B.userRoot, peerId: BACKEND_ID });
        await B.backend.fetchInto([target], []);
        await git.writeRef({ fs: atomicFs, gitdir: B.shadow.gitDir, ref: PENDING_REF, value: target, force: true });
        await writeReconcileJournal({
            userRoot: B.userRoot,
            backendId: BACKEND_ID,
            base: null,
            target,
            categories: B.ctx.categories,
        });
        B.write('characters/a.png', 'A');

        expect(readReconcileJournal({ userRoot: B.userRoot, backendId: BACKEND_ID })).toEqual({
            base: null,
            target,
            categories: B.ctx.categories,
            advanceOnSkip: false,
        });
        expect(await readEveryRef(B.shadow.gitDir)).not.toContain(MAIN_REF);

        const outcome = await runSyncCycle(B.ctx);
        expect(outcome.status).toBe('synced');
        expect(outcome.recovered.reconcile.alreadyApplied).toEqual(['characters/a.png']);
        expect(outcome.recovered.reconcile.written.sort()).toEqual(['characters/b.png', 'characters/c.png']);
        expect(readReconcileJournal({ userRoot: B.userRoot, backendId: BACKEND_ID })).toBeNull();
        expect([B.read('characters/a.png'), B.read('characters/b.png'), B.read('characters/c.png')]).toEqual(['A', 'B', 'C']);
        expect(await resolveRefOrNull(B.shadow.gitDir, MAIN_REF)).toBe(target);
        await readAllReachable(B.shadow.gitDir, outcome.localHead);
        expect(await readEveryRef(B.shadow.gitDir)).toContain(MAIN_REF);
    });

    test('local edits made around an interrupted merge reconcile survive recovery and reach the other device', async () => {
        const A = device();
        A.write('characters/a.png', 'A1');
        A.write('characters/b.png', 'B1');
        A.write('characters/c.png', 'C1');
        const initialA = await runSyncCycle(A.ctx);
        const B = device();
        expect((await runSyncCycle(B.ctx)).mergeCase).toBe('pairing-pull');
        A.write('characters/a.png', 'A2');
        A.write('characters/b.png', 'B2');
        A.write('characters/c.png', 'C2');
        const nextA = await runSyncCycle(A.ctx);
        expect(nextA.pushed).toBe(true);
        B.write('characters/d.png', 'D1');

        // Construct B's state after snapshotting D1, merging with A's head, writing journal, and applying only a.png.
        const snap = await snapshotLiveToShadow({
            userRoot: B.userRoot,
            peerId: BACKEND_ID,
            directories: B.directories,
            enabledCategoryIds: B.ctx.categories,
        });
        await B.backend.fetchInto([nextA.remoteHead], [snap.oid]);
        const merged = await mergeCommitTrees({
            gitdir: B.shadow.gitDir,
            base: initialA.localHead,
            ours: snap.oid,
            theirs: nextA.remoteHead,
        });
        const target = await writeMergeCommit({
            gitdir: B.shadow.gitDir,
            files: merged.files,
            parents: [snap.oid, nextA.remoteHead],
        });
        await git.writeRef({ fs: atomicFs, gitdir: B.shadow.gitDir, ref: PENDING_REF, value: target, force: true });
        await writeReconcileJournal({
            userRoot: B.userRoot,
            backendId: BACKEND_ID,
            base: snap.oid,
            target,
            categories: B.ctx.categories,
        });
        B.write('characters/a.png', 'A2');

        const journal = readReconcileJournal({ userRoot: B.userRoot, backendId: BACKEND_ID });
        expect(journal).not.toBeNull();
        expect(await fileText(B.shadow.gitDir, journal.base, 'characters/d.png')).toBe('D1');
        B.write('characters/d.png', 'D2');
        B.write('characters/e.png', 'E');

        const outcome = await runSyncCycle(B.ctx);
        expect(outcome).toMatchObject({ status: 'synced', mergeCase: 'ahead', pushed: true });
        expect(outcome.recovered.target).toBe(journal.target);
        expect(readReconcileJournal({ userRoot: B.userRoot, backendId: BACKEND_ID })).toBeNull();
        expect(['a', 'b', 'c', 'd', 'e'].map(name => B.read(`characters/${name}.png`))).toEqual(['A2', 'B2', 'C2', 'D2', 'E']);
        const pushed = await remoteHead(remote.remoteDir);
        expect(pushed).toBe(outcome.localHead);
        expect(await fileText(B.shadow.gitDir, pushed, 'characters/d.png')).toBe('D2');
        expect(await fileText(B.shadow.gitDir, pushed, 'characters/e.png')).toBe('E');
        expect(await readEveryRef(B.shadow.gitDir)).toContain(MAIN_REF);
        expect(await readEveryRef(remote.remoteDir)).toEqual([MAIN_REF]);

        expect((await runSyncCycle(A.ctx)).mergeCase).toBe('fast-forward');
        expect(['a', 'b', 'c', 'd', 'e'].map(name => A.read(`characters/${name}.png`))).toEqual(['A2', 'B2', 'C2', 'D2', 'E']);
        expect(await resolveRefOrNull(A.shadow.gitDir, MAIN_REF)).toBe(pushed);
        expect(await readEveryRef(A.shadow.gitDir)).toContain(MAIN_REF);
    });

    test('an interruption in the middle of fetching objects leaves the shadow usable for the next cycle', async () => {
        const A = device();
        A.write('characters/a.png', 'A1');
        A.write('worlds/w.json', '{}');
        await runSyncCycle(A.ctx);
        A.write('characters/a.png', 'A2');
        A.write('characters/sub/b.png', 'B');
        await runSyncCycle(A.ctx);
        const B = device();
        const head = await remoteHead(remote.remoteDir);
        const closure = await readAllReachable(remote.remoteDir, head);

        B.hooks.afterFirstObjectWrite = async () => {
            throw new Error('interrupted fetch');
        };
        await expect(runSyncCycle(B.ctx)).rejects.toThrow('interrupted fetch');
        expect(await resolveRefOrNull(B.shadow.gitDir, MAIN_REF)).toBeNull();
        expect(await hasObjectLocally({ dir: B.shadow.gitDir, gitdir: B.shadow.gitDir, oid: head })).toBe(false);
        expect((await presentIn(B.shadow.gitDir, closure)).length).toBeGreaterThan(0);
        expect(await readEveryRef(B.shadow.gitDir)).not.toContain(MAIN_REF);

        const outcome = await runSyncCycle(B.ctx);
        expect(outcome).toMatchObject({ status: 'synced', mergeCase: 'pairing-pull' });
        expect([B.read('characters/a.png'), B.read('characters/sub/b.png'), B.read('worlds/w.json')]).toEqual(['A2', 'B', '{}']);
        await readAllReachable(B.shadow.gitDir, outcome.localHead);
        expect(await readEveryRef(B.shadow.gitDir)).toContain(MAIN_REF);
    });

    test('an interruption in the middle of uploading objects leaves the remote usable for the next cycle', async () => {
        const A = device();
        A.write('characters/a.png', 'A');
        A.write('characters/sub/b.png', 'B');

        A.hooks.afterFirstObjectWrite = async () => {
            throw new Error('interrupted upload');
        };
        await expect(runSyncCycle(A.ctx)).rejects.toThrow('interrupted upload');
        expect(await remoteHead(remote.remoteDir)).toBeNull();
        const localMain = await resolveRefOrNull(A.shadow.gitDir, MAIN_REF);
        expect(localMain).not.toBeNull();
        expect(await hasObjectLocally({ dir: remote.remoteDir, gitdir: remote.remoteDir, oid: localMain })).toBe(false);
        const closure = await readAllReachable(A.shadow.gitDir, localMain);
        expect((await presentIn(remote.remoteDir, closure)).length).toBeGreaterThan(0);
        expect(await readEveryRef(A.shadow.gitDir)).toContain(MAIN_REF);
        expect(await readEveryRef(remote.remoteDir)).toEqual([]);

        const outcome = await runSyncCycle(A.ctx);
        expect(outcome).toMatchObject({ status: 'synced', mergeCase: 'pairing-push', pushed: true, localHead: localMain });
        await readAllReachable(remote.remoteDir, outcome.localHead);
        expect(await readEveryRef(remote.remoteDir)).toEqual([MAIN_REF]);
        const B = device();
        expect((await runSyncCycle(B.ctx)).mergeCase).toBe('pairing-pull');
        expect([B.read('characters/a.png'), B.read('characters/sub/b.png')]).toEqual(['A', 'B']);
        expect(await readEveryRef(B.shadow.gitDir)).toContain(MAIN_REF);
    });

    test('an interruption after the object upload and before the head CAS is pushed again by the next cycle', async () => {
        const A = device();
        A.write('characters/a.png', 'A');

        A.hooks.beforeCasHead = async () => {
            throw new Error('interrupted before cas');
        };
        await expect(runSyncCycle(A.ctx)).rejects.toThrow('interrupted before cas');
        const localMain = await resolveRefOrNull(A.shadow.gitDir, MAIN_REF);
        expect(localMain).not.toBeNull();
        expect(await remoteHead(remote.remoteDir)).toBeNull();
        expect(await hasObjectLocally({ dir: remote.remoteDir, gitdir: remote.remoteDir, oid: localMain })).toBe(true);
        expect(await readEveryRef(remote.remoteDir)).toEqual([]);

        const outcome = await runSyncCycle(A.ctx);
        expect(outcome).toMatchObject({ status: 'synced', mergeCase: 'pairing-push', pushed: true, localHead: localMain });
        expect(await remoteHead(remote.remoteDir)).toBe(localMain);
        await readAllReachable(remote.remoteDir, localMain);
        expect(await readEveryRef(remote.remoteDir)).toEqual([MAIN_REF]);
        expect(await readEveryRef(A.shadow.gitDir)).toContain(MAIN_REF);
        const B = device();
        expect((await runSyncCycle(B.ctx)).mergeCase).toBe('pairing-pull');
        expect(B.read('characters/a.png')).toBe('A');
        expect(await fileText(B.shadow.gitDir, localMain, 'characters/a.png')).toBe('A');
    });

    test.each(['seed-theirs-pinned', 'seed-records-before-journal', 'seed-records-after-journal'])('seed conflict records survive an interrupted seed (%s)', async (stage) => {
        const A = device();
        A.write('characters/a.png', 'A');
        A.write('worlds/w.json', 'A-version');
        await runSyncCycle(A.ctx);
        const B = makeDevice({ remoteDir: remote.remoteDir, categories: ['characters'] });
        devices.push(B);
        await runSyncCycle(B.ctx);
        B.write('worlds/w.json', 'B-version');

        const currentMain = await resolveRefOrNull(B.shadow.gitDir, MAIN_REF);
        const policy = createConflictPolicy({ directories: B.directories, localDevice: 'B', remoteDevice: 'remote' });
        await git.writeRef({ fs: atomicFs, gitdir: B.shadow.gitDir, ref: SEED_THEIRS_REF, value: currentMain, force: true });

        if (stage !== 'seed-theirs-pinned') {
            const snap = await snapshotLiveToShadow({
                userRoot: B.userRoot,
                peerId: BACKEND_ID,
                directories: B.directories,
                enabledCategoryIds: ['characters', 'worlds'],
            });
            const snapshotFiles = await readCommitFiles({ gitdir: B.shadow.gitDir, commitOid: snap.oid });
            const theirsFiles = await readCommitFiles({ gitdir: B.shadow.gitDir, commitOid: currentMain });
            const conflictResult = await policy({
                gitdir: B.shadow.gitDir,
                base: null,
                ours: snap.oid,
                theirs: currentMain,
                files: snapshotFiles,
                conflicts: [{
                    filepath: 'worlds/w.json',
                    baseOid: null,
                    oursOid: snapshotFiles.get('worlds/w.json').oid,
                    theirsOid: theirsFiles.get('worlds/w.json').oid,
                }],
            });
            const files = conflictResult instanceof Map ? conflictResult : conflictResult.files;
            const tree = await writeTreeFromFiles({ gitdir: B.shadow.gitDir, files });
            const recorded = await git.commit({
                fs: atomicFs,
                gitdir: B.shadow.gitDir,
                message: 'sync conflict records',
                author: SYNC_AUTHOR,
                tree,
                parent: [snap.oid],
                noUpdateBranch: true,
            });
            if (stage === 'seed-records-after-journal') {
                await writeReconcileJournal({
                    userRoot: B.userRoot,
                    backendId: BACKEND_ID,
                    base: snap.oid,
                    target: recorded,
                    categories: ['characters', 'worlds'],
                    advanceOnSkip: true,
                });
            }
        }

        B.ctx.categories = ['characters', 'worlds'];
        B.ctx.onConflicts = policy;
        await runSyncCycle(B.ctx);
        const files = await readCommitFiles({ gitdir: B.shadow.gitDir, commitOid: await resolveRefOrNull(B.shadow.gitDir, MAIN_REF) });
        expect(Object.keys(await readEntries({ gitdir: B.shadow.gitDir, files, path: CONFLICTS_PATH, kind: 'conflicts' }))).toEqual(['worlds/w.json']);
        expect(readSnapshotCategories({ userRoot: B.userRoot, backendId: BACKEND_ID }).categories).toEqual(['characters', 'worlds']);
        expect(await resolveRefOrNull(B.shadow.gitDir, SEED_THEIRS_REF)).toBeNull();
        expect(B.read('worlds/w.json')).toBe('B-version');
    });

    test('a live edit made after an interrupted seed-records journal is skipped by recovery and the records stay in main', async () => {
        const all = ['characters', 'worlds', 'chats'];
        const A = makeDevice({ remoteDir: remote.remoteDir, categories: all });
        devices.push(A);
        A.write('characters/a.png', 'A');
        A.write('worlds/w.json', 'A-version');
        A.write('chats/Seraphina/s.jsonl', chatText('A'));
        await runSyncCycle(A.ctx);
        const B = makeDevice({ remoteDir: remote.remoteDir, categories: ['characters'] });
        devices.push(B);
        await runSyncCycle(B.ctx);
        B.write('worlds/w.json', 'B-version');
        B.write('chats/Seraphina/s.jsonl', chatText('B'));

        const currentMain = await resolveRefOrNull(B.shadow.gitDir, MAIN_REF);
        const policy = createConflictPolicy({ directories: B.directories, localDevice: 'B', remoteDevice: 'remote' });
        await git.writeRef({ fs: atomicFs, gitdir: B.shadow.gitDir, ref: SEED_THEIRS_REF, value: currentMain, force: true });
        const snap = await snapshotLiveToShadow({
            userRoot: B.userRoot,
            peerId: BACKEND_ID,
            directories: B.directories,
            enabledCategoryIds: all,
        });
        const snapshotFiles = await readCommitFiles({ gitdir: B.shadow.gitDir, commitOid: snap.oid });
        const theirsFiles = await readCommitFiles({ gitdir: B.shadow.gitDir, commitOid: currentMain });
        const conflictResult = await policy({
            gitdir: B.shadow.gitDir,
            base: null,
            ours: snap.oid,
            theirs: currentMain,
            files: snapshotFiles,
            conflicts: [
                { filepath: 'worlds/w.json', baseOid: null, oursOid: snapshotFiles.get('worlds/w.json').oid, theirsOid: theirsFiles.get('worlds/w.json').oid },
                { filepath: 'chats/Seraphina/s.jsonl', baseOid: null, oursOid: snapshotFiles.get('chats/Seraphina/s.jsonl').oid, theirsOid: theirsFiles.get('chats/Seraphina/s.jsonl').oid },
            ],
        });
        const recordedFiles = conflictResult instanceof Map ? conflictResult : conflictResult.files;
        const tree = await writeTreeFromFiles({ gitdir: B.shadow.gitDir, files: recordedFiles });
        const recorded = await git.commit({
            fs: atomicFs,
            gitdir: B.shadow.gitDir,
            message: 'sync conflict records',
            author: SYNC_AUTHOR,
            tree,
            parent: [snap.oid],
            noUpdateBranch: true,
        });
        await writeReconcileJournal({
            userRoot: B.userRoot,
            backendId: BACKEND_ID,
            base: snap.oid,
            target: recorded,
            categories: all,
            advanceOnSkip: true,
        });

        const journal = readReconcileJournal({ userRoot: B.userRoot, backendId: BACKEND_ID });
        expect(journal.advanceOnSkip).toBe(true);
        const branchPath = [...(await readCommitFiles({ gitdir: B.shadow.gitDir, commitOid: journal.target })).keys()].find(k => k.includes('Sync conflict'));
        B.write(branchPath, 'LIVE-EDIT');

        B.ctx.categories = all;
        B.ctx.onConflicts = policy;
        const outcome = await runSyncCycle(B.ctx);
        expect(outcome.recovered.reconcile.skipped).toEqual([branchPath]);
        const files = await readCommitFiles({ gitdir: B.shadow.gitDir, commitOid: await resolveRefOrNull(B.shadow.gitDir, MAIN_REF) });
        expect(Object.keys(await readEntries({ gitdir: B.shadow.gitDir, files, path: CONFLICTS_PATH, kind: 'conflicts' }))).toEqual(['worlds/w.json']);
        expect(files.get(branchPath).oid).toBe(blobOidOf(Buffer.from('LIVE-EDIT')));
        expect(B.read(branchPath)).toBe('LIVE-EDIT');
        expect(B.read('worlds/w.json')).toBe('B-version');
        expect(await resolveRefOrNull(B.shadow.gitDir, SEED_THEIRS_REF)).toBeNull();
    });

    for (const localEditFirst of [true, false]) {
        test(`an interruption between the backup tag and the undo target keeps the previous undo point${localEditFirst ? '' : ' when the new base equals the previous target'}`, async () => {
            const A = device();
            A.write('characters/x.png', 'V1');
            await runSyncCycle(A.ctx);
            const B = device();
            await runSyncCycle(B.ctx);
            A.write('characters/x.png', 'V2');
            await runSyncCycle(A.ctx);
            const L1 = await resolveRefOrNull(B.shadow.gitDir, MAIN_REF);
            const M1 = (await runSyncCycle(B.ctx)).localHead;
            expect(await readUndoPoint(B.shadow.gitDir)).toMatchObject({ base: L1, target: M1 });
            A.write('characters/x.png', 'V3');
            const thirdA = await runSyncCycle(A.ctx);
            if (localEditFirst) B.write('characters/b.png', 'B-local');

            const snap = await snapshotLiveToShadow({
                userRoot: B.userRoot,
                peerId: BACKEND_ID,
                directories: B.directories,
                enabledCategoryIds: B.ctx.categories,
            });
            const L2 = snap.oid;
            expect(L2 === M1).toBe(!localEditFirst);
            // Simulate crash right after writing the new backup tag and PENDING_REF, before updating UNDO_TARGET_REF.
            const newTag = `${BACKUP_TAG_PREFIX}20990101T000000000Z-${L2.slice(0, 8)}`;
            await git.tag({ fs: atomicFs, gitdir: B.shadow.gitDir, ref: newTag, object: L2 });
            await git.writeRef({ fs: atomicFs, gitdir: B.shadow.gitDir, ref: PENDING_REF, value: thirdA.remoteHead, force: true });
            expect(await readUndoPoint(B.shadow.gitDir)).toMatchObject({ base: L1, target: M1 });

            const outcome = await runSyncCycle(B.ctx);
            expect(outcome.status).toBe('synced');
            const undo = await readUndoPoint(B.shadow.gitDir);
            expect(undo.target).toBe(outcome.localHead);
            expect(await git.isDescendent({ fs: atomicFs, gitdir: B.shadow.gitDir, oid: undo.target, ancestor: undo.base })).toBe(true);
        });
    }

    const localEdit = { path: 'characters/edit.png', content: 'EDIT' };

    test('an interrupted local edit after writing its journal is finished by recovery on the next cycle', async () => {
        const A = device();
        A.write('characters/a.png', 'A');
        await runSyncCycle(A.ctx);
        const localHead = await resolveRefOrNull(A.shadow.gitDir, MAIN_REF);
        const files = await readCommitFiles({ gitdir: A.shadow.gitDir, commitOid: localHead });
        const editOid = await git.writeBlob({ fs: atomicFs, gitdir: A.shadow.gitDir, blob: Buffer.from(localEdit.content) });
        const tree = await writeTreeFromFiles({
            gitdir: A.shadow.gitDir,
            files: new Map([...files, [localEdit.path, { oid: editOid, mode: '100644' }]]),
        });
        const target = await git.commit({
            fs: atomicFs,
            gitdir: A.shadow.gitDir,
            message: 'local edit',
            author: SYNC_AUTHOR,
            committer: SYNC_AUTHOR,
            tree,
            parent: [localHead],
            noUpdateBranch: true,
        });
        await writeReconcileJournal({
            userRoot: A.userRoot,
            backendId: BACKEND_ID,
            base: localHead,
            target,
            categories: A.ctx.categories,
        });
        expect(A.read(localEdit.path)).toBeNull();

        const outcome = await runSyncCycle(A.ctx);
        expect(outcome.recovered).toMatchObject({ target });
        expect(outcome.recovered.reconcile.written).toEqual([localEdit.path]);
        expect(A.read(localEdit.path)).toBe('EDIT');
        expect(readReconcileJournal({ userRoot: A.userRoot, backendId: BACKEND_ID })).toBeNull();
        expect(outcome).toMatchObject({ status: 'synced', mergeCase: 'ahead', pushed: true });
        expect(await fileText(A.shadow.gitDir, await remoteHead(remote.remoteDir), localEdit.path)).toBe('EDIT');
        const { commit } = await git.readCommit({ fs: atomicFs, gitdir: A.shadow.gitDir, oid: target });
        expect(commit.message.trim()).toBe('local edit');
    });

    test('an interrupted local edit before writing its journal leaves live and main without the edit', async () => {
        const A = device();
        A.write('characters/a.png', 'A');
        await runSyncCycle(A.ctx);
        const localHead = await resolveRefOrNull(A.shadow.gitDir, MAIN_REF);
        const files = await readCommitFiles({ gitdir: A.shadow.gitDir, commitOid: localHead });
        const editOid = await git.writeBlob({ fs: atomicFs, gitdir: A.shadow.gitDir, blob: Buffer.from(localEdit.content) });
        const tree = await writeTreeFromFiles({
            gitdir: A.shadow.gitDir,
            files: new Map([...files, [localEdit.path, { oid: editOid, mode: '100644' }]]),
        });
        await git.commit({
            fs: atomicFs,
            gitdir: A.shadow.gitDir,
            message: 'local edit',
            author: SYNC_AUTHOR,
            committer: SYNC_AUTHOR,
            tree,
            parent: [localHead],
            noUpdateBranch: true,
        });

        expect(readReconcileJournal({ userRoot: A.userRoot, backendId: BACKEND_ID })).toBeNull();
        expect(A.read(localEdit.path)).toBeNull();
        expect(await fileText(A.shadow.gitDir, await resolveRefOrNull(A.shadow.gitDir, MAIN_REF), localEdit.path)).toBeNull();

        A.write('characters/b.png', 'B');
        const outcome = await runSyncCycle(A.ctx);
        expect(outcome).toMatchObject({ status: 'synced', mergeCase: 'ahead', pushed: true, recovered: null });
        expect([...(await readCommitFiles({ gitdir: A.shadow.gitDir, commitOid: outcome.localHead })).keys()].sort()).toEqual(['characters/a.png', 'characters/b.png']);
        expect(A.read(localEdit.path)).toBeNull();
        expect(await readEveryRef(A.shadow.gitDir)).toContain(MAIN_REF);
    });

    test('a local-conflict-sides failure stops before advancing main and recovers once the side file is cleared', async () => {
        const A = device();
        A.write('characters/a.png', 'A0');
        await runSyncCycle(A.ctx);
        const B = device();
        await runSyncCycle(B.ctx);
        const beforeMain = await resolveRefOrNull(B.shadow.gitDir, MAIN_REF);

        A.write('characters/a.png', 'A1');
        await runSyncCycle(A.ctx);
        const remoteTip = await remoteHead(remote.remoteDir);

        const sidesFile = localConflictSidesPath({ userRoot: B.userRoot, backendId: BACKEND_ID });
        fs.writeFileSync(sidesFile, '{"version":999,"entries":{}}');

        await expect(runSyncCycle(B.ctx)).rejects.toThrow(/unexpected shape/);
        expect(await resolveRefOrNull(B.shadow.gitDir, MAIN_REF)).toBe(beforeMain);
        expect(readReconcileJournal({ userRoot: B.userRoot, backendId: BACKEND_ID })).toMatchObject({ target: remoteTip });

        fs.unlinkSync(sidesFile);
        const recovered = await runSyncCycle(B.ctx);
        expect(recovered.recovered).toMatchObject({ target: remoteTip });
        expect(await resolveRefOrNull(B.shadow.gitDir, MAIN_REF)).toBe(remoteTip);
        expect(readReconcileJournal({ userRoot: B.userRoot, backendId: BACKEND_ID })).toBeNull();
        expect(B.read('characters/a.png')).toBe('A1');
    });
});
