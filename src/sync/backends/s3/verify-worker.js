import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { parentPort } from 'node:worker_threads';
import git from 'isomorphic-git';
import writeFileAtomic from 'write-file-atomic';
import { assertConfinedPath } from '../../../storage/path-confinement.js';
import { syncError } from '../../errors.js';
import { childEntriesOfWireObject, listObjectsChildrenFirst, wireObjectOid } from '../../objects.js';
import { atomicFs } from '../../pipeline/atomic-fs.js';
import { decryptObject, encryptObject } from './crypto.js';
import { gitObjectOid, inspectPack, readPackObjectAtOffset, validatePackIndex } from './pack-integrity.js';

const FILENAME = /^pack-[a-f0-9]{40}\.pack$/;

/** Per-gitdir incremental verified object set, keyed by resolved gitDir. */
const closureCaches = new Map();

function failPack() {
    throw syncError('S3_PACK_INVALID', 'Invalid installed S3 pack');
}

function statSignature(stat) {
    return `${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}\0${stat.ino}`;
}

function assertSafePath(paths, target) {
    const boundary = path.resolve(paths.syncRoot, '..');
    if (path.dirname(path.resolve(paths.peerDir)) !== path.resolve(paths.syncRoot)
        || path.resolve(paths.gitDir) !== path.join(path.resolve(paths.peerDir), 'repo.git')
        || path.resolve(paths.workdir) !== path.join(path.resolve(paths.peerDir), 'workdir')) {
        failPack();
    }
    try {
        assertConfinedPath({ boundary, absolutePath: target });
    } catch (error) {
        if (error.code === 'SYNC_UNSAFE_LIVE_PATH') error.code = 'UNSAFE_WORKDIR_PATH';
        throw error;
    }
    const relative = path.relative(path.resolve(paths.peerDir), path.resolve(target));
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) failPack();
}

async function readSafeBytes(paths, file) {
    assertSafePath(paths, file);
    const stat = await fs.lstat(file);
    if (!stat.isFile()) failPack();
    return fs.readFile(file);
}

