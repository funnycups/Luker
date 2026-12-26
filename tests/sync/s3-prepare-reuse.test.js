import { afterEach, beforeEach, expect, test } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import { S3Backend } from '../../src/sync/backends/s3/backend.js';
import { ensureShadowRepo } from '../../src/sync/shadow.js';
import { buildPackFixture, objectOid } from './_lib/s3-pack-fixtures.js';

const id = 's3-one';
const originalRead = fs.readFile;
let root, paths, packdir, packReads;

/** Every scheduler operation creates its own backend instance. */
function prepare(options) {
    const lease = { assertAlive: async () => {}, withLocal: async fn => fn() };
    const s3 = {
        endpoint: 'http://127.0.0.1:9', region: 'us-east-1', bucket: 'fixture', prefix: '', forcePathStyle: true,
        accessKeyId: 'fixture', secretAccessKey: 'fixture', keyId: 'a'.repeat(16), derivedKey: Buffer.alloc(32).toString('base64'),
    };
    return new S3Backend({ id, owner: { userRoot: root }, entry: { s3 }, lease }).prepareLocal(options);
}

async function installHistory(text) {
    const body = Buffer.from(text);
    const treeBody = Buffer.concat([Buffer.from('100644 file\0'), Buffer.from(objectOid('blob', body), 'hex')]);
    const commitBody = Buffer.from(`tree ${objectOid('tree', treeBody)}\nauthor Fixture <fixture@example.org> 1 +0000\ncommitter Fixture <fixture@example.org> 1 +0000\n\n${text}\n`);
    const { pack, index } = await buildPackFixture({ objects: [{ body }, { type: 'tree', body: treeBody }, { type: 'commit', body: commitBody }] });
    const name = `pack-${pack.subarray(-20).toString('hex')}`;
    await fs.writeFile(path.join(packdir, `${name}.pack`), pack);
    await fs.writeFile(path.join(packdir, `${name}.idx`), index);
    return objectOid('commit', commitBody);
}

const setMain = value => git.writeRef({ fs: { promises: fs }, gitdir: paths.gitDir, ref: 'refs/heads/main', value, force: true });

async function countPackReads(options) {
    packReads = 0;
    await prepare(options);
    return packReads;
}

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 's3-prepare-reuse-'));
    paths = await ensureShadowRepo({ userRoot: root, peerId: id });
    packdir = path.join(paths.gitDir, 'objects', 'pack');
    await fs.mkdir(packdir, { recursive: true });
    await setMain(await installHistory('first'));
    fs.readFile = (file, ...args) => {
        if (String(file).endsWith('.pack')) packReads++;
        return originalRead(file, ...args);
    };
});
afterEach(async () => {
    fs.readFile = originalRead;
    await fs.rm(root, { recursive: true, force: true });
});

test('reads reuse the verification of an unchanged store', async () => {
    expect(await countPackReads({ reuseVerified: true })).toBeGreaterThan(0);
    expect(await countPackReads({ reuseVerified: true })).toBe(0);
});

test('a full preparation is never skipped, and later reads reuse it', async () => {
    expect(await countPackReads()).toBeGreaterThan(0);
    expect(await countPackReads()).toBeGreaterThan(0);
    expect(await countPackReads({ reuseVerified: true })).toBe(0);
});

test('a changed pack inventory or ref is verified again', async () => {
    await prepare();
    const second = await installHistory('second');
    expect(await countPackReads({ reuseVerified: true })).toBeGreaterThan(0);
    expect(await countPackReads({ reuseVerified: true })).toBe(0);
    await setMain(second);
    expect(await countPackReads({ reuseVerified: true })).toBeGreaterThan(0);
});

test('an artifact corrupted after verification is quarantined by the next read', async () => {
    await prepare();
    const name = `pack-${'e'.repeat(40)}.idx`;
    await fs.writeFile(path.join(packdir, name), 'corrupt');
    await prepare({ reuseVerified: true });
    expect(await fs.readdir(packdir)).not.toContain(name);
    expect((await fs.readdir(paths.peerDir)).some(entry => entry.startsWith('.s3-invalid-'))).toBe(true);
});
