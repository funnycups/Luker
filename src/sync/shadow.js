import fs from 'node:fs';
import path from 'node:path';
import git from 'isomorphic-git';
import { atomicFs } from './pipeline/atomic-fs.js';

import { SYNC_CATEGORIES, resolveCategoryPaths } from './categories.js';
import { isChatPublicationArtifactPath, isStagingEntryName, recoverStagedSwaps } from './staging.js';
import { readCommitEntries, readCommitFiles, readBlobBytes, blobOidOf, resolveTreePathUnder } from './pipeline/git-tree.js';
import { assertSafeProjectionPath } from './materialize.js';
import { authorForDevice } from './pipeline/commit-provenance.js';
import { assertConfinedPath } from '../storage/path-confinement.js';
import { assertDistinctFsDestinations } from './pipeline/path-identity.js';
import { buildPresetIdentityView } from './preset-projection.js';
import { isGitMetadataSegment } from '../util.js';

export const PEER_ID_PATTERN = /^[A-Za-z0-9._@-]+$/;

/**
 * Throw if `peerId` is not safe to embed in a filesystem path or to use as a
 * sync registry key. Centralized so `getShadowPaths` (which derives on-disk
 * paths) and `state.js` (which writes the cross-peer registry) share one
 * source of truth — a peerId rejected by one must be rejected by the other,
 * or the registry can hold ids that crash later when path derivation runs.
 *
 * @param {string} peerId
 */
export function assertSafePeerId(peerId) {
    if (typeof peerId !== 'string' || !peerId || /^\.+$/.test(peerId) || !PEER_ID_PATTERN.test(peerId)) {
        throw new Error(`peerId ${JSON.stringify(peerId)} is not a safe identifier`);
    }
}

const SHADOW_AUTHOR = { name: 'Luker Sync', email: 'sync@luker.local' };

/**
 * @typedef {Object} ShadowPaths
 * @property {string} syncRoot
 * @property {string} peerDir
 * @property {string} gitDir
 * @property {string} workdir
 * @property {string} statePath
 */

/**
 * Derive on-disk paths for a peer's shadow repo. Pure; no I/O.
 *
 * The shadow repo is intentionally split: `gitDir` (the bare `.git`-style
 * object/ref store) sits next to `workdir` (the checked-out tree we snapshot
 * the live user data into). This split is what lets us point isomorphic-git
 * at both via explicit `gitdir`/`dir` args, instead of the default
 * `<dir>/.git` layout that `IsomorphicGitClient` assumes.
 *
 * @param {{ userRoot: string, peerId: string }} args
 * @returns {ShadowPaths}
 */
export function getShadowPaths({ userRoot, peerId }) {
    if (typeof userRoot !== 'string' || !userRoot) {
        throw new Error('getShadowPaths: userRoot must be a non-empty string');
    }
    assertSafePeerId(peerId);
    const syncRoot = path.join(userRoot, '.sync');
    const peerDir = path.join(syncRoot, peerId);
    return {
        syncRoot,
        peerDir,
        gitDir: path.join(peerDir, 'repo.git'),
        workdir: path.join(peerDir, 'workdir'),
        statePath: path.join(syncRoot, 'state.json'),
    };
}

/**
 * Create the shadow repo on disk for `(userRoot, peerId)` if it doesn't
 * already exist. Idempotent: a second call with the same args is a no-op
 * (besides re-mkdir'ing already-present dirs).
 *
 * @param {{ userRoot: string, peerId: string }} args
 * @returns {Promise<ShadowPaths>}
 */
export async function ensureShadowRepo({ userRoot, peerId }) {
    const paths = getShadowPaths({ userRoot, peerId });
    assertSafeProjectionPath(paths.workdir, path.resolve(userRoot));
    assertSafeProjectionPath(paths.gitDir, path.resolve(userRoot));
    await fs.promises.mkdir(paths.workdir, { recursive: true });
    await fs.promises.mkdir(paths.gitDir, { recursive: true });

    // Detect existing repo via HEAD; a freshly mkdir'd dir won't have it.
    const headPath = path.join(paths.gitDir, 'HEAD');
    if (!fs.existsSync(headPath)) {
        await git.init({ fs: atomicFs, dir: paths.workdir, gitdir: paths.gitDir, defaultBranch: 'main' });
        await git.setConfig({ fs: atomicFs, dir: paths.workdir, gitdir: paths.gitDir, path: 'user.name', value: SHADOW_AUTHOR.name });
        await git.setConfig({ fs: atomicFs, dir: paths.workdir, gitdir: paths.gitDir, path: 'user.email', value: SHADOW_AUTHOR.email });
    }
    return paths;
}

