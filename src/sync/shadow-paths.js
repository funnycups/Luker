import path from 'node:path';

export const PEER_ID_PATTERN = /^[A-Za-z0-9._@-]+$/;
// downstream-limit(storage): POSIX ext4, APFS, and NTFS 255-byte single filename component limit
export const MAX_FILE_NAME_BYTES = 255;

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
