import { describe, expect, test } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import zlib from 'node:zlib';
import { hasCompleteClosure } from '../../src/sync/objects.js';
import { ensureShadowRepo, getShadowPaths } from '../../src/sync/shadow.js';
import { prepareLocalPackStore, readIndexedPacks } from '../../src/sync/backends/s3/packs.js';
import { inspectPack, readPackObjectAtOffset, validatePackIndex } from '../../src/sync/backends/s3/pack-integrity.js';
import { buildPackFixture, entryHeader, rawPack, refDelta, objectOid, seal, highBitPackSignature, hash } from './_lib/s3-pack-fixtures.js';

test('pre-snapshot preparation quarantines a high-bit signature pair with valid checksums and removes its ledger record', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 's3-signature-'));
    try {
        const paths = await ensureShadowRepo({ userRoot: root, peerId: 's3-one' });
        const fixture = highBitPackSignature(await buildPackFixture({ objects: [{ body: Buffer.from('signature') }] }));
        expect(hash(fixture.pack.subarray(0, -20))).toEqual(fixture.pack.subarray(-20));
        expect(hash(fixture.index.subarray(0, -20))).toEqual(fixture.index.subarray(-20));
        const filename = `pack-${fixture.pack.subarray(-20).toString('hex')}.pack`;
        const indexName = filename.replace('.pack', '.idx');
        const packdir = path.join(paths.gitDir, 'objects/pack');
        await fs.writeFile(path.join(packdir, filename), fixture.pack);
        await fs.writeFile(path.join(packdir, indexName), fixture.index);
        await fs.writeFile(path.join(paths.peerDir, 's3-packs.json'), JSON.stringify({ v: 1, packs: { ['a'.repeat(32)]: { filename, size: fixture.pack.length + 41 } } }));
        await prepareLocalPackStore({ paths, withLocal: fn => fn() });
        expect(await fs.readdir(packdir)).toEqual([]);
        expect((await readIndexedPacks(paths)).packs).toEqual({});
        const quarantine = (await fs.readdir(paths.peerDir)).find(name => name.startsWith('.s3-invalid-'));
        expect(await fs.readFile(path.join(paths.peerDir, quarantine, filename))).toEqual(fixture.pack);
        expect(await fs.readFile(path.join(paths.peerDir, quarantine, indexName))).toEqual(fixture.index);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('pre-snapshot preparation rejects a delta base whose loose header has high-bit bytes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 's3-loose-header-'));
    try {
        const paths = await ensureShadowRepo({ userRoot: root, peerId: 's3-one' });
        const body = Buffer.from('hello'), oid = objectOid('blob', body);
        const fixture = await buildPackFixture({ deltas: [refDelta(oid, Buffer.from([5, 6, 0x90, 5, 1, 33]))], externalObjects: [{ type: 'blob', body }] });
        const args = { fs: { promises: fs }, dir: paths.workdir, gitdir: paths.gitDir };
        await git.writeBlob({ ...args, blob: body });
        const header = Buffer.from('blob 5\0'); header[0] |= 128;
        await fs.writeFile(path.join(paths.gitDir, 'objects', oid.slice(0, 2), oid.slice(2)), zlib.deflateSync(Buffer.concat([header, body])));
        const filename = `pack-${fixture.pack.subarray(-20).toString('hex')}`;
        const packdir = path.join(paths.gitDir, 'objects/pack');
        await fs.writeFile(path.join(packdir, `${filename}.pack`), fixture.pack);
        await fs.writeFile(path.join(packdir, `${filename}.idx`), fixture.index);
        await prepareLocalPackStore({ paths, withLocal: fn => fn() });
        expect(await fs.readdir(packdir)).toEqual([]);
        expect((await fs.readdir(paths.peerDir)).some(name => name.startsWith('.s3-invalid-'))).toBe(true);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('verified closure rejects a blob root while legacy presence behavior remains', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's3-closure-'));
    try {
        await git.init({ fs: { promises: fs }, dir });
        const oid = await git.writeBlob({ fs: { promises: fs }, dir, blob: Buffer.from('root is not commit') });
        expect(await hasCompleteClosure({ dir, gitdir: path.join(dir, '.git'), oid })).toBe(true);
        expect(await hasCompleteClosure({ dir, gitdir: path.join(dir, '.git'), oid, verify: true })).toBe(false);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('pre-snapshot preparation quarantines an unrelated damaged index even with a loose duplicate', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 's3-store-'));
    try {
        const paths = await ensureShadowRepo({ userRoot: root, peerId: 's3-one' });
        const body = Buffer.from('duplicate');
        const fixture = await buildPackFixture({ objects: [{ body }] });
        await git.writeBlob({ fs: { promises: fs }, dir: paths.workdir, gitdir: paths.gitDir, blob: body });
        const filename = `pack-${fixture.pack.subarray(-20).toString('hex')}.pack`;
        const packdir = path.join(paths.gitDir, 'objects/pack');
        await fs.writeFile(path.join(packdir, filename), fixture.pack);
        const damaged = Buffer.from(fixture.index); damaged[damaged.length - 1] ^= 1;
        await fs.writeFile(path.join(packdir, filename.replace('.pack', '.idx')), damaged);
        await fs.writeFile(path.join(paths.peerDir, 's3-packs.json'), JSON.stringify({ v: 1, packs: { ['a'.repeat(32)]: { filename, size: 100 } } }));
        await prepareLocalPackStore({ paths, withLocal: fn => fn() });
        expect(await fs.readdir(packdir)).toEqual([]);
        expect(await readIndexedPacks(paths)).toEqual({ v: 1, packs: {} });
        expect((await fs.readdir(paths.peerDir)).some(name => name.startsWith('.s3-invalid-'))).toBe(true);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('unsafe ledger records are preserved as unreadable backup and never followed', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 's3-ledger-'));
    try {
        const paths = await ensureShadowRepo({ userRoot: root, peerId: 's3-one' });
        await fs.writeFile(path.join(paths.peerDir, 'sentinel'), 'keep');
        await fs.writeFile(path.join(paths.peerDir, 's3-packs.json'), '{"v":1,"packs":{"../escape":{"filename":"../sentinel","size":1}}}');
        expect(await readIndexedPacks(paths)).toEqual({ v: 1, packs: {} });
        expect(await fs.readFile(path.join(paths.peerDir, 'sentinel'), 'utf8')).toBe('keep');
        expect((await fs.readdir(paths.peerDir)).some(name => name.startsWith('s3-packs.json.unreadable-'))).toBe(true);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('verified closure hashes every requested object even after the legacy scan marker', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 's3-verify-'));
    try {
        const paths = await ensureShadowRepo({ userRoot: root, peerId: 's3-one' });
        const args = { fs: { promises: fs }, dir: paths.workdir, gitdir: paths.gitDir };
        const blob = await git.writeBlob({ ...args, blob: Buffer.from('original') });
        const tree = await git.writeTree({ ...args, tree: [{ mode: '100644', path: 'file', oid: blob, type: 'blob' }] });
        const commit = await git.commit({ ...args, tree, parent: [], message: 'fixture', author: { name: 'Fixture', email: 'fixture@example.org' } });
        const query = { dir: paths.workdir, gitdir: paths.gitDir, oid: commit };
        expect(await hasCompleteClosure(query)).toBe(true);
        expect(await hasCompleteClosure({ ...query, verify: true })).toBe(true);
        await fs.writeFile(path.join(paths.gitDir, 'objects', blob.slice(0, 2), blob.slice(2)), zlib.deflateSync(Buffer.from('blob 8\0replaced')));
        expect(await hasCompleteClosure({ ...query, verify: true })).toBe(false);
        expect(await hasCompleteClosure(query)).toBe(true);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('verified closure accepts a valid 130000-entry tree without a call-argument breadth limit', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 's3-wide-tree-'));
    try {
        const paths = await ensureShadowRepo({ userRoot: root, peerId: 's3-one' });
        const args = { fs: { promises: fs }, dir: paths.workdir, gitdir: paths.gitDir };
        const body = Buffer.from('shared valid child');
        const blob = await git.writeBlob({ ...args, blob: body });
        expect(blob).toBe(objectOid('blob', body));
        const entries = [];
        for (let i = 0; i < 130000; i++) {
            entries.push(Buffer.concat([Buffer.from(`100644 f${String(i).padStart(6, '0')}\0`), Buffer.from(blob, 'hex')]));
        }
        const treeBody = Buffer.concat(entries);
        expect(treeBody.length).toBe(4550000);
        const tree = await git.writeObject({ ...args, type: 'tree', object: treeBody, format: 'content' });
        expect(tree).toBe(objectOid('tree', treeBody));
        const commit = await git.commit({ ...args, tree, parent: [], message: 'wide tree fixture', author: { name: 'Fixture', email: 'fixture@example.org' } });
        const result = await git.readObject({ ...args, oid: commit, format: 'content' });
        expect(objectOid('commit', Buffer.from(result.object))).toBe(commit);
        expect(await hasCompleteClosure({ dir: paths.workdir, gitdir: paths.gitDir, oid: commit, verify: true })).toBe(true);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('pack preparation rejects unsafe ancestors before creating quarantine or following symlinks', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 's3-safe-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 's3-outside-'));
    try {
        const paths = await ensureShadowRepo({ userRoot: root, peerId: 's3-one' });
        await fs.rmdir(path.join(paths.gitDir, 'objects/pack'));
        await fs.symlink(outside, path.join(paths.gitDir, 'objects/pack'));
        await expect(prepareLocalPackStore({ paths, withLocal: fn => fn() })).rejects.toMatchObject({ code: 'UNSAFE_WORKDIR_PATH' });
        expect(await fs.readdir(outside)).toEqual([]);
    } finally { await fs.rm(root, { recursive: true, force: true }); await fs.rm(outside, { recursive: true, force: true }); }
});

test('pre-snapshot preparation accepts an uninitialized backend without creating unsafe directories', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 's3-new-'));
    try {
        const paths = getShadowPaths({ userRoot: root, peerId: 'new-backend' });
        await prepareLocalPackStore({ paths, withLocal: fn => fn() });
        expect(await fs.readdir(root)).toEqual([]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.each([false, true])('pre-snapshot preparation validates the main pack independently of redundant loose objects=%s', async redundant => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 's3-main-'));
    try {
        const paths = await ensureShadowRepo({ userRoot: root, peerId: 's3-one' });
        const args = { fs: { promises: fs }, dir: paths.workdir, gitdir: paths.gitDir };
        const blob = await git.writeBlob({ ...args, blob: Buffer.from('main data') });
        const tree = await git.writeTree({ ...args, tree: [{ mode: '100644', path: 'file', oid: blob, type: 'blob' }] });
        const commit = await git.commit({ ...args, tree, parent: [], message: 'fixture', author: { name: 'Fixture', email: 'fixture@example.org' } });
        const objects = [];
        for (const oid of [blob, tree, commit]) {
            const result = await git.readObject({ ...args, oid, format: 'content' });
            objects.push({ type: result.type, body: Buffer.from(result.object) });
            if (!redundant) await fs.unlink(path.join(paths.gitDir, 'objects', oid.slice(0, 2), oid.slice(2)));
        }
        const fixture = await buildPackFixture({ objects });
        const name = `pack-${fixture.pack.subarray(-20).toString('hex')}`;
        const damaged = Buffer.from(fixture.pack); damaged[damaged.length - 1] ^= 1;
        await fs.writeFile(path.join(paths.gitDir, 'objects/pack', `${name}.pack`), damaged);
        await fs.writeFile(path.join(paths.gitDir, 'objects/pack', `${name}.idx`), fixture.index);
        await prepareLocalPackStore({ paths, withLocal: fn => fn() });
        expect(await fs.readdir(path.join(paths.gitDir, 'objects/pack'))).toEqual([]);
        expect(await hasCompleteClosure({ dir: paths.workdir, gitdir: paths.gitDir, oid: commit, verify: true })).toBe(redundant);
        expect(await git.resolveRef({ ...args, ref: 'main' })).toBe(commit);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('pre-snapshot preparation resolves cross-pack REF_DELTA bases on demand without loose duplicates', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 's3-cross-pack-'));
    try {
        const paths = await ensureShadowRepo({ userRoot: root, peerId: 's3-one' });
        const baseBody = Buffer.from('hello');
        const baseOid = objectOid('blob', baseBody);
        const packA = await buildPackFixture({ objects: [{ body: baseBody }] });
        const packB = await buildPackFixture({
            deltas: [refDelta(baseOid, Buffer.from([5, 6, 0x90, 5, 1, 33]))],
            externalObjects: [{ type: 'blob', body: baseBody }],
        });
        const packdir = path.join(paths.gitDir, 'objects/pack');
        const nameA = `pack-${packA.pack.subarray(-20).toString('hex')}`;
        const nameB = `pack-${packB.pack.subarray(-20).toString('hex')}`;
        await fs.writeFile(path.join(packdir, `${nameA}.pack`), packA.pack);
        await fs.writeFile(path.join(packdir, `${nameA}.idx`), packA.index);
        await fs.writeFile(path.join(packdir, `${nameB}.pack`), packB.pack);
        await fs.writeFile(path.join(packdir, `${nameB}.idx`), packB.index);

        await prepareLocalPackStore({ paths, withLocal: fn => fn() });

        const installed = (await fs.readdir(packdir)).sort();
        expect(installed).toEqual([`${nameA}.idx`, `${nameA}.pack`, `${nameB}.idx`, `${nameB}.pack`].sort());
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

describe('S3 pack & IDX binary integrity validation', () => {
    const body = Buffer.from('hello');

    test('rejects high-bit PACK signature with valid recalculated pack and index checksums', async () => {
        const fixture = highBitPackSignature(await buildPackFixture({ objects: [{ body }] }));
        expect(hash(fixture.pack.subarray(0, -20))).toEqual(fixture.pack.subarray(-20));
        expect(hash(fixture.index.subarray(0, -20))).toEqual(fixture.index.subarray(-20));
        expect(fixture.index.subarray(-40, -20)).toEqual(fixture.pack.subarray(-20));
        await expect(inspectPack(fixture.pack)).rejects.toMatchObject({ code: 'S3_PACK_INVALID' });
    });

    test('independent inspection hashes objects, supports includeBodies:false, and validates swapped offsets', async () => {
        const fixture = await buildPackFixture({ objects: [{ body }, { body: Buffer.from('world') }] });
        const inspection = await inspectPack(fixture.pack);
        expect(inspection.objects.map(object => object.body.toString())).toEqual(['hello', 'world']);
        expect(inspection.objects[0].oid).toBe('b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0');
        expect(() => validatePackIndex({ ...fixture, inspection })).not.toThrow();

        const light = await inspectPack(fixture.pack, { includeBodies: false });
        expect(light.objects).toHaveLength(2);
        for (const object of light.objects) {
            expect(object.body).toBeUndefined();
            expect(object.oid).toMatch(/^[a-f0-9]{40}$/);
            expect(typeof object.offset).toBe('number');
        }
        expect(() => validatePackIndex({ ...fixture, inspection: light })).not.toThrow();

        const index = Buffer.from(fixture.index);
        const offsets = 8 + 1024 + 2 * 24;
        const a = index.readUInt32BE(offsets), b = index.readUInt32BE(offsets + 4);
        index.writeUInt32BE(b, offsets); index.writeUInt32BE(a, offsets + 4);
        const crc = offsets - 8;
        const c = index.readUInt32BE(crc), d = index.readUInt32BE(crc + 4);
        index.writeUInt32BE(d, crc); index.writeUInt32BE(c, crc + 4);
        expect(() => validatePackIndex({ pack: fixture.pack, index: seal(index.subarray(0, -20)), inspection })).toThrow();
    });

    test.each(['trailer', 'count', 'termination', 'length', 'zlib'])('rejects invalid PACK %s independently of indexPack', async kind => {
        let pack = rawPack([Buffer.concat([entryHeader(3, body.length), zlib.deflateSync(body)])]);
        if (kind === 'trailer') pack[pack.length - 1] ^= 1;
        if (kind === 'count') { const payload = Buffer.from(pack.subarray(0, -20)); payload.writeUInt32BE(2, 8); pack = seal(payload); }
        if (kind === 'termination') pack = seal(Buffer.concat([pack.subarray(0, -20), Buffer.from([0])]));
        if (kind === 'length') pack = rawPack([Buffer.concat([entryHeader(3, 6), zlib.deflateSync(body)])]);
        if (kind === 'zlib') pack = rawPack([Buffer.concat([entryHeader(3, 5), zlib.deflateSync(body).subarray(0, -1)])]);
        await expect(inspectPack(pack)).rejects.toMatchObject({ code: 'S3_PACK_INVALID' });
    });

    test('REF_DELTA, OFS_DELTA, forward chains, cycles, and readPackObjectAtOffset', async () => {
        const oid = objectOid('blob', body);
        const delta = Buffer.from([5, 6, 0x90, 5, 1, 33]);
        const same = rawPack([refDelta(oid, delta), Buffer.concat([entryHeader(3, 5), zlib.deflateSync(body)])]);
        expect((await inspectPack(same)).objects[0].body.toString()).toBe('hello!');
        const external = rawPack([refDelta(oid, delta)]);
        expect((await inspectPack(external, { readExternalObject: async requested => {
            expect(requested).toBe(oid); return { type: 'blob', body };
        } })).objects[0].body.toString()).toBe('hello!');
        await expect(inspectPack(external)).rejects.toMatchObject({ code: 'S3_PACK_INVALID' });
        await expect(inspectPack(external, { readExternalObject: async () => ({ type: 'tree', body }) })).rejects.toMatchObject({ code: 'S3_PACK_INVALID' });

        const base = Buffer.concat([entryHeader(3, 5), zlib.deflateSync(body)]);
        const entry = distance => Buffer.concat([entryHeader(6, delta.length), Buffer.from([distance]), zlib.deflateSync(delta)]);
        const ofsPack = rawPack([base, entry(base.length)]);
        expect((await inspectPack(ofsPack)).objects[1].body.toString()).toBe('hello!');
        await expect(inspectPack(rawPack([base, entry(base.length - 1)]))).rejects.toMatchObject({ code: 'S3_PACK_INVALID' });
        await expect(inspectPack(rawPack([base, entry(0)]))).rejects.toMatchObject({ code: 'S3_PACK_INVALID' });

        const other = objectOid('blob', Buffer.from('world'));
        const cyclic = rawPack([refDelta(other, Buffer.from([5, 5, 5, ...body])), refDelta(oid, Buffer.from([5, 5, 5, ...Buffer.from('world')]))]);
        await expect(inspectPack(cyclic)).rejects.toMatchObject({ code: 'S3_PACK_INVALID' });

        const intermediate = objectOid('blob', Buffer.from('hello!'));
        const chain = rawPack([
            refDelta(intermediate, Buffer.from([6, 7, 0x90, 6, 1, 33])),
            refDelta(oid, Buffer.from([5, 6, 0x90, 5, 1, 33])),
        ]);
        const chainRes = await inspectPack(chain, {
            readExternalObject: async requested => {
                if (requested !== oid) throw new Error('not installed');
                return { type: 'blob', body };
            },
        });
        expect(chainRes.objects.map(object => object.body.toString())).toEqual(['hello!!', 'hello!']);

        const ofsInspection = await inspectPack(ofsPack, { includeBodies: false });
        expect(await readPackObjectAtOffset(ofsPack, ofsInspection.objects[0].offset)).toEqual({ type: 'blob', body: Buffer.from('hello') });
        expect(await readPackObjectAtOffset(ofsPack, ofsInspection.objects[1].offset)).toEqual({ type: 'blob', body: Buffer.from('hello!') });

        const refInspection = await inspectPack(external, { includeBodies: false, readExternalObject: async () => ({ type: 'blob', body }) });
        expect(await readPackObjectAtOffset(external, refInspection.objects[0].offset, { readExternalObject: async () => ({ type: 'blob', body }) }))
            .toEqual({ type: 'blob', body: Buffer.from('hello!') });
    });

    test.each([[5, 1, 0], [5, 6, 0x91, 4, 5], [4, 5, 0x90, 5], [5, 6, 0x90, 5]].map(bytes => [bytes]))('rejects delta opcode/size violations %j', async bytes => {
        await expect(inspectPack(rawPack([refDelta(objectOid('blob', body), Buffer.from(bytes))]), {
            readExternalObject: async () => ({ type: 'blob', body }),
        })).rejects.toMatchObject({ code: 'S3_PACK_INVALID' });
    });

    test.each(['fanout', 'sort', 'crc', 'boundary', 'pack-sha', 'index-sha', 'count', 'extra', 'large-offset'])('IDX %s corruption is rejected', async kind => {
        const fixture = await buildPackFixture({ objects: [{ body }, { body: Buffer.from('world') }] });
        const inspection = await inspectPack(fixture.pack);
        let index = Buffer.from(fixture.index);
        if (kind === 'fanout') index.writeUInt32BE(1, 8);
        if (kind === 'sort') index.copy(index, 1032 + 20, 1032, 1032 + 20);
        if (kind === 'crc') index[1032 + 40] ^= 1;
        if (kind === 'boundary') index.writeUInt32BE(13, 1032 + 48);
        if (kind === 'pack-sha') index[index.length - 40] ^= 1;
        if (kind === 'count') index.writeUInt32BE(1, 1028);
        if (kind === 'large-offset') index.writeUInt32BE(0x80000000, 1032 + 48);
        if (kind === 'extra') index = Buffer.concat([index.subarray(0, -20), Buffer.alloc(8), index.subarray(-20)]);
        index = seal(index.subarray(0, -20));
        if (kind === 'index-sha') index[index.length - 1] ^= 1;
        let failure;
        try { validatePackIndex({ pack: fixture.pack, index, inspection }); } catch (error) { failure = error; }
        expect(failure?.code).toBe(kind === 'large-offset' ? 'S3_GIT_FORMAT_UNSUPPORTED' : 'S3_PACK_INVALID');
    });
});
