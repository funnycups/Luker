import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import git from 'isomorphic-git';
import { ensureShadowRepo } from '../../src/sync/shadow.js';
import {
    readObjectForWire,
    writeObjectFromWire,
    writeObjectFromWireStream,
    fetchMissingObjects,
    hasObjectLocally,
    childOidsOfWireObject,
    listObjectsChildrenFirst,
    hasCompleteClosure,
} from '../../src/sync/objects.js';
import { readCommitFiles } from '../../src/sync/pipeline/git-tree.js';
import { atomicFs } from '../../src/sync/pipeline/atomic-fs.js';
import { commitFiles, writeBlob, writeRawTree } from './_lib/commits.js';

describe('object wire transfer', () => {
    let aRoot, bRoot;

    beforeEach(() => {
        aRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sync-obj-a-'));
        bRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sync-obj-b-'));
    });
    afterEach(() => {
        fs.rmSync(aRoot, { recursive: true, force: true });
        fs.rmSync(bRoot, { recursive: true, force: true });
    });

    test('round-trips a blob from A to B via readObjectForWire / writeObjectFromWire', async () => {
        const a = await ensureShadowRepo({ userRoot: aRoot, peerId: 'p' });
        const b = await ensureShadowRepo({ userRoot: bRoot, peerId: 'p' });

        fs.writeFileSync(path.join(a.workdir, 'file.txt'), 'hello world');
        await git.add({ fs, dir: a.workdir, gitdir: a.gitDir, filepath: 'file.txt' });
        const oid = await git.commit({
            fs, dir: a.workdir, gitdir: a.gitDir,
            message: 'a',
            author: { name: 't', email: 't@t' },
        });

        // Pull the commit blob from A; the commit object references a tree which references the blob.
        const commitObj = await readObjectForWire({ dir: a.workdir, gitdir: a.gitDir, oid });
        await writeObjectFromWire({ dir: b.workdir, gitdir: b.gitDir, ...commitObj });

        const commitB = await git.readObject({ fs, dir: b.workdir, gitdir: b.gitDir, oid });
        expect(commitB.type).toBe('commit');
        expect(commitB.object.message).toBe('a\n');
    });

    test('fetchMissingObjects walks the graph and pulls only missing objects', async () => {
        const a = await ensureShadowRepo({ userRoot: aRoot, peerId: 'p' });
        const b = await ensureShadowRepo({ userRoot: bRoot, peerId: 'p' });

        fs.writeFileSync(path.join(a.workdir, 'f1.txt'), '1');
        fs.writeFileSync(path.join(a.workdir, 'f2.txt'), '2');
        await git.add({ fs, dir: a.workdir, gitdir: a.gitDir, filepath: 'f1.txt' });
        await git.add({ fs, dir: a.workdir, gitdir: a.gitDir, filepath: 'f2.txt' });
        const commitOid = await git.commit({
            fs, dir: a.workdir, gitdir: a.gitDir,
            message: 'a',
            author: { name: 't', email: 't@t' },
        });

        const fetchedOids = new Set();
        async function fetchObject(oid) {
            fetchedOids.add(oid);
            return readObjectForWire({ dir: a.workdir, gitdir: a.gitDir, oid });
        }

        const writtenOids = await fetchMissingObjects({
            dir: b.workdir,
            gitdir: b.gitDir,
            headOid: commitOid,
            fetchObject,
        });

        expect(writtenOids).toContain(commitOid);
        // We should have fetched commit + tree + 2 blobs.
        expect(fetchedOids.size).toBe(4);

        // Running it again should fetch nothing (everything is local now).
        fetchedOids.clear();
        await fetchMissingObjects({ dir: b.workdir, gitdir: b.gitDir, headOid: commitOid, fetchObject });
        expect(fetchedOids.size).toBe(0);
    });

    test('hasObjectLocally returns true for present, false for absent', async () => {
        const a = await ensureShadowRepo({ userRoot: aRoot, peerId: 'p' });
        fs.writeFileSync(path.join(a.workdir, 'f.txt'), 'x');
        await git.add({ fs, dir: a.workdir, gitdir: a.gitDir, filepath: 'f.txt' });
        const oid = await git.commit({
            fs, dir: a.workdir, gitdir: a.gitDir,
            message: 'a',
            author: { name: 't', email: 't@t' },
        });
        expect(await hasObjectLocally({ dir: a.workdir, gitdir: a.gitDir, oid })).toBe(true);
        expect(await hasObjectLocally({ dir: a.workdir, gitdir: a.gitDir, oid: '0'.repeat(40) })).toBe(false);
    });

    test('fetchMissingObjects rejects when the responder returns bytes that hash to a different oid', async () => {
        const a = await ensureShadowRepo({ userRoot: aRoot, peerId: 'p' });
        const b = await ensureShadowRepo({ userRoot: bRoot, peerId: 'p' });

        // Make a real commit in A so we have a real oid to ask for.
        fs.writeFileSync(path.join(a.workdir, 'requested.txt'), 'REQUESTED_CONTENT');
        await git.add({ fs, dir: a.workdir, gitdir: a.gitDir, filepath: 'requested.txt' });
        const requestedOid = await git.commit({
            fs, dir: a.workdir, gitdir: a.gitDir,
            message: 'requested', author: { name: 't', email: 't@t' },
        });

        // Make a DIFFERENT commit; we'll use its body to lie.
        fs.writeFileSync(path.join(a.workdir, 'other.txt'), 'OTHER_CONTENT');
        await git.add({ fs, dir: a.workdir, gitdir: a.gitDir, filepath: 'other.txt' });
        const otherOid = await git.commit({
            fs, dir: a.workdir, gitdir: a.gitDir,
            message: 'other', author: { name: 't', email: 't@t' },
        });

        // Hostile responder: when asked for ANY oid, returns the 'other' object body
        // but with the requested oid claimed in the wire envelope.
        const otherObj = await readObjectForWire({ dir: a.workdir, gitdir: a.gitDir, oid: otherOid });
        async function hostileFetch(askedOid) {
            return { oid: askedOid, type: otherObj.type, body: otherObj.body };
        }

        // The walker should reject when the bytes hash to otherOid but askedOid was requested.
        await expect(fetchMissingObjects({
            dir: b.workdir,
            gitdir: b.gitDir,
            headOid: requestedOid,
            fetchObject: hostileFetch,
        })).rejects.toThrow(/oid mismatch/);
    });

    test('writeObjectFromWireStream lands a blob from a Readable and the oid is reachable', async () => {
        // Real shadow repo on B; synthesize an object on A so we have a known
        // canonical oid to claim. Stream A's body through B's streaming
        // receiver, then read the just-written object out of B's ODB and
        // assert byte equality plus correct type — exercises the full
        // pipe → tmp file → git.writeObject → oid-check happy path that the
        // HTTP route uses in production.
        const a = await ensureShadowRepo({ userRoot: aRoot, peerId: 'p' });
        const b = await ensureShadowRepo({ userRoot: bRoot, peerId: 'p' });

        const payload = Buffer.from('stream-me-without-buffering', 'utf8');
        const oid = await git.writeObject({
            fs, dir: a.workdir, gitdir: a.gitDir,
            type: 'blob', object: payload, format: 'content',
        });

        await writeObjectFromWireStream({
            dir: b.workdir,
            gitdir: b.gitDir,
            oid,
            type: 'blob',
            stream: Readable.from([payload]),
        });

        const round = await git.readObject({ fs, dir: b.workdir, gitdir: b.gitDir, oid, format: 'content' });
        expect(round.type).toBe('blob');
        expect(Buffer.from(round.object).equals(payload)).toBe(true);

        // The tmp file under <gitdir>/objects/incoming/ should be unlinked
        // on the success path — leaving it would leak after every receive.
        const incoming = path.join(b.gitDir, 'objects', 'incoming');
        const leftover = fs.existsSync(incoming) ? fs.readdirSync(incoming) : [];
        expect(leftover).toEqual([]);
    });

    test('writeObjectFromWireStream rejects when the streamed bytes hash to a different oid', async () => {
        // Hostile/buggy sender: claims an oid that the bytes don't compute to.
        // The receiver's post-write oid comparison must catch this and the
        // tmp file must still be cleaned up so a failed receive can't fill
        // <gitdir>/objects/incoming/ with abandoned bodies.
        const b = await ensureShadowRepo({ userRoot: bRoot, peerId: 'p' });

        const claimedOid = '0'.repeat(40);
        const payload = Buffer.from('mismatched-payload', 'utf8');

        await expect(writeObjectFromWireStream({
            dir: b.workdir,
            gitdir: b.gitDir,
            oid: claimedOid,
            type: 'blob',
            stream: Readable.from([payload]),
        })).rejects.toThrow(/oid mismatch/);

        const incoming = path.join(b.gitDir, 'objects', 'incoming');
        const leftover = fs.existsSync(incoming) ? fs.readdirSync(incoming) : [];
        expect(leftover).toEqual([]);
    });

    test('writeObjectFromWireStream cleans up the tmp file when the stream errors mid-pipe', async () => {
        // Real-world failure mode: client connection dies after a few
        // chunks. The pipeline rejects, writeObjectFromWireStream's
        // finally block must unlink the partial tmp file so a chain of
        // failed receives doesn't fill <gitdir>/objects/incoming/.
        const b = await ensureShadowRepo({ userRoot: bRoot, peerId: 'p' });

        const failingStream = Readable.from((async function* () {
            yield Buffer.from('chunk-1-', 'utf8');
            yield Buffer.from('chunk-2-', 'utf8');
            throw new Error('synthetic mid-stream failure');
        })());

        await expect(writeObjectFromWireStream({
            dir: b.workdir,
            gitdir: b.gitDir,
            oid: '0'.repeat(40),
            type: 'blob',
            stream: failingStream,
        })).rejects.toThrow(/synthetic mid-stream failure/);

        // Tmp file under incoming/ MUST be gone — the function's try/finally
        // is the only thing keeping a hostile peer streaming gigabytes and
        // disconnecting from filling the receiver's disk.
        const incoming = path.join(b.gitDir, 'objects', 'incoming');
        const leftover = fs.existsSync(incoming) ? fs.readdirSync(incoming) : [];
        expect(leftover).toEqual([]);
    });

    test('writeObjectFromWireStream streams a multi-MB blob into a valid loose git object without fs.promises.readFile and is idempotent', async () => {
        const b = await ensureShadowRepo({ userRoot: bRoot, peerId: 'p' });
        const chunkCount = 32;
        const chunkSize = 512 * 1024; // 16 MiB total
        const totalSize = chunkCount * chunkSize;
        const chunk = Buffer.alloc(chunkSize, 0x5A);

        const hash = crypto.createHash('sha1');
        hash.update(`blob ${totalSize}\0`);
        for (let i = 0; i < chunkCount; i++) hash.update(chunk);
        const expectedOid = hash.digest('hex');

        const makeChunkStream = () => Readable.from((async function* () {
            for (let i = 0; i < chunkCount; i++) yield chunk;
        })());

        await writeObjectFromWireStream({
            dir: b.workdir,
            gitdir: b.gitDir,
            oid: expectedOid,
            type: 'blob',
            stream: makeChunkStream(),
        });
        // Idempotent re-receive of an already-present oid must succeed and leave no temps.
        await writeObjectFromWireStream({
            dir: b.workdir,
            gitdir: b.gitDir,
            oid: expectedOid,
            type: 'blob',
            stream: makeChunkStream(),
        });

        const round = await git.readObject({ fs, dir: b.workdir, gitdir: b.gitDir, oid: expectedOid, format: 'content' });
        expect(round.type).toBe('blob');
        expect(round.object.length).toBe(totalSize);
        expect(round.object[0]).toBe(0x5A);
        expect(round.object[totalSize - 1]).toBe(0x5A);

        const incoming = path.join(b.gitDir, 'objects', 'incoming');
        const leftover = fs.existsSync(incoming) ? fs.readdirSync(incoming) : [];
        expect(leftover).toEqual([]);
    });

    test('writeObjectFromWireStream rejects malformed tree objects streamed from disk and cleans up temp files', async () => {
        const b = await ensureShadowRepo({ userRoot: bRoot, peerId: 'p' });
        const malformedTree = Buffer.from('100644\0' + 'a'.repeat(20));
        const malformedOid = crypto.createHash('sha1').update(`tree ${malformedTree.length}\0`).update(malformedTree).digest('hex');

        await expect(writeObjectFromWireStream({
            dir: b.workdir,
            gitdir: b.gitDir,
            oid: malformedOid,
            type: 'tree',
            stream: Readable.from([malformedTree]),
        })).rejects.toThrow(/malformed tree object/);

        expect(await hasObjectLocally({ dir: b.workdir, gitdir: b.gitDir, oid: malformedOid })).toBe(false);
        const incoming = path.join(b.gitDir, 'objects', 'incoming');
        const leftover = fs.existsSync(incoming) ? fs.readdirSync(incoming) : [];
        expect(leftover).toEqual([]);
    });
});

