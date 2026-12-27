import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import git from 'isomorphic-git';

import { resetNativeBindingCache } from '../../src/native/binding.js';
import { getNativeGit } from '../../src/native/sync-git.js';
import { createGitClient, GIT_BACKENDS } from '../../src/git/client.js';
import { encryptObject } from '../../src/sync/backends/s3/crypto.js';
import {
    evictWorkerClosureCache,
    runS3VerifyTask,
    shutdownS3VerifyWorker,
} from '../../src/sync/backends/s3/verify-runner.js';
import { ensureShadowRepo } from '../../src/sync/shadow.js';
import { readBlobBytes, readCommitEntries } from '../../src/sync/pipeline/git-tree.js';
import {
    buildPackFixture,
    highBitPackSignature,
    objectOid,
    refDelta,
    seal,
} from '../sync/_lib/s3-pack-fixtures.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BUILT_ADDON_PATH = path.join(REPO_ROOT, 'native-core', 'build', 'luker_native.node');
const IDENTITY = ['-c', 'user.name=Test User', '-c', 'user.email=test@example.invalid'];

function resolveOptionalAddonPath(savedAddon) {
    const explicit = String(savedAddon ?? '').trim();
    if (explicit) {
        return path.resolve(explicit);
    }
    return fs.existsSync(BUILT_ADDON_PATH) ? BUILT_ADDON_PATH : null;
}

function withNativeEnv(enabled, addonPath = BUILT_ADDON_PATH) {
    if (enabled) {
        delete process.env.LUKER_NATIVE_DISABLE;
        process.env.LUKER_NATIVE_ADDON = addonPath;
    } else {
        delete process.env.LUKER_NATIVE_ADDON;
        process.env.LUKER_NATIVE_DISABLE = '1';
    }
    resetNativeBindingCache();
}

