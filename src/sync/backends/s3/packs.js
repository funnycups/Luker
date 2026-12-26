import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import writeFileAtomic from 'write-file-atomic';
import { assertSafeProjectionPath } from '../../materialize.js';
import { syncError } from '../../errors.js';
import { validateHead } from './layout.js';
import { evictWorkerClosureCache, runS3VerifyTask } from './verify-runner.js';

const FILENAME = /^pack-[a-f0-9]{40}\.pack$/;
const NAME = /^[a-f0-9]{32}$/;
const active = new Set();
const emptyLedger = () => ({ v: 1, packs: {} });
const random = () => crypto.randomBytes(16).toString('hex');
const ledgerPath = paths => path.join(paths.peerDir, 's3-packs.json');
function fail() { throw syncError('S3_PACK_INVALID', 'Invalid installed S3 pack'); }

/** Process-local per-pack and incremental closure verification state, keyed by resolved gitDir. */
const repoStates = new Map();
let nextClosureGeneration = 1;

function statSignature(stat) {
    return `${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}\0${stat.ino}`;
}

function stateFor(gitDir) {
    const key = path.resolve(gitDir);
    let state = repoStates.get(key);
    if (!state) {
        state = {
            packs: new Map(),
            closureGeneration: nextClosureGeneration++,
            verifiedCommits: new Set(),
            verifiedLooseObjects: new Map(),
        };
        repoStates.set(key, state);
    }
    return state;
}

function invalidateClosureCache(state) {
    state.closureGeneration = nextClosureGeneration++;
    state.verifiedCommits.clear();
    state.verifiedLooseObjects.clear();
}

/** Drop cached pack and closure verification state for a shadow repository. */
export function clearS3VerificationCache(gitDir) {
    const key = path.resolve(gitDir);
    repoStates.delete(key);
    evictWorkerClosureCache(key);
}

function safePath(paths, target) {
    const boundary = path.resolve(paths.syncRoot, '..');
    if (path.dirname(path.resolve(paths.peerDir)) !== path.resolve(paths.syncRoot)
        || path.resolve(paths.gitDir) !== path.join(path.resolve(paths.peerDir), 'repo.git')
        || path.resolve(paths.workdir) !== path.join(path.resolve(paths.peerDir), 'workdir')) fail();
    assertSafeProjectionPath(target, boundary);
    const relative = path.relative(path.resolve(paths.peerDir), path.resolve(target));
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) fail();
}

async function bytes(paths, file) {
    safePath(paths, file);
    const stat = await fs.lstat(file);
    if (!stat.isFile()) fail();
    return fs.readFile(file);
}

async function writeLedger(paths, ledger) {
    safePath(paths, ledgerPath(paths));
    await writeFileAtomic(ledgerPath(paths), JSON.stringify(ledger), { mode: 0o600 });
}

export async function readIndexedPacks(paths) {
    const file = ledgerPath(paths);
    safePath(paths, file);
    let data;
    try { data = await bytes(paths, file); } catch (error) { if (error.code === 'ENOENT') return emptyLedger(); throw error; }
    try {
        const ledger = JSON.parse(data.toString('utf8'));
        if (!ledger || ledger.v !== 1 || !ledger.packs || typeof ledger.packs !== 'object' || Array.isArray(ledger.packs)
            || Object.keys(ledger).length !== 2) fail();
        for (const [name, record] of Object.entries(ledger.packs)) {
            if (!NAME.test(name) || !record || Object.keys(record).length !== 2 || typeof record.filename !== 'string' || !FILENAME.test(record.filename)
                || !Number.isSafeInteger(record.size) || record.size < 41) fail();
        }
        return ledger;
    } catch (error) {
        const quarantinePath = `${file}.unreadable-${random()}`;
        console.warn(`[sync] quarantining unreadable S3 pack ledger to ${quarantinePath}`, error);
        await fs.rename(file, quarantinePath);
        return emptyLedger();
    }
}