/**
 * Mirror the enabled-category subset of the live user data into the shadow
 * worktree, then commit if anything changed.
 *
 * The workdir layout mirrors `liveRoot` exactly: a live file at
 * `<liveRoot>/characters/char_001.png` lands at
 * `<workdir>/characters/char_001.png`. This 1:1 correspondence lets the
 * reverse step (`reconcileShadowToLive`) compute its writes by simply
 * subtracting the shadow root from each relative path.
 *
 * `liveRoot` defaults to `directories.root`, which preserves fs-mode
 * behavior: the walker reads from the live user data tree and rel paths are
 * anchored there. SQL-mode callers (sqlite/mysql/postgres) materialize their
 * per-user data into `shadow.workdir` first and pass `liveRoot: shadow.workdir`
 * so the walker sees the materialized files at their right relative paths;
 * the same-path guard in `syncWorkdirToDesired` then makes copies a no-op for
 * already-staged files while the commit step still advances `main`.
 *
 * Implementation notes:
 *   - Symlinks are skipped — both the live walker and the
 *     workdir walker treat them as non-data; the live walker emits a
 *     `console.warn` so a misconfigured user data dir is observable.
 *   - Nested `.git` directories are skipped at every depth —
 *     card-apps initialize per-character git repos and we must not pull their
 *     `.git` internals into the shadow's index.
 *   - Change detection avoids `git.statusMatrix` (whose racy-git WORKDIR
 *     comparison can collide on rapid same-second rewrites) and avoids the
 *     "commit-then-rewind" pattern (which would orphan a fresh commit object
 *     in the ODB on every no-op snapshot, and isomorphic-git has no `git
 *     gc`). Instead we force-stage every desired file, sweep the index
 *     against the desired set, then walk `[TREE(HEAD), STAGE]` and compare
 *     oids: identical → no commit, differing → one real commit. See
 *     `commitIfTreeChanged` for the full rationale.
 *
 * SQL engines leave disk-backed categories (characters, avatars, …) on the
 * live filesystem even though their SQL-backed categories (worlds, chats, …)
 * live in the workdir. Callers there pass `liveRoot: workdir` for the SQL
 * subset and hand the disk-backed subset over via `additionalSources` so one
 * snapshot unions both trees into the same commit.
 *
 * Paths in HEAD that no enabled category of any source owns (sync metadata
 * under `.luker-sync/`, categories this device does not sync) are kept with
 * HEAD's content, so a snapshot never deletes data it does not manage.
 *
 * @param {{
 *   userRoot: string,
 *   peerId: string,
 *   directories: import('../users.js').UserDirectoryList,
 *   enabledCategoryIds: string[],
 *   liveRoot?: string,
 *   deviceLabel?: string,
 *   additionalSources?: Array<{
 *     directories: import('../users.js').UserDirectoryList,
 *     liveRoot?: string,
 *     enabledCategoryIds: string[],
 *   }>,
 * }} args
 * @returns {Promise<{ committed: boolean, oid: string | null }>}
 */