describe('native C++20 sync_git engine parity', () => {
    let scratch;
    let emptyGitConfig;
    let savedAddon;
    let savedDisable;
    let activeAddonPath = null;

    const gitRun = (cwd, ...args) => execFileSync('git', [...IDENTITY, ...args], {
        cwd,
        encoding: 'utf8',
        env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: emptyGitConfig,
            GIT_CONFIG_NOSYSTEM: '1',
        },
    }).trim();

    beforeAll(() => {
        savedAddon = process.env.LUKER_NATIVE_ADDON;
        savedDisable = process.env.LUKER_NATIVE_DISABLE;
        activeAddonPath = resolveOptionalAddonPath(savedAddon);
        scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-native-sync-git-'));
        emptyGitConfig = path.join(scratch, 'empty-gitconfig');
        fs.writeFileSync(emptyGitConfig, '');
    });

    afterAll(async () => {
        await shutdownS3VerifyWorker();
        if (savedAddon === undefined) delete process.env.LUKER_NATIVE_ADDON;
        else process.env.LUKER_NATIVE_ADDON = savedAddon;
        if (savedDisable === undefined) delete process.env.LUKER_NATIVE_DISABLE;
        else process.env.LUKER_NATIVE_DISABLE = savedDisable;
        resetNativeBindingCache();
        fs.rmSync(scratch, { recursive: true, force: true });
    });

    test('returns null cleanly when no native addon is loaded', () => {
        withNativeEnv(false, null);
        expect(getNativeGit()).toBeNull();
    });

    test('hash and zlib/gzip primitives match Node crypto and zlib byte-for-byte', async () => {
        if (!activeAddonPath) {
            return;
        }
        withNativeEnv(true, activeAddonPath);
        const nativeGit = getNativeGit();
        expect(nativeGit).not.toBeNull();

        const payloads = [
            Buffer.alloc(0),
            Buffer.from('hello world', 'utf8'),
            Buffer.from('你好，世界！🚀\n'.repeat(200), 'utf8'),
            crypto.randomBytes(131073),
        ];

        for (const buf of payloads) {
            expect(nativeGit.sha256(buf)).toBe(crypto.createHash('sha256').update(buf).digest('hex'));
            expect(nativeGit.sha1(buf)).toBe(crypto.createHash('sha1').update(buf).digest('hex'));
            expect(nativeGit.gitObjectHash('blob', buf)).toBe(
                crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex'),
            );

            const zNative = nativeGit.zlibDeflate(buf);
            expect(zlib.inflateSync(zNative)).toEqual(buf);
            expect(nativeGit.zlibInflate(zlib.deflateSync(buf))).toEqual(buf);

            const gNative = nativeGit.gzipDeflate(buf);
            expect(zlib.gunzipSync(gNative)).toEqual(buf);
            expect(nativeGit.gzipInflate(zlib.gzipSync(buf))).toEqual(buf);
        }

        // File SHA-256 sync + async batch
        const f1 = path.join(scratch, 'a.bin');
        const f2 = path.join(scratch, 'b.bin');
        const b1 = crypto.randomBytes(90000);
        const b2 = Buffer.from('second-file-content');
        fs.writeFileSync(f1, b1);
        fs.writeFileSync(f2, b2);

        const expected1 = crypto.createHash('sha256').update(b1).digest('hex');
        const expected2 = crypto.createHash('sha256').update(b2).digest('hex');
        expect(nativeGit.sha256File(f1)).toBe(expected1);
        expect(await nativeGit.sha256FilesAsync([f1, f2])).toEqual([expected1, expected2]);

        expect(() => nativeGit.zlibInflate(Buffer.from([0x78, 0x9c, 0x01]))).toThrow();
        await expect(nativeGit.sha256FilesAsync([path.join(scratch, 'missing.bin')])).rejects.toMatchObject({
            code: 'ENOENT',
        });
    });

    test('readObject, resolveHead, inspectLocalRepo, readLog, and git-tree match isomorphic-git across loose and delta-packed repos', async () => {
        if (!activeAddonPath) {
            return;
        }
        const repoDir = path.join(scratch, 'delta-repo');
        fs.mkdirSync(repoDir, { recursive: true });
        gitRun(repoDir, 'init', '-q', '-b', 'main');

        // Create multiple commits with closely related large text so `git gc`
        // produces real OFS_DELTA chains inside a packed ODB + packed-refs.
        const baseText = 'Luker character card line '.repeat(400);
        fs.writeFileSync(path.join(repoDir, 'story.txt'), `${baseText}\nv1\n`);
        fs.mkdirSync(path.join(repoDir, 'nested'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'nested', 'meta.json'), '{"v":1}\n');
        gitRun(repoDir, 'add', '.');
        gitRun(repoDir, 'commit', '-q', '-m', 'first commit');
        const c1 = gitRun(repoDir, 'rev-parse', 'HEAD');

        fs.writeFileSync(path.join(repoDir, 'story.txt'), `${baseText}\nv2-edited\n`);
        gitRun(repoDir, 'add', '.');
        gitRun(repoDir, 'commit', '-q', '-m', 'second commit');
        const c2 = gitRun(repoDir, 'rev-parse', 'HEAD');

        fs.writeFileSync(path.join(repoDir, 'story.txt'), `${baseText}\nv3-delta-chain\n`);
        gitRun(repoDir, 'add', '.');
        gitRun(repoDir, 'commit', '-q', '-m', 'third commit');
        const c3 = gitRun(repoDir, 'rev-parse', 'HEAD');

        const gitDir = path.join(repoDir, '.git');
        const c3BlobOid = gitRun(repoDir, 'rev-parse', `${c3}:story.txt`);

        // Loose object read parity
        withNativeEnv(true, activeAddonPath);
        const nativeGit = getNativeGit();
        const looseObj = nativeGit.readLooseObject(gitDir, c3BlobOid);
        expect(looseObj).not.toBeNull();
        expect(looseObj.type).toBe('blob');
        expect(looseObj.body.toString('utf8')).toBe(`${baseText}\nv3-delta-chain\n`);

        // Pack everything (loose objects deleted, refs packed into packed-refs)
        gitRun(repoDir, 'gc', '--aggressive', '--prune=now');
        expect(nativeGit.readLooseObject(gitDir, c3BlobOid)).toBeNull();

        for (const oid of [c1, c2, c3, c3BlobOid]) {
            const nativeObj = nativeGit.readPackObject(gitDir, oid);
            const isoObj = await git.readObject({ fs, dir: repoDir, oid, format: 'content' });
            expect(nativeObj).not.toBeNull();
            expect(nativeObj.type).toBe(isoObj.type);
            expect(nativeObj.body).toEqual(Buffer.from(isoObj.object));
        }

        // Packed-refs HEAD resolution & repo inspection
        const head = nativeGit.resolveHead(repoDir);
        expect(head).toEqual({
            oid: c3,
            ref: 'refs/heads/main',
            branch: 'main',
            detached: false,
        });

        const inspected = nativeGit.inspectLocalRepo(repoDir);
        expect(inspected.isRepo).toBe(true);
        expect(inspected.headOid).toBe(c3);
        expect(inspected.branch).toBe('main');
        expect(inspected.commit.oid).toBe(c3);
        expect(inspected.commit.parents).toEqual([c2]);
        expect(inspected.commit.message.trim()).toBe('third commit');

        // Builtin GitClient.log parity: native vs isomorphic-git
        const client = createGitClient({ backend: GIT_BACKENDS.BUILTIN });
        withNativeEnv(true, activeAddonPath);
        const nativeLog = await client.log(repoDir, 10);
        withNativeEnv(false);
        const isoLog = await client.log(repoDir, 10);
        expect(nativeLog).toEqual(isoLog);

        // git-tree readCommitEntries & readBlobBytes parity: native vs isomorphic-git
        withNativeEnv(true, activeAddonPath);
        const nativeTree = await readCommitEntries({ gitdir: gitDir, commitOid: c3 });
        const nativeBlob = await readBlobBytes({ gitdir: gitDir, oid: c3BlobOid });
        withNativeEnv(false);
        const isoTree = await readCommitEntries({ gitdir: gitDir, commitOid: c3 });
        const isoBlob = await readBlobBytes({ gitdir: gitDir, oid: c3BlobOid });
        expect([...nativeTree.files.entries()].sort()).toEqual([...isoTree.files.entries()].sort());
        expect([...nativeTree.rejected.entries()].sort()).toEqual([...isoTree.rejected.entries()].sort());
        expect(nativeBlob).toEqual(isoBlob);

        // Detached HEAD resolution
        gitRun(repoDir, 'checkout', '-q', '--detach', c2);
        withNativeEnv(true, activeAddonPath);
        expect(nativeGit.resolveHead(repoDir)).toEqual({
            oid: c2,
            ref: null,
            branch: null,
            detached: true,
        });
    });

    test('verify-runner native path matches worker-thread path across valid, cross-pack delta, corrupt, and encrypted packs', async () => {
        if (!activeAddonPath) {
            return;
        }
        const makeCaseRoot = async (suffix) => {
            const root = fs.mkdtempSync(path.join(scratch, `s3-${suffix}-`));
            const paths = await ensureShadowRepo({ userRoot: root, peerId: 's3-parity' });
            return { root, paths };
        };

        // 1. Cross-pack REF_DELTA + corrupt signature pack inspection parity
        const runInspectScenario = async (useNative) => {
            withNativeEnv(useNative, activeAddonPath);
            const { paths } = await makeCaseRoot(useNative ? 'nat-inspect' : 'wrk-inspect');
            const baseBody = Buffer.from('hello-s3-base');
            const baseOid = objectOid('blob', baseBody);
            const packA = await buildPackFixture({ objects: [{ body: baseBody }] });
            const delta = Buffer.from([baseBody.length, baseBody.length + 1, 0x90, baseBody.length, 1, 33]);
            const packB = await buildPackFixture({
                deltas: [refDelta(baseOid, delta)],
                externalObjects: [{ type: 'blob', body: baseBody }],
            });
            const badSig = highBitPackSignature(await buildPackFixture({ objects: [{ body: Buffer.from('bad') }] }));

            const packdir = path.join(paths.gitDir, 'objects', 'pack');
            const writePair = (fixture, tag) => {
                const checksum = fixture.pack.subarray(-20).toString('hex');
                const baseName = `pack-${checksum}`;
                const packFile = path.join(packdir, `${baseName}.pack`);
                const indexFile = path.join(packdir, `${baseName}.idx`);
                fs.writeFileSync(packFile, fixture.pack);
                fs.writeFileSync(indexFile, fixture.index);
                return { name: tag, packFile, indexFile, packStatSig: `p-${tag}`, indexStatSig: `i-${tag}` };
            };

            // Intentionally put packB before packA to exercise multi-pass dependency resolution.
            const pairB = writePair(packB, 'b');
            const pairA = writePair(packA, 'a');
            const pairBad = writePair(badSig, 'bad');

            const res = await runS3VerifyTask('inspectPacks', {
                paths,
                knownObjects: [],
                pendingPairs: [pairB, pairA, pairBad],
            });
            if (!useNative) await shutdownS3VerifyWorker();
            return {
                verified: res.verified.map(v => ({
                    name: v.name,
                    filename: v.filename,
                    packSize: v.packSize,
                    checksum: v.checksum,
                    objects: v.objects,
                    externalPackDeps: [...v.externalPackDeps].sort(),
                    externalLooseDeps: v.externalLooseDeps,
                })).sort((x, y) => x.name.localeCompare(y.name)),
                failed: res.failed.map(f => ({ name: f.name, code: f.error.code })),
            };
        };

        const nativeInspect = await runInspectScenario(true);
        const workerInspect = await runInspectScenario(false);
        expect(nativeInspect).toEqual(workerInspect);
        expect(nativeInspect.verified).toHaveLength(2);
        expect(nativeInspect.failed).toEqual([{ name: 'bad', code: 'S3_PACK_INVALID' }]);

        // 2. packAndEncryptObjects -> prepareIncomingPack -> verifyClosures full parity
        const runPackPrepareClosureScenario = async (useNative) => {
            withNativeEnv(useNative, activeAddonPath);
            const { paths: srcPaths } = await makeCaseRoot(useNative ? 'nat-src' : 'wrk-src');
            const { paths: dstPaths } = await makeCaseRoot(useNative ? 'nat-dst' : 'wrk-dst');
            const srcArgs = { fs, dir: srcPaths.workdir, gitdir: srcPaths.gitDir };

            const b1 = await git.writeBlob({ ...srcArgs, blob: Buffer.from('alpha-payload') });
            const t1 = await git.writeTree({ ...srcArgs, tree: [{ mode: '100644', path: 'a.txt', oid: b1, type: 'blob' }] });
            const c1 = await git.commit({
                ...srcArgs,
                tree: t1,
                parent: [],
                message: 'c1',
                author: { name: 'A', email: 'a@example.invalid', timestamp: 1700000001, timezoneOffset: 0 },
            });

            const b2 = await git.writeBlob({ ...srcArgs, blob: Buffer.from('beta-payload') });
            const t2 = await git.writeTree({
                ...srcArgs,
                tree: [
                    { mode: '100644', path: 'a.txt', oid: b1, type: 'blob' },
                    { mode: '100644', path: 'b.txt', oid: b2, type: 'blob' },
                ],
            });
            const c2 = await git.commit({
                ...srcArgs,
                tree: t2,
                parent: [c1],
                message: 'c2',
                author: { name: 'A', email: 'a@example.invalid', timestamp: 1700000002, timezoneOffset: 0 },
            });

            const key = crypto.randomBytes(32);
            const keyId = '0123456789abcdef';
            const context = { bucket: 'parity-bucket', prefix: 'sync' };
            const relKey = `packs/${'1'.repeat(32)}`;
            const stagePath = path.join(srcPaths.peerDir, 'staged-pack.enc');

            const packed = await runS3VerifyTask('packAndEncryptObjects', {
                dir: srcPaths.workdir,
                gitDir: srcPaths.gitDir,
                oid: c2,
                remoteOid: null,
                key,
                keyId,
                context,
                relativeKey: relKey,
                stagePath,
            });
            expect(packed.empty).toBe(false);
            expect(packed.size).toBe(fs.statSync(stagePath).size);

            // Empty delta when oid === remoteOid
            const emptyPacked = await runS3VerifyTask('packAndEncryptObjects', {
                dir: srcPaths.workdir,
                gitDir: srcPaths.gitDir,
                oid: c2,
                remoteOid: c2,
                key,
                keyId,
                context,
                relativeKey: relKey,
                stagePath: path.join(srcPaths.peerDir, 'unused.enc'),
            });
            expect(emptyPacked).toEqual({ empty: true });

            // Install encrypted pack into destination repo via prepareIncomingPack
            const qRoot = path.join(dstPaths.peerDir, `.luker-staging-s3-${process.pid}-${'a'.repeat(32)}`);
            fs.mkdirSync(qRoot, { mode: 0o700 });
            const incomingFile = path.join(qRoot, 'encrypted');
            fs.copyFileSync(stagePath, incomingFile);

            const prepared = await runS3VerifyTask('prepareIncomingPack', {
                paths: dstPaths,
                qRoot,
                incomingFile,
                relativeKey: relKey,
                key,
                keyId,
                context,
                knownObjects: [],
            });

            const packDir = path.join(dstPaths.gitDir, 'objects', 'pack');
            fs.mkdirSync(packDir, { recursive: true });
            const installedPack = path.join(packDir, prepared.filename);
            const installedIdx = installedPack.replace(/\.pack$/, '.idx');
            fs.renameSync(prepared.candidatePackPath, installedPack);
            fs.renameSync(prepared.candidateIndexPath, installedIdx);

            // Verify closure on destination (pack-only, no loose objects)
            const closureOk = await runS3VerifyTask('verifyClosures', {
                dir: dstPaths.workdir,
                gitDir: dstPaths.gitDir,
                oids: [c2],
                generation: 1,
            });
            // Repeat call hits generation cache
            const closureCached = await runS3VerifyTask('verifyClosures', {
                dir: dstPaths.workdir,
                gitDir: dstPaths.gitDir,
                oids: [c2],
                generation: 1,
            });
            // Missing commit fails cleanly
            const closureMissing = await runS3VerifyTask('verifyClosures', {
                dir: dstPaths.workdir,
                gitDir: dstPaths.gitDir,
                oids: ['f'.repeat(40)],
                generation: 1,
            });
            // Non-commit root (blob oid) fails cleanly
            const closureBlobRoot = await runS3VerifyTask('verifyClosures', {
                dir: dstPaths.workdir,
                gitDir: dstPaths.gitDir,
                oids: [b1],
                generation: 1,
            });
            evictWorkerClosureCache(dstPaths.gitDir);

            // Tampered encrypted pack rejects with S3_OBJECT_AUTH_FAILED
            const tamperedFile = path.join(qRoot, 'tampered');
            const encBuf = fs.readFileSync(incomingFile);
            encBuf[encBuf.length - 1] ^= 1;
            fs.writeFileSync(tamperedFile, encBuf);
            let tamperedCode = null;
            try {
                await runS3VerifyTask('prepareIncomingPack', {
                    paths: dstPaths,
                    qRoot: path.join(dstPaths.peerDir, `.luker-staging-s3-${process.pid}-${'b'.repeat(32)}`),
                    incomingFile: tamperedFile,
                    relativeKey: relKey,
                    key,
                    keyId,
                    context,
                    knownObjects: [],
                });
            } catch (error) {
                tamperedCode = error.code;
            }

            // Large-offset IDX rejection returns S3_GIT_FORMAT_UNSUPPORTED
            const largeIdxFixture = await buildPackFixture({ objects: [{ body: Buffer.from('large') }] });
            const badIdx = Buffer.from(largeIdxFixture.index);
            badIdx.writeUInt32BE(0x80000000, 1032 + 24);
            const sealedBadIdx = seal(badIdx.subarray(0, -20));
            const badName = `pack-${largeIdxFixture.pack.subarray(-20).toString('hex')}`;
            const lp = path.join(packDir, `${badName}.pack`);
            const li = path.join(packDir, `${badName}.idx`);
            fs.writeFileSync(lp, largeIdxFixture.pack);
            fs.writeFileSync(li, sealedBadIdx);
            const largeRes = await runS3VerifyTask('inspectPacks', {
                paths: dstPaths,
                knownObjects: [],
                pendingPairs: [{ name: badName, packFile: lp, indexFile: li, packStatSig: 'p', indexStatSig: 'i' }],
            });

            // Encrypted invalid pack rejects with S3_PACK_INVALID
            const invalidPlain = encryptObject({
                key,
                keyId,
                context,
                domain: 'pack',
                relativeKey: relKey,
                plaintext: Buffer.from('not-a-valid-pack'),
            });
            const invalidEncFile = path.join(qRoot, 'invalid-pack.enc');
            fs.writeFileSync(invalidEncFile, invalidPlain);
            let invalidPackCode = null;
            try {
                await runS3VerifyTask('prepareIncomingPack', {
                    paths: dstPaths,
                    qRoot: path.join(dstPaths.peerDir, `.luker-staging-s3-${process.pid}-${'c'.repeat(32)}`),
                    incomingFile: invalidEncFile,
                    relativeKey: relKey,
                    key,
                    keyId,
                    context,
                    knownObjects: [],
                });
            } catch (error) {
                invalidPackCode = error.code;
            }

            if (!useNative) await shutdownS3VerifyWorker();

            return {
                objectOids: prepared.objects.map(([oid]) => oid).sort(),
                closureOk: {
                    ok: closureOk.ok,
                    newlyVerifiedCommits: [...closureOk.newlyVerifiedCommits].sort(),
                    newLooseStats: closureOk.newLooseStats,
                },
                closureCached,
                closureMissing,
                closureBlobRoot,
                tamperedCode,
                largeIdxErrorCode: largeRes.failed[0]?.error?.code,
                invalidPackCode,
            };
        };

        const nativeResult = await runPackPrepareClosureScenario(true);
        const workerResult = await runPackPrepareClosureScenario(false);
        expect(nativeResult).toEqual(workerResult);
        expect(nativeResult.objectOids).toHaveLength(6);
        expect(nativeResult.closureOk.ok).toBe(true);
        expect(nativeResult.closureMissing).toEqual({ ok: false });
        expect(nativeResult.closureBlobRoot).toEqual({ ok: false });
        expect(nativeResult.tamperedCode).toBe('S3_OBJECT_AUTH_FAILED');
        expect(nativeResult.largeIdxErrorCode).toBe('S3_GIT_FORMAT_UNSUPPORTED');
        expect(nativeResult.invalidPackCode).toBe('S3_PACK_INVALID');
    });
});