async function readLooseObject(paths, oid) {
    if (!/^[a-f0-9]{40}$/.test(oid)) failPack();
    const file = path.join(paths.gitDir, 'objects', oid.slice(0, 2), oid.slice(2));
    assertSafePath(paths, file);
    let stat;
    try {
        stat = await fs.lstat(file, { bigint: true });
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
    if (!stat.isFile()) failPack();
    const compressed = await fs.readFile(file);
    const inflated = zlib.inflateSync(compressed, { info: true });
    if (inflated.engine.bytesWritten !== compressed.length) failPack();
    const nul = inflated.buffer.indexOf(0);
    const match = /^(commit|tree|blob|tag) (0|[1-9][0-9]*)$/.exec(inflated.buffer.subarray(0, nul).toString('latin1'));
    if (nul < 0 || !match) failPack();
    const body = inflated.buffer.subarray(nul + 1);
    const type = match[1];
    if (String(body.length) !== match[2] || gitObjectOid(type, body) !== oid) failPack();
    return { type, body, statSig: statSignature(stat) };
}

function serializeError(error) {
    return {
        name: typeof error?.name === 'string' ? error.name : 'Error',
        message: typeof error?.message === 'string' ? error.message : String(error),
        code: typeof error?.code === 'string' ? error.code : undefined,
    };
}

async function handleInspectPacks({ paths, knownObjects, pendingPairs }) {
    const lookup = new Map();
    for (const [oid, packFile, offset] of knownObjects) {
        lookup.set(oid, { packFile, offset });
    }
    const pending = new Map(pendingPairs.map(pair => [pair.name, { ...pair, error: null }]));
    const verified = [];

    while (pending.size) {
        let progress = false;
        for (const [name, pair] of pending) {
            const externalPackDeps = new Set();
            const externalLooseDeps = new Map();
            async function readExternalObject(oid) {
                const location = lookup.get(oid);
                if (location) {
                    const basePack = await readSafeBytes(paths, location.packFile);
                    const object = await readPackObjectAtOffset(basePack, location.offset, { readExternalObject });
                    if (!object || gitObjectOid(object.type, object.body) !== oid) failPack();
                    externalPackDeps.add(path.basename(location.packFile));
                    return object;
                }
                const loose = await readLooseObject(paths, oid);
                if (!loose) failPack();
                externalLooseDeps.set(oid, loose.statSig);
                return { type: loose.type, body: loose.body };
            }
            try {
                // Stream one pack at a time so compressed pack bytes and inflated
                // object bodies from earlier packs are released immediately.
                const pack = await readSafeBytes(paths, pair.packFile);
                const index = await readSafeBytes(paths, pair.indexFile);
                const inspection = await inspectPack(pack, { readExternalObject, includeBodies: false });
                validatePackIndex({ pack, index, inspection, packChecksumVerified: true });
                const filename = path.basename(pair.packFile);
                if (!FILENAME.test(filename) || filename !== `pack-${inspection.checksum}.pack`) failPack();
                const objects = inspection.objects.map(object => [object.oid, object.offset]);
                for (const [oid, offset] of objects) {
                    lookup.set(oid, { packFile: pair.packFile, offset });
                }
                verified.push({
                    name: pair.name,
                    filename,
                    packFile: pair.packFile,
                    indexFile: pair.indexFile,
                    packStatSig: pair.packStatSig,
                    indexStatSig: pair.indexStatSig,
                    packSize: pack.length,
                    checksum: inspection.checksum,
                    objects,
                    externalPackDeps: [...externalPackDeps],
                    externalLooseDeps: [...externalLooseDeps.entries()],
                });
                pending.delete(name);
                progress = true;
            } catch (error) {
                pair.error = error;
            }
        }
        if (!progress) break;
    }

    const failed = [...pending.values()].map(pair => ({
        name: pair.name,
        indexFile: pair.indexFile,
        packFile: pair.packFile,
        error: serializeError(pair.error ?? syncError('S3_PACK_INVALID', 'Invalid installed S3 pack')),
    }));
    return { verified, failed };
}

async function handlePrepareIncomingPack({ paths, qRoot, incomingFile, relativeKey, key, keyId, context, knownObjects }) {
    const keyBuf = Buffer.from(key);
    const envelope = await readSafeBytes(paths, incomingFile);
    const pack = decryptObject({ key: keyBuf, keyId, context, domain: 'pack', relativeKey, envelope });
    const lookup = new Map();
    for (const [oid, packFile, offset] of knownObjects) {
        lookup.set(oid, { packFile, offset });
    }
    const bases = new Map();
    const externalPackDeps = new Set();
    const externalLooseDeps = new Map();

    async function readExternalObject(oid) {
        const location = lookup.get(oid);
        if (location) {
            const basePack = await readSafeBytes(paths, location.packFile);
            const object = await readPackObjectAtOffset(basePack, location.offset, { readExternalObject });
            if (!object || gitObjectOid(object.type, object.body) !== oid) failPack();
            externalPackDeps.add(path.basename(location.packFile));
            bases.set(oid, object);
            return object;
        }
        const loose = await readLooseObject(paths, oid);
        if (!loose) failPack();
        externalLooseDeps.set(oid, loose.statSig);
        const object = { type: loose.type, body: loose.body };
        bases.set(oid, object);
        return object;
    }

    const inspection = await inspectPack(pack, { includeBodies: false, readExternalObject });
    const qWorkdir = path.join(qRoot, 'workdir');
    const qGitdir = path.join(qRoot, 'repo.git');
    assertSafePath(paths, qWorkdir);
    assertSafePath(paths, qGitdir);
    await fs.mkdir(qWorkdir);
    await fs.mkdir(qGitdir);
    await git.init({ fs: atomicFs, dir: qWorkdir, gitdir: qGitdir, defaultBranch: 'main' });
    for (const [oid, object] of bases) {
        const written = await git.writeObject({
            fs: atomicFs, dir: qWorkdir, gitdir: qGitdir,
            type: object.type, object: object.body, format: 'content',
        });
        if (written !== oid) failPack();
    }
    const filename = `pack-${inspection.checksum}.pack`;
    const candidate = path.join(qGitdir, 'objects', 'pack', filename);
    await writeFileAtomic(candidate, pack, { mode: 0o600 });
    const indexed = await git.indexPack({
        fs: atomicFs, dir: qWorkdir, gitdir: qGitdir,
        filepath: path.relative(qWorkdir, candidate), cache: {},
    });
    const indexedOids = new Set(indexed.oids);
    if (indexed.oids.length !== inspection.objects.length
        || indexedOids.size !== inspection.objects.length
        || inspection.objects.some(object => !indexedOids.has(object.oid))) {
        failPack();
    }
    const candidateIndex = candidate.replace(/\.pack$/, '.idx');
    const index = await fs.readFile(candidateIndex);
    validatePackIndex({ pack, index, inspection, packChecksumVerified: true });
    await fs.chmod(candidateIndex, 0o600);
    return {
        filename,
        checksum: inspection.checksum,
        packSize: pack.length,
        objects: inspection.objects.map(object => [object.oid, object.offset]),
        externalPackDeps: [...externalPackDeps],
        externalLooseDeps: [...externalLooseDeps.entries()],
        candidatePackPath: candidate,
        candidateIndexPath: candidateIndex,
    };
}

async function handleVerifyClosures({ dir, gitDir, oids, generation }) {
    const resolvedGitDir = path.resolve(gitDir);
    let entry = closureCaches.get(resolvedGitDir);
    if (!entry || entry.generation !== generation) {
        entry = { generation, verified: new Map() };
        closureCaches.set(resolvedGitDir, entry);
    }
    const seenInRun = new Map();
    const newLooseStats = new Map();
    const newlyVerifiedCommits = [];
    const cache = {};
    try {
        for (const rootOid of oids) {
            if (entry.verified.get(rootOid) === 'commit') continue;
            const stack = [{ oid: rootOid, kind: 'commit' }];
            while (stack.length) {
                const next = stack.pop();
                if (!/^[a-f0-9]{40}$/.test(next.oid)) return { ok: false };
                if (entry.verified.has(next.oid)) {
                    if (entry.verified.get(next.oid) !== next.kind) return { ok: false };
                    continue;
                }
                if (seenInRun.has(next.oid)) {
                    if (seenInRun.get(next.oid) !== next.kind) return { ok: false };
                    continue;
                }
                const object = await git.readObject({
                    fs: atomicFs, dir, gitdir: gitDir, oid: next.oid, format: 'content', cache,
                });
                const body = Buffer.from(object.object);
                if (object.type !== next.kind || wireObjectOid(object.type, body) !== next.oid) return { ok: false };
                const children = childEntriesOfWireObject(object.type, body);
                if (object.type === 'commit' && children.filter(child => child.kind === 'tree').length !== 1) return { ok: false };
                const looseFile = path.join(gitDir, 'objects', next.oid.slice(0, 2), next.oid.slice(2));
                const looseStat = await fs.lstat(looseFile, { bigint: true }).catch(error => {
                    if (error.code === 'ENOENT') return null;
                    throw error;
                });
                if (looseStat) {
                    if (!looseStat.isFile()) return { ok: false };
                    newLooseStats.set(next.oid, statSignature(looseStat));
                }
                seenInRun.set(next.oid, object.type);
                if (object.type === 'commit') newlyVerifiedCommits.push(next.oid);
                for (const child of children) stack.push(child);
            }
        }
    } catch {
        return { ok: false };
    }
    for (const [oid, kind] of seenInRun) entry.verified.set(oid, kind);
    return {
        ok: true,
        newlyVerifiedCommits,
        newLooseStats: [...newLooseStats.entries()],
    };
}

async function handlePackAndEncryptObjects({ dir, gitDir, oid, remoteOid, key, keyId, context, relativeKey, stagePath }) {
    const skip = new Set(remoteOid ? await listObjectsChildrenFirst({ dir, gitdir: gitDir, headOid: remoteOid, skip: new Set() }) : []);
    const oids = await listObjectsChildrenFirst({ dir, gitdir: gitDir, headOid: oid, skip });
    if (!oids.length) return { empty: true };
    const { packfile } = await git.packObjects({ fs: atomicFs, dir, gitdir: gitDir, oids, write: false });
    const bytes = encryptObject({
        key: Buffer.from(key),
        keyId,
        context,
        domain: 'pack',
        relativeKey,
        plaintext: Buffer.from(packfile),
    });
    await fs.writeFile(stagePath, bytes, { flag: 'wx', mode: 0o600 });
    return { empty: false, size: bytes.length };
}

function handleEvictClosureCache({ gitDir }) {
    closureCaches.delete(path.resolve(gitDir));
    return { ok: true };
}

const HANDLERS = {
    inspectPacks: handleInspectPacks,
    prepareIncomingPack: handlePrepareIncomingPack,
    verifyClosures: handleVerifyClosures,
    packAndEncryptObjects: handlePackAndEncryptObjects,
    evictClosureCache: handleEvictClosureCache,
};

parentPort.on('message', async ({ id, op, payload }) => {
    const handler = HANDLERS[op];
    if (!handler) {
        parentPort.postMessage({ id, ok: false, error: { name: 'Error', message: `Unknown S3 verify worker op: ${op}` } });
        return;
    }
    try {
        const result = await handler(payload);
        parentPort.postMessage({ id, ok: true, result });
    } catch (error) {
        parentPort.postMessage({ id, ok: false, error: serializeError(error) });
    }
});