export async function snapshotLiveToShadow({
    userRoot,
    peerId,
    directories,
    enabledCategoryIds,
    liveRoot = directories.root,
    additionalSources = [],
    deviceLabel,
}) {
    const paths = await ensureShadowRepo({ userRoot, peerId });
    const sources = [
        { directories, liveRoot, enabledCategoryIds },
        ...additionalSources.map(source => ({
            directories: source.directories,
            liveRoot: source.liveRoot ?? source.directories.root,
            enabledCategoryIds: source.enabledCategoryIds,
        })),
    ];

    const head = await resolveHeadOidOrNull(paths.workdir, paths.gitDir);
    const headFiles = buildPresetIdentityView({ directories, files: await readCommitFiles({ gitdir: paths.gitDir, commitOid: head }) }).files;
    for (const source of sources) {
        const owned = ownedTargetsOf(source);
        for (const category of SYNC_CATEGORIES.filter(category => source.enabledCategoryIds.includes(category.id))) {
            for (const target of resolveCategoryPaths(category, source.directories)) assertConfinedPath({ boundary: source.liveRoot, absolutePath: target.absolutePath });
        }
        const destinations = [];
        for (const rel of headFiles.keys()) {
            if (!isOwnedPath(owned, rel) || rel.split('/').some(isStagingEntryName) || isChatPublicationArtifactPath(source.directories, rel)) continue;
            const absolutePath = resolveTreePathUnder(source.liveRoot, rel);
            try { assertConfinedPath({ boundary: source.liveRoot, absolutePath }); } catch (error) {
                if (error.code === 'SYNC_UNSAFE_LIVE_PATH') continue;
                throw error;
            }
            destinations.push({ treePath: rel, absolutePath, logicalIdentity: rel, kind: 'file' });
        }
        await assertDistinctFsDestinations({ boundary: source.liveRoot, destinations, operation: 'snapshot existing main' });
    }

    // desired: relative POSIX path within the shadow workdir -> absolute source on disk.
    const desired = new Map();
    for (const source of sources) {
        await collectDesiredFromSource(desired, source.directories, source.enabledCategoryIds, source.liveRoot);
    }
    const kept = await headFilesOutsideSources(paths.workdir, paths.gitDir, sources);
    for (const rel of new Set([...desired.keys(), ...kept.keys()])) await unlinkWorkdirSymlinks(paths.workdir, rel);
    await assertDistinctFsDestinations({ boundary: paths.workdir, destinations: [...new Set([...desired.keys(), ...kept.keys()])].map(rel => ({ treePath: rel, absolutePath: resolveTreePathUnder(paths.workdir, rel), logicalIdentity: rel, kind: 'file' })), operation: 'snapshot workdir' });
    await syncWorkdirToDesired(paths.workdir, desired, kept);
    await restoreKeptFiles(paths.workdir, paths.gitDir, kept);
    return commitIfTreeChanged(paths.workdir, paths.gitDir, deviceLabel, directories);
}

/**
 * Walk the resolved paths of `enabledCategoryIds` under `directories` and add
 * every regular file to `desired`, keyed by its path relative to `liveRoot`.
 *
 * @param {Map<string, string>} desired
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string[]} enabledCategoryIds
 * @param {string} liveRoot
 */
async function collectDesiredFromSource(desired, directories, enabledCategoryIds, liveRoot) {
    const enabled = new Set(enabledCategoryIds);
    const targets = SYNC_CATEGORIES.filter(category => enabled.has(category.id));
    for (const category of targets) {
        for (const resolved of resolveCategoryPaths(category, directories)) {
            assertConfinedPath({ boundary: liveRoot, absolutePath: resolved.absolutePath });
            if (resolved.kind === 'directory') await recoverStagedSwaps(resolved.absolutePath);
            if (!fs.existsSync(resolved.absolutePath)) continue;
            if (resolved.kind === 'file') {
                const rel = toPosixRel(liveRoot, resolved.absolutePath);
                desired.set(rel, resolved.absolutePath);
            } else if (resolved.kind === 'directory') {
                await walkLiveDir(resolved.absolutePath, liveRoot, desired, directories);
            }
        }
    }
}

/**
 * Resolved category targets of one snapshot source, as POSIX paths
 * relative to that source's liveRoot (the same basis as tree paths).
 */
function ownedTargetsOf({ directories, liveRoot, enabledCategoryIds }) {
    const enabled = new Set(enabledCategoryIds);
    return SYNC_CATEGORIES
        .filter(category => enabled.has(category.id))
        .flatMap(category => resolveCategoryPaths(category, directories)
            .map(resolved => ({ kind: resolved.kind, rel: toPosixRel(liveRoot, resolved.absolutePath) })));
}

function isOwnedPath(owned, rel) {
    return owned.some(target => (target.kind === 'file' ? rel === target.rel : rel.startsWith(`${target.rel}/`)));
}

/**
 * HEAD paths no source owns, mapped to their blob oids. Symlink, submodule
 * and unsafe entries are refused by `readCommitFiles` and never kept, so
 * the next snapshot commit does not contain them.
 *
 * @returns {Promise<Map<string, string>>}
 */