async function closureIsPresent(shadow, oid) {
    const stack = [oid];
    const seen = new Set();
    while (stack.length > 0) {
        const next = stack.pop();
        if (seen.has(next)) continue;
        seen.add(next);
        if (!(await hasObjectLocally({ dir: shadow.workdir, gitdir: shadow.gitDir, oid: next }))) return false;
        const obj = await readObjectForWire({ dir: shadow.workdir, gitdir: shadow.gitDir, oid: next });
        stack.push(...childOidsOfWireObject(obj.type, obj.body));
    }
    return true;
}

describe('children-first object transfer & closure checks', () => {
    let tmp;
    let source;
    let head;
    let roots;
    beforeEach(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-closure-'));
        roots = 0;
        source = await ensureShadowRepo({ userRoot: path.join(tmp, 'source'), peerId: 'p' });
        const c1 = await commitFiles(source.gitDir, { 'characters/a.png': 'A', 'worlds/w.json': '{}' });
        const c2 = await commitFiles(source.gitDir, { 'characters/a.png': 'A2', 'characters/sub/b.png': 'B', 'worlds/w.json': '{}' }, [c1]);
        head = await commitFiles(source.gitDir, { 'characters/a.png': 'A3', 'characters/sub/b.png': 'B', 'chats/x/c.jsonl': '{}' }, [c2]);
    });
    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const freshTarget = () => ensureShadowRepo({ userRoot: path.join(tmp, `target-${roots++}`), peerId: 'p' });
    const fromSource = oid => readObjectForWire({ dir: source.workdir, gitdir: source.gitDir, oid });

    test('childOidsOfWireObject parses commits/trees and rejects malformed tree entries', async () => {
        const commit = await fromSource(head);
        const children = childOidsOfWireObject(commit.type, commit.body);
        expect(children).toHaveLength(2);
        const tree = await fromSource(children[0]);
        expect(tree.type).toBe('tree');
        expect(childOidsOfWireObject(tree.type, tree.body)).toHaveLength(2);
        expect(childOidsOfWireObject('blob', Buffer.from('x'))).toEqual([]);

        const oid = Buffer.alloc(20, 1);
        const malformed = Buffer.concat([Buffer.from('100644\0'), oid, Buffer.from('100644 x\0'), oid]);
        expect(() => childOidsOfWireObject('tree', malformed)).toThrow('malformed tree object');
    });

    test('listObjectsChildrenFirst and fetchMissingObjects write children before parents', async () => {
        const order = await listObjectsChildrenFirst({ dir: source.workdir, gitdir: source.gitDir, headOid: head, skip: new Set() });
        const position = new Map(order.map((oid, index) => [oid, index]));
        expect(new Set(order).size).toBe(order.length);
        for (const oid of order) {
            const obj = await fromSource(oid);
            for (const child of childOidsOfWireObject(obj.type, obj.body)) expect(position.get(child)).toBeLessThan(position.get(oid));
        }
        expect(order[order.length - 1]).toBe(head);

        const target = await freshTarget();
        const written = await fetchMissingObjects({ dir: target.workdir, gitdir: target.gitDir, headOid: head, fetchObject: fromSource });
        const writtenPos = new Map(written.map((oid, index) => [oid, index]));
        for (const oid of written) {
            const obj = await fromSource(oid);
            for (const child of childOidsOfWireObject(obj.type, obj.body)) expect(writtenPos.get(child)).toBeLessThan(writtenPos.get(oid));
        }
    });

    test('interrupted fetch never leaves an object without its closure and resumes cleanly', async () => {
        const all = await listObjectsChildrenFirst({ dir: source.workdir, gitdir: source.gitDir, headOid: head, skip: new Set() });
        for (let failAt = 0; failAt < all.length; failAt++) {
            const target = await freshTarget();
            let calls = 0;
            const flaky = async (oid) => {
                if (calls++ === failAt) throw new Error('transport dropped');
                return fromSource(oid);
            };
            await expect(fetchMissingObjects({ dir: target.workdir, gitdir: target.gitDir, headOid: head, fetchObject: flaky })).rejects.toThrow('transport dropped');
            const incomplete = [];
            for (const oid of all) {
                if (await hasObjectLocally({ dir: target.workdir, gitdir: target.gitDir, oid }) && !(await closureIsPresent(target, oid))) incomplete.push(oid);
            }
            expect(incomplete).toEqual([]);
            await fetchMissingObjects({ dir: target.workdir, gitdir: target.gitDir, headOid: head, fetchObject: fromSource });
            expect(await closureIsPresent(target, head)).toBe(true);
        }
    }, 60_000);

    test('hasCompleteClosure scans an unscanned repository before answering', async () => {
        const target = await freshTarget();
        const gitdir = target.gitDir;
        const blob = await git.writeBlob({ fs: atomicFs, gitdir, blob: Buffer.from('x') });
        const tree = await git.writeTree({ fs: atomicFs, gitdir, tree: [{ mode: '100644', path: 'x', oid: blob, type: 'blob' }] });
        const parentFirst = await git.writeObject({
            fs: atomicFs, gitdir, type: 'commit', format: 'content',
            object: Buffer.from(`tree ${'f'.repeat(40)}\nauthor t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nm\n`),
        });
        const complete = await git.commit({ fs: atomicFs, gitdir, message: 'm', author: { name: 't', email: 't@t' }, tree, noUpdateBranch: true });
        expect(await hasCompleteClosure({ dir: gitdir, gitdir, oid: parentFirst })).toBe(false);
        expect(await hasCompleteClosure({ dir: gitdir, gitdir, oid: complete })).toBe(true);
        expect(await hasCompleteClosure({ dir: gitdir, gitdir, oid: 'e'.repeat(40) })).toBe(false);
    });
});

