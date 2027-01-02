import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import git from 'isomorphic-git';
import fs from 'node:fs';
import path from 'node:path';

import { startLanDevice, pair } from '../_lib/lan-devices.js';
import { makeDevice, makeRemote } from '../_lib/devices.js';
import { until } from '../_lib/until.js';
import { ENDPOINT_HARNESSES, makeEndpointHarness } from '../../storage/harness/endpoint-harness.js';
import { getStorageEngine } from '../../../src/storage/index.js';
import { writeSqlRecordValue } from '../../../src/sync/materialize.js';
import { recordLastSync, upsertLanBackend, readRegistry } from '../../../src/sync/state.js';
import { syncService } from '../../../src/sync/sync-service.js';
import { commitLocalEdit, runSyncCycle } from '../../../src/sync/pipeline/cycle.js';
import { createConflictPolicy } from '../../../src/sync/pipeline/conflict-policy.js';
import { applyConflictChoices } from '../../../src/sync/pipeline/local-ops.js';
import { readConflictBlobBytes, readPendingState } from '../../../src/sync/pipeline/pending-status.js';
import { CONFLICTS_PATH, NOTICES_PATH, serializeEntries } from '../../../src/sync/pipeline/conflict-records.js';
import { localConflictSidesPath } from '../../../src/sync/pipeline/local-conflict-sides.js';
import { blobOidOf, readCommitFiles } from '../../../src/sync/pipeline/git-tree.js';
import { getShadowPaths } from '../../../src/sync/shadow.js';
import { atomicFs } from '../../../src/sync/pipeline/atomic-fs.js';
import { reviewedChoice } from '../_lib/conflict-choices.js';

const header = JSON.stringify({ user_name: 'U', character_name: 'Seraphina', chat_metadata: {} });
const oid = text => blobOidOf(Buffer.from(text));