async function headFilesOutsideSources(workdir, gitdir, sources) {
    const kept = new Map();
    const headOid = await resolveHeadOidOrNull(workdir, gitdir);
    if (!headOid) return kept;
    const owned = sources.flatMap(ownedTargetsOf);
    for (const [rel, file] of await readCommitFiles({ gitdir, commitOid: headOid })) {
        if (rel.split('/').some(isStagingEntryName) || sources.some(source => isChatPublicationArtifactPath(source.directories, rel))) continue;
        if (!isOwnedPath(owned, rel)) kept.set(rel, file.oid);
    }
    return kept;
}

/**
 * Write each kept HEAD blob into the workdir unless the workdir copy
 * already has that content.
 */
async function restoreKeptFiles(workdir, gitdir, kept) {
    for (const [rel, oid] of kept) {
        // Throws for a path that would leave the workdir; readCommitFiles
        // already drops unsafe tree paths, so this is a second line of defense.
        const dst = resolveTreePathUnder(workdir, rel);
        await unlinkWorkdirSymlinks(workdir, rel);
        if (fs.existsSync(dst) && blobOidOf(await fs.promises.readFile(dst)) === oid) continue;
        await fs.promises.mkdir(path.dirname(dst), { recursive: true });
        await fs.promises.writeFile(dst, await readBlobBytes({ gitdir, oid }));
    }
}

/**
 * Remove the first symlink found along `rel` inside the workdir, so the
 * write that follows creates real directories and files instead of
 * following the link out of the workdir. The workdir is private to sync
 * and a symlink in it is never data; checking out a tree with symlink
 * entries can create one. Removing a symlink never touches its target.
 *
 * @param {string} workdir
 * @param {string} rel POSIX path relative to `workdir`
 */
async function unlinkWorkdirSymlinks(workdir, rel) {
    let current = workdir;
    for (const segment of rel.split('/')) {
        current = path.join(current, segment);
        let stat;
        try {
            stat = await fs.promises.lstat(current);
        } catch (error) {
            if (error.code === 'ENOENT') return;
            throw error;
        }
        if (stat.isSymbolicLink()) {
            console.warn('[sync] removing symlink from the shadow workdir:', current);
            await fs.promises.unlink(current);
            return;
        }
        if (!stat.isDirectory()) return;
    }
}

/**
 * Convert an absolute file path under `liveRoot` into the POSIX-style
 * relative path that isomorphic-git uses for filepaths. `path.relative` keeps
 * the host separator, so we normalize once at this boundary.
 *
 * @param {string} liveRoot
 * @param {string} absolutePath
 * @returns {string}
 */
function toPosixRel(liveRoot, absolutePath) {
    return path.relative(liveRoot, absolutePath).split(path.sep).join('/');
}

/**
 * Recursively walk a live directory, populating `desired` with every regular
 * file beneath it. Nested `.git` directories are skipped wholesale.
 * Symlinks are intentionally not part of supported user data;
 * we `console.warn` so a misconfigured live tree is observable, and
 * we never follow them (which would risk chasing into arbitrary filesystem
 * locations).
 * Staging entries (`.luker-staging-*`) hold half-prepared writes and are neither snapshotted nor deleted.
 *
 * @param {string} absDir
 * @param {string} liveRoot rel-path basis for entries written into `desired`
 * @param {Map<string, string>} desired
 */
async function walkLiveDir(absDir, liveRoot, desired, directories) {
    assertConfinedPath({ boundary: liveRoot, absolutePath: absDir });
    const entries = await fs.promises.readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
        if (isGitMetadataSegment(entry.name) || isStagingEntryName(entry.name)) continue;
        const abs = path.join(absDir, entry.name);
        if (entry.isDirectory()) {
            await walkLiveDir(abs, liveRoot, desired, directories);
        } else if (entry.isFile()) {
            if (isChatPublicationArtifactPath(directories, toPosixRel(liveRoot, abs))) continue;
            assertConfinedPath({ boundary: liveRoot, absolutePath: abs });
            desired.set(toPosixRel(liveRoot, abs), abs);
        } else if (entry.isSymbolicLink()) {
            console.warn('[sync] ignoring symlink at:', abs);
        }
        // other entry kinds (fifos, sockets, block/char devs) silently skipped
        // — not data, never expected under user-root, no need to warn.
    }
}