describe('legacy closure repair & loose object scan', () => {
    let tmp;
    let source;
    let target;
    let c1;
    let head;
    const fromSource = oid => readObjectForWire({ dir: source.workdir, gitdir: source.gitDir, oid });
    const copyToTarget = async (oid) => {
        const obj = await fromSource(oid);
        await writeObjectFromWire({ dir: target.workdir, gitdir: target.gitDir, oid, type: obj.type, body: obj.body });
        return obj;
    };
    const has = oid => hasObjectLocally({ dir: target.workdir, gitdir: target.gitDir, oid });
    const fetchHead = (fetchObject = fromSource) => fetchMissingObjects({ dir: target.workdir, gitdir: target.gitDir, headOid: head, fetchObject });
    const isMarkedSuspect = oid => fs.existsSync(path.join(target.gitDir, 'luker-closure', 'suspect', oid));

    beforeEach(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-legacy-closure-'));
        source = await ensureShadowRepo({ userRoot: path.join(tmp, 'source'), peerId: 'p' });
        target = await ensureShadowRepo({ userRoot: path.join(tmp, 'target'), peerId: 'p' });
        c1 = await commitFiles(source.gitDir, { 'characters/a.png': 'A', 'worlds/w.json': '{}' });
        head = await commitFiles(source.gitDir, { 'characters/a.png': 'A2', 'worlds/w.json': '{}' }, [c1]);
    });
    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    test('repairs missing tree on head commit, missing parent tree, streamed incomplete commit, and skips complete history', async () => {
        const commit = await copyToTarget(head);
        const [treeOid] = childOidsOfWireObject(commit.type, commit.body);
        expect(await has(treeOid)).toBe(false);
        await fetchHead();
        expect(await has(treeOid)).toBe(true);
        expect(await closureIsPresent(target, head)).toBe(true);
        expect([...(await readCommitFiles({ gitdir: target.gitDir, commitOid: head })).keys()].sort())
            .toEqual(['characters/a.png', 'worlds/w.json']);

        const requested = [];
        expect(await fetchHead(async (oid) => { requested.push(oid); return fromSource(oid); })).toEqual([]);
        expect(requested).toEqual([]);
    });

    test('repairs a complete head whose parent lacks its tree', async () => {
        const headObj = await fromSource(head);
        const [headTree] = childOidsOfWireObject(headObj.type, headObj.body);
        const order = [];
        const walk = async (oid) => {
            const obj = await fromSource(oid);
            for (const child of childOidsOfWireObject(obj.type, obj.body)) await walk(child);
            order.push(oid);
        };
        await walk(headTree);
        for (const oid of order) await copyToTarget(oid);
        await copyToTarget(c1);
        await copyToTarget(head);

        await fetchHead();
        expect(await closureIsPresent(target, head)).toBe(true);
        expect((await readCommitFiles({ gitdir: target.gitDir, commitOid: c1 })).size).toBe(2);
    });

    test('repairs a commit received via wire stream without its tree after initial fetch', async () => {
        await fetchMissingObjects({ dir: target.workdir, gitdir: target.gitDir, headOid: c1, fetchObject: fromSource });
        const commit = await fromSource(head);
        await writeObjectFromWireStream({ dir: target.workdir, gitdir: target.gitDir, oid: head, type: commit.type, stream: Readable.from([commit.body]) });

        await fetchHead();
        expect(await closureIsPresent(target, head)).toBe(true);
    });

    test('scans large root trees missing a blob and tolerates corrupt loose objects', async () => {
        const entries = await Promise.all(Array.from({ length: 300 }, async (_, i) => {
            const content = `entry ${i}`;
            const oid = await writeBlob(source.gitDir, content);
            if (i !== 150) await writeBlob(target.gitDir, content);
            return { mode: '100644', name: `file-${String(i).padStart(3, '0')}.json`, oid };
        }));
        const treeOid = await writeRawTree(source.gitDir, entries);
        expect(await writeRawTree(target.gitDir, entries)).toBe(treeOid);

        await fetchMissingObjects({ dir: target.workdir, gitdir: target.gitDir, headOid: treeOid, fetchObject: fromSource });
        expect(await has(entries[150].oid)).toBe(true);
        expect(isMarkedSuspect(treeOid)).toBe(false);

        const freshTarget = await ensureShadowRepo({ userRoot: path.join(tmp, 'target-corrupt'), peerId: 'p' });
        const corrupt = 'ab'.padEnd(40, '0');
        fs.mkdirSync(path.join(freshTarget.gitDir, 'objects', 'ab'), { recursive: true });
        fs.writeFileSync(path.join(freshTarget.gitDir, 'objects', 'ab', corrupt.slice(2)), 'not a zlib stream');
        const commit = await fromSource(head);
        await git.writeObject({ fs: atomicFs, gitdir: freshTarget.gitDir, type: 'commit', object: commit.body, format: 'content' });

        await fetchMissingObjects({ dir: freshTarget.workdir, gitdir: freshTarget.gitDir, headOid: head, fetchObject: fromSource });
        expect(fs.existsSync(path.join(freshTarget.gitDir, 'luker-closure', 'scanned'))).toBe(true);
        expect(fs.existsSync(path.join(freshTarget.gitDir, 'luker-closure', 'suspect', corrupt))).toBe(true);
        expect((await readCommitFiles({ gitdir: freshTarget.gitDir, commitOid: head })).size).toBe(2);
    });
});