describe('conflict routes across two devices', () => {
    let A;
    let B;
    let id;
    const sync = device => device.call('POST', `/backends/${id}/sync`);
    const status = async device => (await device.call('GET', '/status')).body;
    beforeEach(async () => {
        A = await startLanDevice({ deviceLabel: 'A device' });
        B = await startLanDevice({ deviceLabel: 'B device' });
    });
    afterEach(async () => {
        await A.close();
        await B.close();
    });

    test('a file conflict appears in status on both devices and one resolution clears it on both', async () => {
        A.write('worlds/w.json', 'A0');
        id = await pair(A, B);
        A.write('worlds/w.json', 'A1');
        B.write('worlds/w.json', 'B1');
        const content = { 'A device': 'A1', 'B device': 'B1' };
        expect((await sync(B)).body).toMatchObject({ ok: true, conflicts: 1 });
        await until(async () => JSON.stringify((await status(A)).conflicts.map(c => c.path)) === '["worlds/w.json"]');
        const [entry] = (await status(B)).conflicts;
        const [entryA] = (await status(A)).conflicts;
        expect([entry.oursDevice, entry.theirsDevice].sort()).toEqual(['A device', 'B device']);
        expect(entry).toMatchObject({ path: 'worlds/w.json', backends: [id], ours: oid(content[entry.oursDevice]), theirs: oid(content[entry.theirsDevice]), stale: false });
        expect(entry.localSide).toBe(entry.oursDevice === 'B device' ? 'ours' : 'theirs');
        expect(entryA.localSide).toBe(entryA.oursDevice === 'A device' ? 'ours' : 'theirs');
        expect(entry.oursUpdatedAt).toBeGreaterThan(0);
        expect(entry.theirsUpdatedAt).toBeGreaterThan(0);
        expect(entryA.oursUpdatedAt).toBe(entry.oursUpdatedAt);
        expect(entryA.theirsUpdatedAt).toBe(entry.theirsUpdatedAt);
        expect(B.read('worlds/w.json')).toBe(content[entry.oursDevice]);
        expect(await B.call('POST', '/conflicts/resolve', { body: [reviewedChoice(entry, 'theirs')] })).toMatchObject({ status: 200, body: { ok: true, results: [{ path: 'worlds/w.json', backends: [id], applied: true }] } });
        expect(B.read('worlds/w.json')).toBe(content[entry.theirsDevice]);
        await until(async () => (await status(A)).conflicts.length === 0);
        await until(() => A.read('worlds/w.json') === content[entry.theirsDevice]);
        expect(fs.existsSync(localConflictSidesPath({ userRoot: B.userRoot, backendId: id }))).toBe(false);
        expect(fs.existsSync(localConflictSidesPath({ userRoot: A.userRoot, backendId: id }))).toBe(false);
    });

    test('localSide identifies this device after unrelated concurrent edits and stays null for an uninvolved third device', async () => {
        const remote = await makeRemote();
        const devA = makeDevice({ remoteDir: remote.remoteDir, categories: ['worlds'] });
        const devB = makeDevice({ remoteDir: remote.remoteDir, categories: ['worlds'] });
        const devC = makeDevice({ remoteDir: remote.remoteDir, categories: ['worlds'] });
        const withMeta = (dev, label) => ({
            ...dev.ctx,
            getDeviceLabel: async () => label,
            onConflicts: createConflictPolicy({ directories: dev.directories }),
        });
        const ctxA = withMeta(devA, 'A device');
        const ctxB = withMeta(devB, 'B device');
        const ctxC = withMeta(devC, 'C device');
        try {
            devA.write('worlds/w.json', 'base');
            expect((await runSyncCycle(ctxA)).status).toBe('synced');
            expect((await runSyncCycle(ctxB)).status).toBe('synced');
            expect((await runSyncCycle(ctxC)).status).toBe('synced');

            // A pushes its edit; B edits concurrently and merges, producing a conflict.
            devA.write('worlds/w.json', 'A edit');
            expect((await runSyncCycle(ctxA)).status).toBe('synced');
            devB.write('worlds/w.json', 'B edit');
            expect((await runSyncCycle(ctxB)).conflicts.map(c => c.filepath)).toEqual(['worlds/w.json']);

            // A makes an unrelated edit before pulling B's merge, forcing A into a 3-way merge.
            devA.write('worlds/other.json', 'unrelated A edit');
            expect((await runSyncCycle(ctxA)).status).toBe('synced');
            // Uninvolved third device C pulls the shared history with the conflict.
            expect((await runSyncCycle(ctxC)).status).toBe('synced');

            const [entryB] = (await readPendingState(new Map([[ctxB.backendId, ctxB]]))).conflicts;
            const [entryA] = (await readPendingState(new Map([[ctxA.backendId, ctxA]]))).conflicts;
            const [entryC] = (await readPendingState(new Map([[ctxC.backendId, ctxC]]))).conflicts;
            expect(entryB.localSide).toBe(entryB.oursDevice === 'B device' ? 'ours' : 'theirs');
            expect(entryA.localSide).toBe(entryA.oursDevice === 'A device' ? 'ours' : 'theirs');
            expect(entryC.localSide).toBeNull();
            expect([entryC.oursDevice, entryC.theirsDevice].sort()).toEqual(['A device', 'B device']);
        } finally {
            devA.cleanup();
            devB.cleanup();
            devC.cleanup();
            remote.cleanup();
        }
    });

    test('a manual sync with nothing to merge reports the conflicts a background run recorded', async () => {
        A.write('worlds/w.json', 'A0');
        id = await pair(A, B);
        A.write('worlds/w.json', 'A1');
        B.write('worlds/w.json', 'B1');
        expect((await sync(B)).body).toMatchObject({ ok: true, conflicts: 1, pendingConflicts: 1 });
        // A's notify-driven run brings the recorded conflict to A's main.
        await until(async () => (await status(A)).conflicts.length === 1);
        await until(() => !syncService.getRunning(A.userRoot)[id]);
        expect((await sync(A)).body).toMatchObject({ ok: true, conflicts: 0, pendingConflicts: 1 });
        expect((await sync(B)).body).toMatchObject({ ok: true, conflicts: 0, pendingConflicts: 1 });
    });

    test('resolve rejects malformed bodies', async () => {
        id = await pair(A, B);
        for (const body of [{}, [], [{ path: 'x' }], [{ path: 3, choice: 'ours' }], [{ path: 'x', choice: 'mine' }], [{ path: 'x', choice: 'ours' }, { path: 'x', choice: 'theirs' }]]) {
            expect(await B.call('POST', '/conflicts/resolve', { body })).toMatchObject({ status: 400, body: { code: 'INVALID_CHOICES' } });
        }
        const choice = { path: 'x', choice: 'ours', review: { backendId: id, selectedOid: null, recordVersions: { [id]: 'a'.repeat(40) }, currentVersions: { [id]: null } } };
        for (const review of [undefined, {}, { ...choice.review, selectedOid: 'not-an-oid' }, { ...choice.review, currentVersions: {} }]) {
            expect(await B.call('POST', '/conflicts/resolve', { body: [{ ...choice, review }] })).toMatchObject({ status: 400, body: { code: 'INVALID_CHOICES' } });
        }
    });

    test('resolve retains and propagates a completed choice despite a later backend repository failure', async () => {
        A.write('worlds/w.json', 'before'); id = await pair(A, B);
        await until(() => A.idle() && B.idle());
        const broken = 'zz-broken';
        await upsertLanBackend({ userRoot: B.userRoot, backendId: broken, categories: ['worlds'] });
        for (const backendId of [id, broken]) {
            const ctx = await syncService.contextFor(B.owner, backendId);
            await commitLocalEdit(ctx, async ({ gitdir, files }) => {
                const selected = await git.writeBlob({ fs: atomicFs, gitdir, blob: Buffer.from('reviewed selected bytes') });
                const records = { 'worlds/w.json': { kept: oid('before'), ours: oid('before'), theirs: selected, oursDevice: 'A', theirsDevice: 'B', mergeParents: [], createdAt: backendId === id ? '2026-10-15' : '2026-10-14' } };
                return { files: new Map(files).set('extra/selected', { oid: selected, mode: '100644' }).set(CONFLICTS_PATH, { oid: await git.writeBlob({ fs: atomicFs, gitdir, blob: serializeEntries(records) }), mode: '100644' }), message: 'reviewed conflict fixture' };
            });
        }
        expect((await sync(B)).status).toBe(200);
        await until(async () => (await status(A)).conflicts.length === 1 && A.idle() && B.idle());
        const [entry] = (await status(B)).conflicts;
        expect(entry.backends).toEqual([id, broken]);
        const submitted = reviewedChoice(entry, 'theirs');
        const brokenGitDir = getShadowPaths({ userRoot: B.userRoot, peerId: broken }).gitDir;
        const objects = path.join(brokenGitDir, 'objects');
        const subdirs = fs.readdirSync(objects).map(name => path.join(objects, name)).filter(p => fs.statSync(p).isDirectory());
        for (const sub of subdirs) fs.chmodSync(sub, 0o555);
        fs.chmodSync(objects, 0o555);
        let response;
        try {
            response = await B.call('POST', '/conflicts/resolve', { body: [submitted] });
        } finally {
            fs.chmodSync(objects, 0o700);
            for (const sub of subdirs) fs.chmodSync(sub, 0o700);
        }
        expect(response).toMatchObject({ status: 200, body: { ok: false, results: [{ path: entry.path, backends: [id, broken], committedBackends: [id], applied: false, errors: { [broken]: { code: 'CONFLICT_COMMIT_FAILED' } } }] } });
        expect(JSON.stringify(response.body)).not.toContain(B.userRoot);
        await until(async () => A.read(entry.path) === 'reviewed selected bytes' && (await status(A)).conflicts.length === 0 && A.idle() && B.idle());
        expect(B.read(entry.path)).toBe('reviewed selected bytes');
        expect((await status(B)).conflicts).toEqual([expect.objectContaining({
            path: entry.path,
            backends: [broken],
            current: oid('reviewed selected bytes'),
            stale: true,
            currentVersions: { [broken]: oid('reviewed selected bytes') },
        })]);
        const [remaining] = (await status(B)).conflicts;
        expect(await B.call('POST', '/conflicts/resolve', { body: [reviewedChoice(remaining, 'current')] })).toMatchObject({
            status: 200,
            body: { ok: true, results: [{ path: entry.path, backends: [broken], committedBackends: [broken], applied: true }] },
        });
        expect((await status(B)).conflicts).toEqual([]);
        expect((await readRegistry({ userRoot: B.userRoot })).backends[id].lastSync.error).toBeNull();
        expect((await readRegistry({ userRoot: B.userRoot })).backends[broken].lastSync.at).toBeNull();
    });

    test('status lists stalled paths', async () => {
        id = await pair(A, B);
        await recordLastSync({ userRoot: B.userRoot, backendId: id, success: { head: null, mergeCase: 'pairing-pull', stalled: ['chats/S/c.luker-state.mg.json'] } });
        const { backends } = await status(B);
        expect(backends[id]).toMatchObject({ kind: 'lan', label: 'A device', running: false });
        expect(backends[id].lastSync.stalled).toEqual(['chats/S/c.luker-state.mg.json']);
    });

    test('status survives a malformed record file', async () => {
        id = await pair(A, B);
        await commitLocalEdit(await syncService.contextFor(B.owner, id), async ({ gitdir, files }) => ({
            files: new Map([...files, [CONFLICTS_PATH, { oid: await git.writeBlob({ fs: atomicFs, gitdir, blob: Buffer.from('{not json') }), mode: '100644' }]]),
            message: 'bad record',
        }));
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            expect(await B.call('GET', '/status')).toMatchObject({ status: 200, body: { conflicts: [], notices: [] } });
            expect((await B.call('GET', '/status')).body).toMatchObject({ ok: false, errors: { [id]: { code: 'PENDING_READ_FAILED' } }, backends: { [id]: { pendingError: { code: 'PENDING_READ_FAILED' } } } });
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not read pending records'), expect.any(Error));
        } finally {
            warn.mockRestore();
        }
    });

    test('status leaves out a backend that is being removed', async () => {
        id = await pair(A, B);
        // Holding the shadow lock keeps the removal waiting with the registry entry still present.
        let release;
        const held = syncService.withShadowLock(B.userRoot, id, () => new Promise(resolve => { release = resolve; }));
        await until(() => release);
        const removal = syncService.removeBackend(B.owner, id);
        try {
            await until(() => syncService.isRemoving(B.userRoot, id));
            expect(await B.call('GET', '/status')).toEqual({
                status: 200,
                body: {
                    conflicts: [],
                    notices: [],
                    backends: {},
                    errors: {},
                    liveReconcileSeq: expect.any(Number),
                    lastReconcileCategories: expect.any(Array),
                    ok: true,
                },
            });
        } finally {
            release();
            await held;
            await removal;
        }
    });

    test('a chat conflict forks the other version on both devices and the notice can be dismissed', async () => {
        A.write('chats/Seraphina/c1.jsonl', `${header}\nbase`);
        id = await pair(A, B);
        A.write('chats/Seraphina/c1.jsonl', `${header}\nfrom A device`);
        B.write('chats/Seraphina/c1.jsonl', `${header}\nfrom B device`);
        expect((await sync(B)).body).toMatchObject({ ok: true, conflicts: 0 });
        const [notice] = (await status(B)).notices;
        expect(['A device', 'B device']).toContain(notice.device);
        const keptDevice = notice.device === 'A device' ? 'B device' : 'A device';
        expect(notice).toMatchObject({ chat: 'chats/Seraphina/c1.jsonl', target: { kind: 'character', avatar: 'Seraphina.png' } });
        expect(B.read(notice.path).split('\n')[1]).toBe(`from ${notice.device}`);
        expect(JSON.parse(B.read(notice.path).split('\n')[0]).chat_metadata.main_chat).toBe('c1');
        expect(B.read('chats/Seraphina/c1.jsonl')).toBe(`${header}\nfrom ${keptDevice}`);
        await until(() => A.read(notice.path) === B.read(notice.path));
        await until(() => A.read('chats/Seraphina/c1.jsonl') === `${header}\nfrom ${keptDevice}`);
        await until(async () => (await status(A)).notices.length === 1);
        expect((await A.call('POST', '/notices/dismiss', { body: { paths: [notice.path] } })).body).toMatchObject({ ok: true, results: [{ path: notice.path, backends: [id] }] });
        await until(async () => (await status(B)).notices.length === 0);
        expect((await status(A)).notices).toEqual([]);
    });

    test('dismiss rejects a body without a list of paths', async () => {
        id = await pair(A, B);
        for (const body of [{}, { paths: 'x' }, { paths: [3] }]) {
            expect(await B.call('POST', '/notices/dismiss', { body })).toMatchObject({ status: 400, body: { code: 'INVALID_PATHS' } });
        }
    });

    test('grouped dismissal returns partial read errors and propagates only committed backends', async () => {
        const rel = 'group chats/kept.jsonl';
        const notice = { kind: 'restored', device: 'Phone', createdAt: '1', target: { kind: 'group', groupId: null, name: 'kept' } };
        for (const backendId of ['notice-bad', 'notice-good']) {
            await upsertLanBackend({ userRoot: B.userRoot, backendId, categories: ['worlds'] });
            const ctx = await syncService.contextFor(B.owner, backendId);
            await commitLocalEdit(ctx, async ({ gitdir, files }) => ({ files: new Map(files).set(NOTICES_PATH, { oid: await git.writeBlob({ fs: atomicFs, gitdir, blob: serializeEntries({ [rel]: notice }) }), mode: '100644' }), message: 'notice fixture' }));
        }
        const gitdir = getShadowPaths({ userRoot: B.userRoot, peerId: 'notice-bad' }).gitDir;
        const main = await git.resolveRef({ fs, gitdir, ref: 'refs/heads/main' });
        const oid = (await readCommitFiles({ gitdir, commitOid: main })).get(NOTICES_PATH).oid;
        const file = path.join(gitdir, 'objects', oid.slice(0, 2), oid.slice(2));
        const bytes = fs.readFileSync(file);
        fs.writeFileSync(file, 'unreadable notice object');
        try {
            expect(await B.call('POST', '/notices/dismiss', { body: { paths: [rel] } })).toMatchObject({ status: 200, body: { ok: false, errors: { 'notice-bad': { code: 'PENDING_READ_FAILED' } }, results: [{ path: rel, backends: ['notice-good'], committedBackends: ['notice-good'], applied: false }] } });
            await until(() => !syncService.getRunning(B.userRoot)['notice-good']);
            expect((await readRegistry({ userRoot: B.userRoot })).backends['notice-bad'].lastSync.error).toBeNull();
            expect(await git.resolveRef({ fs, gitdir, ref: 'refs/heads/main' })).toBe(main);
        } finally { fs.writeFileSync(file, bytes); }
        expect((await status(B)).notices).toEqual([expect.objectContaining({ path: rel, backends: ['notice-bad'] })]);
        expect((await B.call('POST', '/notices/dismiss', { body: { paths: [rel] } })).body).toMatchObject({ ok: true, results: [{ committedBackends: ['notice-bad'], applied: true }] });
    });

    test('a group chat conflict adds the branch to the group on both devices', async () => {
        A.write('groups/g1.json', JSON.stringify({ id: 'g1', name: 'Glade Watch', chat_id: 'gc1', chats: ['gc1'] }, null, 4));
        A.write('group chats/gc1.jsonl', `${header}\nbase`);
        id = await pair(A, B);
        A.write('group chats/gc1.jsonl', `${header}\nfrom A`);
        B.write('group chats/gc1.jsonl', `${header}\nfrom B`);
        await sync(B);
        const [notice] = (await status(B)).notices;
        expect(notice.target).toMatchObject({ kind: 'group', groupId: 'g1' });
        expect(JSON.parse(B.read('groups/g1.json')).chats).toEqual(['gc1', notice.target.name]);
        await until(() => JSON.stringify(JSON.parse(A.read('groups/g1.json')).chats) === JSON.stringify(['gc1', notice.target.name]));
    });

    test('blob returns the bytes of a recorded version', async () => {
        A.write('worlds/w.json', 'A0');
        id = await pair(A, B);
        A.write('worlds/w.json', 'A1');
        B.write('worlds/w.json', 'B1');
        await sync(B);
        const [entry] = (await status(B)).conflicts;
        const res = await B.request(`${B.baseUrl}/api/sync/v1/blob/${id}/${entry.theirs}`);
        expect(res.headers.get('content-type')).toBe('application/octet-stream');
        expect(Buffer.from(await res.arrayBuffer()).toString('utf8')).toBe(entry.theirsDevice === 'A device' ? 'A1' : 'B1');
        expect((await B.call('GET', `/blob/${id}/nothex`)).status).toBe(400);
        expect((await B.call('GET', `/blob/u@ffffffff/${entry.theirs}`)).status).toBe(404);
        expect((await B.call('GET', `/blob/${id}/${'e'.repeat(40)}`)).status).toBe(404);
    });

    test('conflict diff returns a tree without values and the value route pages it', async () => {
        const entries = (alphaContent, alphaIndex, betaIndex) => ({
            entries: {
                0: { uid: 1, displayIndex: alphaIndex, comment: 'Alpha', content: alphaContent, key: ['a'] },
                1: { uid: 2, displayIndex: betaIndex, comment: 'Beta', content: 'B', key: ['b'] },
            },
        });
        A.write('worlds/w.json', JSON.stringify(entries('base', 0, 1)));
        A.write('secrets.json', JSON.stringify({ api_key_custom: [{ id: 'one', value: 'sk-base-secret', label: 'base label', active: true }] }));
        id = await pair(A, B, { categories: ['worlds', 'secrets'] });
        const worldLeft = JSON.stringify(entries('LEFT_CONTENT_MARKER', 0, 1));
        const worldRight = JSON.stringify(entries('RIGHT_CONTENT_MARKER', 1, 0));
        const secretsLeft = JSON.stringify({ api_key_custom: [{ id: 'one', value: 'sk-left-secret', label: 'left label', active: true }] });
        const secretsRight = JSON.stringify({ api_key_custom: [{ id: 'one', value: 'sk-right-secret', label: 'right label', active: false }] });
        const commitSide = async (device, relPath, content) => {
            await commitLocalEdit(await syncService.contextFor(device.owner, id), async ({ gitdir, files }) => ({
                files: new Map(files).set(relPath, { oid: await git.writeBlob({ fs: atomicFs, gitdir, blob: Buffer.from(content) }), mode: '100644' }),
                message: `edit ${relPath}`,
            }));
        };
        A.write('worlds/w.json', worldLeft);
        B.write('worlds/w.json', worldRight);
        A.write('secrets.json', secretsLeft);
        B.write('secrets.json', secretsRight);
        // A merge records the peer's committed branch. Commit both edits first
        // so the conflict compares the two intentional versions rather than an
        // older branch head.
        await commitSide(A, 'worlds/w.json', worldLeft);
        await commitSide(A, 'secrets.json', secretsLeft);
        await commitSide(B, 'worlds/w.json', worldRight);
        await commitSide(B, 'secrets.json', secretsRight);
        await sync(B);
        const conflicts = (await status(B)).conflicts;
        const world = conflicts.find(entry => entry.path === 'worlds/w.json');
        const secrets = conflicts.find(entry => entry.path === 'secrets.json');
        expect(world).toBeTruthy();
        expect(secrets).toBeTruthy();

        const diffRoute = entry => `/conflicts/diff?backendId=${encodeURIComponent(entry.backendId)}&path=${encodeURIComponent(entry.path)}&ours=${entry.ours ?? ''}&theirs=${entry.theirs ?? ''}`;
        const valueRoute = (entry, nodeId, offset = 0) => `/conflicts/value?backendId=${encodeURIComponent(entry.backendId)}&path=${encodeURIComponent(entry.path)}&ours=${entry.ours ?? ''}&theirs=${entry.theirs ?? ''}&nodeId=${encodeURIComponent(nodeId)}&offset=${offset}`;
        const findNode = (nodes, label) => {
            for (const node of nodes ?? []) {
                if (node.label === label) return node;
                const found = findNode(node.children, label);
                if (found) return found;
            }
            return null;
        };

        const worldDiff = await B.call('GET', diffRoute(world));
        expect(worldDiff.status).toBe(200);
        expect(worldDiff.body).toMatchObject({ kind: 'worldbook', identical: false });
        expect(JSON.stringify(worldDiff.body)).not.toContain('LEFT_CONTENT_MARKER');
        expect(JSON.stringify(worldDiff.body)).not.toContain('RIGHT_CONTENT_MARKER');
        const entriesSection = findNode(worldDiff.body.sections, 'Entries');
        // Either entry can be the stable anchor of a two-entry reorder; the
        // view must surface the other one as a move.
        const moved = entriesSection.children.find(child => child.meta?.move);
        expect(moved).toMatchObject({ type: 'item', meta: { move: { from: 1, to: 2 } } });
        const alpha = findNode(worldDiff.body.sections, 'Alpha');
        const content = findNode(alpha.children, 'Content');
        expect(content).toMatchObject({ type: 'field', status: 'changed', value: { kind: 'scalar' } });
        const contentValue = await B.call('GET', valueRoute(world, content.id));
        expect(contentValue.status).toBe(200);
        expect(contentValue.body).toMatchObject({ mode: 'cells', offset: 0, nextOffset: null });
        expect([contentValue.body.before.text, contentValue.body.after.text].sort()).toEqual(['LEFT_CONTENT_MARKER', 'RIGHT_CONTENT_MARKER']);

        const secretsDiff = await B.call('GET', diffRoute(secrets));
        expect(secretsDiff.status).toBe(200);
        expect(JSON.stringify(secretsDiff.body)).not.toContain('sk-left-secret');
        expect(JSON.stringify(secretsDiff.body)).not.toContain('sk-right-secret');
        const keys = findNode(secretsDiff.body.sections, 'Keys');
        const custom = findNode(keys.children, 'Api key custom');
        const entry = custom.children[0];
        const label = findNode(entry.children, 'Label');
        const masked = findNode(entry.children, 'Value');
        expect(label).toMatchObject({ type: 'field' });
        expect(masked).toMatchObject({ type: 'field' });
        const labelValue = await B.call('GET', valueRoute(secrets, label.id));
        expect([labelValue.body.before.text, labelValue.body.after.text].sort()).toEqual(['left label', 'right label']);
        const maskedValue = await B.call('GET', valueRoute(secrets, masked.id));
        expect(maskedValue.status).toBe(200);
        expect(JSON.stringify(maskedValue.body)).not.toContain('sk-left-secret');
        expect(JSON.stringify(maskedValue.body)).not.toContain('sk-right-secret');
        expect([maskedValue.body.before.text, maskedValue.body.after.text]).toEqual(['********cret', '********cret']);

        expect((await B.call('GET', `/conflicts/diff?backendId=${id}&path=worlds%2Fw.json&ours=nothex&theirs=${world.theirs}`)).status).toBe(400);
        expect((await B.call('GET', `/conflicts/diff?backendId=${id}&path=worlds%2Fw.json&ours=${'e'.repeat(40)}&theirs=${world.theirs}`)).status).toBe(404);
        expect((await B.call('GET', `/conflicts/diff?backendId=${id}&path=worlds%2Fw.json&theirs=${world.theirs}`)).status).toBe(400);
        expect((await B.call('GET', valueRoute(world, '999999'))).status).toBe(404);
        expect((await B.call('GET', `/conflicts/value?backendId=${id}&path=worlds%2Fw.json&ours=${world.ours}&theirs=${world.theirs}&nodeId=0&offset=-1`)).status).toBe(400);

        const liveEdited = JSON.stringify({
            entries: {
                0: { uid: 1, displayIndex: 0, comment: 'Alpha', content: 'UNSNAPSHOTTED_LIVE_EDIT', key: ['alpha'] },
            },
        }, null, 4);
        B.write('worlds/w.json', liveEdited);
        const staleWorld = (await status(B)).conflicts.find(item => item.path === 'worlds/w.json');
        expect(staleWorld).toMatchObject({ current: oid(liveEdited), stale: true, currentVersions: { [id]: oid(liveEdited) } });
        const liveBlobRes = await B.request(`${B.baseUrl}/api/sync/v1/blob/${id}/${staleWorld.current}`);
        expect(liveBlobRes.status).toBe(200);
        expect(Buffer.from(await liveBlobRes.arrayBuffer()).toString('utf8')).toBe(liveEdited);
        const sinceConflictDiff = await B.call('GET', `/conflicts/diff?backendId=${encodeURIComponent(id)}&path=worlds%2Fw.json&ours=${staleWorld.current}&theirs=${staleWorld.kept}`);
        expect(sinceConflictDiff.status).toBe(200);
        expect(sinceConflictDiff.body).toMatchObject({ kind: 'worldbook', identical: false });
    });

    test('a one megabyte value stays out of the tree and pages through the value route', async () => {
        const entry = content => ({ entries: { 0: { uid: 1, displayIndex: 0, comment: 'Alpha', content, key: ['a'] } } });
        const huge = 'x'.repeat(1_000_000);
        A.write('worlds/big.json', JSON.stringify(entry('base')));
        id = await pair(A, B, { categories: ['worlds'] });
        A.write('worlds/big.json', JSON.stringify(entry(huge)));
        B.write('worlds/big.json', JSON.stringify(entry(huge.replaceAll('x', 'y'))));
        await sync(B);
        const conflict = (await status(B)).conflicts.find(item => item.path === 'worlds/big.json');
        expect(conflict).toBeTruthy();
        const diffRoute = `/conflicts/diff?backendId=${encodeURIComponent(conflict.backendId)}&path=${encodeURIComponent(conflict.path)}&ours=${conflict.ours ?? ''}&theirs=${conflict.theirs ?? ''}`;
        const diff = await B.call('GET', diffRoute);
        expect(diff.status).toBe(200);
        expect(JSON.stringify(diff.body).length).toBeLessThan(10_000);
        const content = (function find(nodes) {
            for (const node of nodes ?? []) {
                if (node.label === 'Content') return node;
                const found = find(node.children);
                if (found) return found;
            }
            return null;
        })(diff.body.sections);
        const value = await B.call('GET', `/conflicts/value?backendId=${encodeURIComponent(conflict.backendId)}&path=${encodeURIComponent(conflict.path)}&ours=${conflict.ours ?? ''}&theirs=${conflict.theirs ?? ''}&nodeId=${content.id}&offset=0`);
        expect(value.status).toBe(200);
        expect(value.body).toMatchObject({ mode: 'cells', offset: 0, nextOffset: 4000 });
        expect(value.body.before.chars).toBe(1_000_000);
        expect(value.body.after.chars).toBe(1_000_000);
        expect(value.body.before.text).toHaveLength(4000);
        expect(value.body.after.text).toHaveLength(4000);
    });
});