/**
 * Reconcile the workdir tree against the desired file set: any workdir file
 * not in `desired` is deleted, every desired file is copied in (overwriting
 * if present). Empty directories left behind by deletions are pruned so
 * later `git.listFiles` walks stay tidy. The shadow's `.git` lives outside
 * the workdir (split layout), so this walk has nothing to skip beyond a
 * defensive guard for any stray `.git` inside the worktree.
 *
 * Copies use `fs.copyFile` rather than atomic-rename — the workdir is
 * private to the sync process under mutex so torn writes are
 * not a concern, and `git.add` will read whichever bytes we wrote.
 *
 * @param {string} workdir
 * @param {Map<string, string>} desired
 * @param {Map<string, string>} kept HEAD paths outside every snapshot source; never pruned
 */
async function syncWorkdirToDesired(workdir, desired, kept) {
    if (fs.existsSync(workdir)) {
        await pruneWorkdir(workdir, '', desired, kept);
    }
    for (const [rel, src] of desired) {
        const dst = path.join(workdir, rel);
        // Same-path guard for the SQL-engine flow: the materializer writes
        // user data into the workdir first and the caller then passes
        // `liveRoot: workdir`, so `src` and `dst` resolve to the same file
        // for already-staged entries. Skip the syscall explicitly so the
        // semantics stay platform-portable.
        if (path.resolve(src) === path.resolve(dst)) continue;
        await unlinkWorkdirSymlinks(workdir, rel);
        await fs.promises.mkdir(path.dirname(dst), { recursive: true });
        await fs.promises.copyFile(src, dst);
    }
}

/**
 * Depth-first sweep: delete any file in the workdir whose POSIX relative path
 * is not in `desired`, then `rmdir` directories that end up empty.
 *
 * @param {string} dir
 * @param {string} prefix
 * @param {Map<string, string>} desired
 * @param {Map<string, string>} kept HEAD paths outside every snapshot source; never pruned
 */
async function pruneWorkdir(dir, prefix, desired, kept) {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
        // Defensive: the shadow's .git is a sibling of workdir, not inside it,
        // but skipping any stray .git keeps us aligned with the live walker.
        if (isGitMetadataSegment(entry.name)) continue;
        const abs = path.join(dir, entry.name);
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            await pruneWorkdir(abs, rel, desired, kept);
            const remaining = await fs.promises.readdir(abs);
            if (remaining.length === 0) await fs.promises.rmdir(abs);
        } else if (entry.isFile()) {
            if (!desired.has(rel) && !kept.has(rel)) {
                await fs.promises.unlink(abs);
            }
        }
    }
}

/**
 * Stage the entire workdir, prune stale index entries, then decide whether
 * to commit by comparing the staged index against the HEAD tree.
 *
 * The comparison walks `[TREE({ref: 'HEAD'}), STAGE()]` together. This is
 * safe to do for change detection — unlike `git.statusMatrix`, no WORKDIR
 * walker is involved, so the racy second-precision mtime heuristic that
 * collides on rapid same-second rewrites (see `IsomorphicGitClient.commit-
 * IfChanged`, commit `c4b42855e`) never comes into play. Every comparison
 * is pure tree-oid vs index-oid.
 *
 * When the trees would be identical we skip `git.commit` entirely, so the
 * ODB never accumulates orphan commit objects from no-op snapshots — this
 * matters because the sync subsystem expects to run on a poll interval and
 * isomorphic-git provides no `git gc`. Tree objects that would match an
 * existing tree are content-addressed and re-writing them is a no-op, so
 * the next "real" commit just reuses the prior tree storage anyway.
 *
 * When HEAD does not yet exist (very first snapshot in a fresh shadow),
 * `TREE({ref: 'HEAD'})` resolves to the empty-tree magic oid
 * (`4b825dc6…`); a non-empty index then differs from it and we commit
 * normally. A first snapshot with zero desired files (empty user data on
 * the synced categories) intentionally records nothing: there is no value
 * in an empty-tree initial commit and subsequent snapshots will start the
 * history the moment real content appears.
 *
 * @param {string} workdir
 * @param {string} gitdir
 * @param {string} [deviceLabel]
 * @returns {Promise<{ committed: boolean, oid: string | null }>}
 */