async function quarantine(paths, files, reason) {
    const root = path.join(paths.peerDir, `.s3-invalid-${random()}`);
    safePath(paths, root);
    console.warn(`[sync] quarantining invalid S3 pack artifacts to ${root}`, { files: files.map(f => path.basename(f)), reason });
    await fs.mkdir(root, { mode: 0o700 });
    // Rename the idx first: after this point ordinary Git cannot enumerate it.
    for (const file of files) {
        try { await fs.rename(file, path.join(root, path.basename(file))); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
}

async function looseDepsUnchanged(paths, externalLooseDeps) {
    if (!externalLooseDeps.length) return true;
    const checks = await Promise.all(externalLooseDeps.map(async ([oid, expectedSig]) => {
        const file = path.join(paths.gitDir, 'objects', oid.slice(0, 2), oid.slice(2));
        try {
            safePath(paths, file);
            const stat = await fs.lstat(file, { bigint: true });
            return stat.isFile() && statSignature(stat) === expectedSig;
        } catch {
            return false;
        }
    }));
    return checks.every(Boolean);
}

/**
 * Validate the local pack store incrementally: unchanged, previously verified
 * packs whose external dependencies remain intact are reused without re-reading
 * or inflating them; new or changed packs are verified on the worker thread.
 */
async function inspectStore(paths) {
    const packdir = path.join(paths.gitDir, 'objects', 'pack');
    safePath(paths, packdir);
    const state = stateFor(paths.gitDir);
    const names = await fs.readdir(packdir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    const present = new Map();
    let hadPackRemovalOrChange = false;

    for (const name of names.filter(name => name.endsWith('.idx'))) {
        const indexFile = path.join(packdir, name);
        const packFile = indexFile.slice(0, -4) + '.pack';
        const filename = path.basename(packFile);
        try {
            if (!FILENAME.test(filename)) fail();
            safePath(paths, indexFile);
            safePath(paths, packFile);
            const [packStat, indexStat] = await Promise.all([
                fs.lstat(packFile, { bigint: true }),
                fs.lstat(indexFile, { bigint: true }),
            ]);
            if (!packStat.isFile() || !indexStat.isFile()) fail();
            present.set(filename, {
                name,
                filename,
                indexFile,
                packFile,
                packStatSig: statSignature(packStat),
                indexStatSig: statSignature(indexStat),
            });
        } catch (error) {
            if (state.packs.delete(filename)) hadPackRemovalOrChange = true;
            await quarantine(paths, [indexFile, packFile], error);
        }
    }

    const reused = new Map();
    const pendingByFilename = new Map();

    for (const [filename, cached] of state.packs) {
        const current = present.get(filename);
        if (!current || cached.packStatSig !== current.packStatSig || cached.indexStatSig !== current.indexStatSig) {
            state.packs.delete(filename);
            hadPackRemovalOrChange = true;
        } else {
            reused.set(filename, cached);
        }
    }

    for (const [filename, pair] of present) {
        if (!reused.has(filename)) pendingByFilename.set(filename, pair);
    }

    // Re-verify any cached pack whose loose REF_DELTA base changed or vanished.
    for (const [filename, cached] of [...reused]) {
        if (cached.externalLooseDeps.length && !await looseDepsUnchanged(paths, cached.externalLooseDeps)) {
            reused.delete(filename);
            state.packs.delete(filename);
            pendingByFilename.set(filename, present.get(filename));
            hadPackRemovalOrChange = true;
        }
    }

    // Transitively re-verify any cached pack whose cross-pack REF_DELTA base left the reused set.
    for (;;) {
        let evicted = false;
        for (const [filename, cached] of [...reused]) {
            if (cached.externalPackDeps.some(dep => !reused.has(dep))) {
                reused.delete(filename);
                state.packs.delete(filename);
                pendingByFilename.set(filename, present.get(filename));
                hadPackRemovalOrChange = true;
                evicted = true;
            }
        }
        if (!evicted) break;
    }

    if (hadPackRemovalOrChange) invalidateClosureCache(state);

    const valid = new Map();
    const lookup = new Map();
    const registerValid = (entry) => {
        valid.set(entry.filename, {
            indexFile: entry.indexFile,
            packFile: entry.packFile,
            packSize: entry.packSize,
            checksum: entry.checksum,
        });
        for (const [oid, offset] of entry.objects) {
            lookup.set(oid, { packFile: entry.packFile, offset });
        }
    };

    for (const cached of reused.values()) registerValid(cached);

    const pendingPairs = [...pendingByFilename.values()];
    if (pendingPairs.length > 0) {
        const knownObjects = [];
        for (const [oid, loc] of lookup) knownObjects.push([oid, loc.packFile, loc.offset]);
        const { verified, failed } = await runS3VerifyTask('inspectPacks', {
            paths,
            knownObjects,
            pendingPairs,
        });
        if (failed.length > 0) {
            for (const pair of failed) {
                if (state.packs.delete(path.basename(pair.packFile))) invalidateClosureCache(state);
                await quarantine(paths, [pair.indexFile, pair.packFile], pair.error);
            }
        }
        for (const entry of verified) {
            registerValid(entry);
            try {
                const [packStat, indexStat] = await Promise.all([
                    fs.lstat(entry.packFile, { bigint: true }),
                    fs.lstat(entry.indexFile, { bigint: true }),
                ]);
                if (statSignature(packStat) === entry.packStatSig && statSignature(indexStat) === entry.indexStatSig) {
                    state.packs.set(entry.filename, entry);
                }
            } catch {
                // Skip caching if the file moved concurrently after inspection.
            }
        }
    }

    const ledger = await readIndexedPacks(paths);
    let changed = false;
    for (const [name, record] of Object.entries(ledger.packs)) {
        const artifact = valid.get(record.filename);
        // AES-GCM envelope overhead is fixed by LKSR v1, not a transfer cap.
        if (!artifact || record.size !== artifact.packSize + 41) { delete ledger.packs[name]; changed = true; }
    }
    if (changed) await writeLedger(paths, ledger);
    return { valid, lookup, ledger, state };
}

/**
 * Incrementally verify full object closure for one or more commit oids on the
 * worker thread, sharing verified subgraphs across refs and across calls while
 * checking that previously verified loose objects remain unchanged on disk.
 *
 * @param {{ paths: import('../../shadow.js').ShadowPaths, oids: string[], store?: { lookup: Map<string, object>, state: object } }} args
 * @returns {Promise<boolean>}
 */
export async function verifyCommitClosures({ paths, oids, store }) {
    const uniqueOids = [...new Set(oids)];
    if (uniqueOids.length === 0) return true;
    const state = store?.state ?? stateFor(paths.gitDir);
    const packLookup = store?.lookup ?? new Map();

    if (state.verifiedLooseObjects.size > 0) {
        const entries = [...state.verifiedLooseObjects.entries()];
        const results = await Promise.all(entries.map(async ([oid, expectedSig]) => {
            const file = path.join(paths.gitDir, 'objects', oid.slice(0, 2), oid.slice(2));
            try {
                const stat = await fs.lstat(file, { bigint: true });
                return { oid, status: stat.isFile() && statSignature(stat) === expectedSig ? 'ok' : 'changed' };
            } catch (error) {
                if (error.code === 'ENOENT') {
                    return { oid, status: packLookup.has(oid) ? 'packed' : 'missing' };
                }
                return { oid, status: 'changed' };
            }
        }));
        let invalidated = false;
        for (const result of results) {
            if (result.status === 'packed') state.verifiedLooseObjects.delete(result.oid);
            else if (result.status !== 'ok') invalidated = true;
        }
        if (invalidated) invalidateClosureCache(state);
    }

    const unverified = uniqueOids.filter(oid => !state.verifiedCommits.has(oid));
    if (unverified.length === 0) return true;

    const generation = state.closureGeneration;
    const result = await runS3VerifyTask('verifyClosures', {
        dir: paths.workdir,
        gitDir: paths.gitDir,
        oids: unverified,
        generation,
    });
    if (!result.ok) return false;
    if (state.closureGeneration === generation) {
        for (const oid of unverified) state.verifiedCommits.add(oid);
        for (const oid of result.newlyVerifiedCommits) state.verifiedCommits.add(oid);
        for (const [oid, statSig] of result.newLooseStats) state.verifiedLooseObjects.set(oid, statSig);
    }
    return true;
}

async function sweepOwned(paths) {
    safePath(paths, paths.peerDir);
    const names = await fs.readdir(paths.peerDir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    for (const name of names) {
        const match = /^\.luker-staging-s3-(\d+)-[a-f0-9]{32}$/.exec(name);
        if (!match) continue;
        const file = path.join(paths.peerDir, name);
        if (active.has(file) || Number(match[1]) === process.pid) continue;
        try { process.kill(Number(match[1]), 0); continue; } catch (error) { if (error.code !== 'ESRCH') continue; }
        safePath(paths, file);
        await fs.rm(file, { recursive: true, force: true });
    }
}

/** Called by the service before recovery/snapshot, without network I/O. */
export async function prepareLocalPackStore({ paths, withLocal }) {
    return withLocal(async () => {
        await sweepOwned(paths);
        return inspectStore(paths);
    });
}

export async function fetchAndIndexPacks({ transport, key, keyId, context, head: input, paths, withLocal }) {
    const head = validateHead(input);
    // Decide the complete batch inside one freshly validated local section.
    // This inventory never survives a lock release as authority for Git reads.
    const missing = await withLocal(async () => {
        await sweepOwned(paths);
        const store = await inspectStore(paths);
        const needed = head.packs.filter(remote => store.ledger.packs[remote.name]?.size !== remote.size);
        if (needed.length === 0) {
            if (!await verifyCommitClosures({ paths, oids: [head.commit], store })) {
                throw syncError('S3_INCOMPLETE_OBJECTS', 'S3 head object closure is incomplete');
            }
        }
        return needed;
    });
    if (missing.length === 0) {
        return;
    }
    for (const remote of missing) {
        let qRoot;
        try {
            qRoot = await withLocal(async () => {
                const root = path.join(paths.peerDir, `.luker-staging-s3-${process.pid}-${random()}`);
                safePath(paths, root);
                await fs.mkdir(root, { mode: 0o700 }); active.add(root);
                return root;
            });
            const incoming = path.join(qRoot, 'encrypted');
            const handle = await withLocal(async () => { safePath(paths, incoming); return fs.open(incoming, 'wx', 0o600); });
            let response, received = 0;
            try {
                response = await transport.get(`packs/${remote.name}`);
                if (!response || response.size !== remote.size) fail();
                for await (const chunk of response.body) {
                    received += chunk.length;
                    if (!Number.isSafeInteger(received) || received > remote.size) fail();
                    await handle.writeFile(chunk);
                }
                if (received !== remote.size) fail();
                await handle.sync();
            } finally { response?.body.destroy(); await handle.close(); }
            // No bytes are published until GCM authentication, independent pack inspection,
            // and index verification have completed on the worker thread.
            await withLocal(async () => {
                const store = await inspectStore(paths);
                const knownObjects = [];
                for (const [oid, loc] of store.lookup) knownObjects.push([oid, loc.packFile, loc.offset]);
                const prepared = await runS3VerifyTask('prepareIncomingPack', {
                    paths,
                    qRoot,
                    incomingFile: incoming,
                    relativeKey: `packs/${remote.name}`,
                    key,
                    keyId,
                    context,
                    knownObjects,
                });
                const packdir = path.join(paths.gitDir, 'objects', 'pack');
                safePath(paths, packdir);
                await fs.mkdir(packdir, { recursive: true });
                const target = path.join(packdir, prepared.filename);
                const targetIndex = target.replace(/\.pack$/, '.idx');
                safePath(paths, target);
                safePath(paths, targetIndex);
                await fs.chmod(prepared.candidatePackPath, 0o600);
                await fs.chmod(prepared.candidateIndexPath, 0o600);
                await fs.rename(prepared.candidatePackPath, target);
                await fs.rename(prepared.candidateIndexPath, targetIndex);
                const [packStat, indexStat] = await Promise.all([
                    fs.lstat(target, { bigint: true }),
                    fs.lstat(targetIndex, { bigint: true }),
                ]);
                store.state.packs.set(prepared.filename, {
                    filename: prepared.filename,
                    packFile: target,
                    indexFile: targetIndex,
                    packStatSig: statSignature(packStat),
                    indexStatSig: statSignature(indexStat),
                    packSize: prepared.packSize,
                    checksum: prepared.checksum,
                    objects: prepared.objects,
                    externalPackDeps: prepared.externalPackDeps,
                    externalLooseDeps: prepared.externalLooseDeps,
                });
                store.ledger.packs[remote.name] = { filename: prepared.filename, size: remote.size };
                await writeLedger(paths, store.ledger);
            });
        } finally {
            if (qRoot) { active.delete(qRoot); await fs.rm(qRoot, { recursive: true, force: true }); }
        }
    }
    await withLocal(async () => {
        // Network and other local operations invalidate the earlier decisions.
        // Require every advertised artifact again, even with loose duplicates.
        const store = await inspectStore(paths);
        if (head.packs.some(remote => store.ledger.packs[remote.name]?.size !== remote.size)) throw syncError('S3_INCOMPLETE_OBJECTS', 'S3 pack inventory changed during transfer; sync again after local storage recovers');
        if (!await verifyCommitClosures({ paths, oids: [head.commit], store })) {
            throw syncError('S3_INCOMPLETE_OBJECTS', 'S3 head object closure is incomplete');
        }
    });
}