describe.each(ENDPOINT_HARNESSES)('unsnapshotted live conflict state parity on $name', ({ mode }) => {
    let harness;
    beforeEach(async () => {
        harness = await makeEndpointHarness({ mode, mount: () => {} });
    });
    afterEach(async () => {
        await harness?.cleanup();
    });

    async function writeWorld(doc) {
        if (mode === 'fs') {
            const target = path.join(harness.dirs.worlds, 'Bridge.json');
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, JSON.stringify(doc, null, 4));
            return;
        }
        await getStorageEngine().withTransaction(harness.handle, tx => writeSqlRecordValue(tx, harness.handle, { kind: 'world', name: 'Bridge' }, doc));
    }

    test('readPendingState, readConflictBlobBytes, and applyConflictChoices track live state without prior snapshot', async () => {
        const engine = getStorageEngine();
        await writeWorld({ entries: { 0: { uid: 1, content: 'KEPT_INITIAL' } } });
        const r1 = {
            userRoot: harness.dirs.root,
            handle: harness.handle,
            directories: harness.dirs,
            backendId: 'r1',
            categories: ['worlds'],
            engine,
        };
        let keptOid;
        await commitLocalEdit(r1, async ({ gitdir, files }) => {
            keptOid = files.get('worlds/Bridge.json').oid;
            const theirsOid = await git.writeBlob({ fs: atomicFs, gitdir, blob: Buffer.from(JSON.stringify({ entries: { 0: { uid: 1, content: 'THEIRS' } } }, null, 4)) });
            const records = {
                'worlds/Bridge.json': {
                    kept: keptOid,
                    ours: keptOid,
                    theirs: theirsOid,
                    oursDevice: 'A',
                    theirsDevice: 'B',
                    mergeParents: [],
                    createdAt: '2026-12-01T00:00:00.000Z',
                },
            };
            const next = new Map(files);
            next.set(CONFLICTS_PATH, { oid: await git.writeBlob({ fs: atomicFs, gitdir, blob: serializeEntries(records) }), mode: '100644' });
            return { files: next, message: 'seed conflict' };
        });

        const map = new Map([['r1', r1]]);
        const clean = await readPendingState(map);
        expect(clean.conflicts[0]).toMatchObject({ current: keptOid, stale: false });

        const liveDoc = { entries: { 0: { uid: 1, content: 'LIVE_EDITED_WITHOUT_SNAPSHOT' } } };
        await writeWorld(liveDoc);
        const liveText = JSON.stringify(liveDoc, null, 4);
        const liveOid = oid(liveText);

        const dirty = await readPendingState(map);
        expect(dirty.conflicts[0]).toMatchObject({ current: liveOid, stale: true, currentVersions: { r1: liveOid } });

        const { gitDir } = getShadowPaths({ userRoot: harness.dirs.root, peerId: 'r1' });
        const blobBytes = await readConflictBlobBytes({ ctx: r1, gitdir: gitDir, oid: liveOid, relPath: 'worlds/Bridge.json' });
        expect(blobBytes.toString('utf8')).toBe(liveText);

        const resolved = await applyConflictChoices(map, [reviewedChoice(dirty.conflicts[0], 'current')]);
        expect(resolved).toEqual([{ path: 'worlds/Bridge.json', backends: ['r1'], committedBackends: ['r1'], applied: true }]);
        expect((await readPendingState(map)).conflicts).toEqual([]);
    });
});