async function commitIfTreeChanged(workdir, gitdir, deviceLabel, directories) {
    const tracked = new Set();
    await collectWorkdirFiles(workdir, '', tracked, directories);
    for (const filepath of tracked) {
        await git.add({ fs: atomicFs, dir: workdir, gitdir, filepath });
    }
    for (const filepath of await git.listFiles({ fs: atomicFs, dir: workdir, gitdir })) {
        if (!tracked.has(filepath)) {
            await git.remove({ fs: atomicFs, dir: workdir, gitdir, filepath });
        }
    }

    const previousHeadOid = await resolveHeadOidOrNull(workdir, gitdir);
    if (!(await indexDiffersFromHeadTree(workdir, gitdir, previousHeadOid))) {
        return { committed: false, oid: previousHeadOid };
    }

    const now = new Date(Date.now());
    const signature = { timestamp: Math.floor(now.getTime() / 1000), timezoneOffset: now.getTimezoneOffset() };
    const message = `local snapshot ${now.toISOString()}`;
    const newOid = await git.commit({ fs: atomicFs, dir: workdir, gitdir, message,
        author: { ...authorForDevice(deviceLabel), ...signature }, committer: { ...SHADOW_AUTHOR, ...signature } });
    return { committed: true, oid: newOid };
}

/**
 * Enumerate every regular file under the workdir as POSIX-style paths
 * relative to it, skipping nested `.git` directories defensively. Symlinks
 * are intentionally excluded so the stage-then-prune symmetry holds:
 * `pruneWorkdir` only deletes `entry.isFile()`, so anything we stage here
 * that isn't a regular file would commit but never get cleaned up,
 * producing index ↔ workdir drift on the next snapshot.
 *
 * @param {string} dir
 * @param {string} prefix
 * @param {Set<string>} out
 */
async function collectWorkdirFiles(dir, prefix, out, directories) {
    if (!fs.existsSync(dir)) return;
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
        if (isGitMetadataSegment(entry.name) || isStagingEntryName(entry.name)) continue;
        const abs = path.join(dir, entry.name);
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            await collectWorkdirFiles(abs, rel, out, directories);
        } else if (entry.isFile()) {
            if (isChatPublicationArtifactPath(directories, rel)) continue;
            out.add(rel);
        }
        // symlinks and other non-file entries skipped (see prune symmetry above).
    }
}

/**
 * Return true iff the staged index would produce a different tree from
 * HEAD's tree. Walks `[TREE(HEAD), STAGE]` together and reports a diff on
 * the first path whose presence-and-oid pair differs across the two sides.
 *
 * No WORKDIR walker is involved, so this is immune to the racy-git
 * size+mtime heuristic that makes `statusMatrix` unreliable for change
 * detection. When HEAD is absent the TREE walker reports the empty tree
 * (isomorphic-git GitWalkerRepo line ~4380), so this function correctly
 * reports `true` whenever the new index has any entries.
 *
 * @param {string} dir
 * @param {string} gitdir
 * @returns {Promise<boolean>}
 */
async function indexDiffersFromHeadTree(dir, gitdir, headOid) {
    /** @type {Map<string, string>} */
    const stagedFiles = new Map();
    await git.walk({
        fs: atomicFs,
        dir,
        gitdir,
        trees: [git.STAGE()],
        map: async (filepath, [stage]) => {
            if (!stage || filepath === '.') return;
            const stageType = await stage.type();
            if (stageType !== 'blob') return;
            stagedFiles.set(filepath, await stage.oid());
        },
    });

    if (!headOid) {
        return stagedFiles.size > 0;
    }

    // Read HEAD's tree via raw object parsing rather than git.TREE({ ref: 'HEAD' })
    // so a hostile/legacy HEAD tree carrying unsafe entries (e.g. `..` or `.git`)
    // never blocks writing a clean snapshot commit.
    const { files: headFiles, rejected } = await readCommitEntries({ gitdir, commitOid: headOid });
    for (const entry of rejected.values()) {
        if (entry.mode !== '160000') {
            return true;
        }
    }

    if (headFiles.size !== stagedFiles.size) {
        return true;
    }
    for (const [filepath, stageOid] of stagedFiles) {
        const headEntry = headFiles.get(filepath);
        if (!headEntry || headEntry.oid !== stageOid) {
            return true;
        }
    }
    return false;
}

/**
 * @param {string} dir
 * @param {string} gitdir
 * @returns {Promise<string | null>}
 */
async function resolveHeadOidOrNull(dir, gitdir) {
    try {
        return await git.resolveRef({ fs: atomicFs, dir, gitdir, ref: 'HEAD' });
    } catch {
        return null;
    }
}
