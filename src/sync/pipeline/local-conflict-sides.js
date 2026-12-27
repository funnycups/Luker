import fs from 'node:fs';
import path from 'node:path';
import git from 'isomorphic-git';
import writeFileAtomic from 'write-file-atomic';

import { getShadowPaths } from '../shadow.js';
import { atomicFs } from './atomic-fs.js';
import { CONFLICTS_PATH, conflictRecordVersion, readEntries } from './conflict-records.js';
import { readCommitFiles } from './git-tree.js';

/**
 * Local-only mapping from active conflict record fingerprint to which side
 * (`ours` or `theirs`) originated from this device's branch before the merge.
 * Kept beside the shadow repo outside Git objects so deterministic merge
 * commits remain identical across devices while the UI can still label local
 * versus remote/cloud versions reliably.
 */
export const LOCAL_CONFLICT_SIDES_FILENAME = 'local-conflict-sides.json';
const RECORD_VERSION = 1;
const OID_PATTERN = /^[a-f0-9]{40}$/;

const isSide = value => value === 'ours' || value === 'theirs';
const isSideMap = value => !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([key, side]) => OID_PATTERN.test(key) && isSide(side));

/**
 * @param {{ userRoot: string, backendId: string }} args
 * @returns {string}
 */
export function localConflictSidesPath({ userRoot, backendId }) {
    return path.join(getShadowPaths({ userRoot, peerId: backendId }).peerDir, LOCAL_CONFLICT_SIDES_FILENAME);
}

/**
 * @param {{ userRoot: string, backendId: string }} args
 * @returns {Record<string, 'ours' | 'theirs'>}
 */
export function readLocalConflictSides({ userRoot, backendId }) {
    const file = localConflictSidesPath({ userRoot, backendId });
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return {};
        throw error;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== RECORD_VERSION || !isSideMap(parsed.entries)) {
        throw new Error(`local conflict side record at ${file} has an unexpected shape`);
    }
    return { ...parsed.entries };
}

/**
 * @param {{ userRoot: string, backendId: string, sides: Record<string, 'ours' | 'theirs'> }} args
 */
export async function writeLocalConflictSides({ userRoot, backendId, sides }) {
    if (!isSideMap(sides)) {
        throw new TypeError(`local conflict side record: invalid sides ${JSON.stringify(sides)}`);
    }
    const file = localConflictSidesPath({ userRoot, backendId });
    if (Object.keys(sides).length === 0) {
        await fs.promises.rm(file, { force: true });
        return;
    }
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const sorted = Object.fromEntries(Object.keys(sides).sort().map(key => [key, sides[key]]));
    await writeFileAtomic(file, JSON.stringify({ version: RECORD_VERSION, entries: sorted }), { encoding: 'utf8' });
}

async function isDescendentOrMissing({ gitdir, oid, ancestor }) {
    try {
        return await git.isDescendent({ fs: atomicFs, gitdir, oid, ancestor });
    } catch (error) {
        if (error?.code === 'NotFoundError') return false;
        throw error;
    }
}

async function inferLocalSide({ gitdir, localHead, mergeParents }) {
    if (!localHead || !Array.isArray(mergeParents) || mergeParents.length < 2) return null;
    const [oursParent, theirsParent] = mergeParents;
    if (!oursParent || !theirsParent || oursParent === theirsParent) return null;
    if (localHead === oursParent) return 'ours';
    if (localHead === theirsParent) return 'theirs';
    const [oursDescendent, theirsDescendent] = await Promise.all([
        isDescendentOrMissing({ gitdir, oid: localHead, ancestor: oursParent }),
        isDescendentOrMissing({ gitdir, oid: localHead, ancestor: theirsParent }),
    ]);
    if (oursDescendent && !theirsDescendent) return 'ours';
    if (theirsDescendent && !oursDescendent) return 'theirs';
    return null;
}

function sameSideMap(a, b) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(key => a[key] === b[key]);
}

/**
 * Reconcile the local-only conflict side map against the active conflict
 * records of `target`. Resolved conflicts are pruned automatically, existing
 * attributions are preserved, and newly seen conflicts are attributed by
 * comparing `localHead` against each record's `mergeParents`.
 *
 * @param {{ userRoot: string, backendId: string, gitdir: string, target: string, localHead?: string | null }} args
 */
export async function recordLocalConflictSides({ userRoot, backendId, gitdir, target, localHead = null }) {
    const files = await readCommitFiles({ gitdir, commitOid: target });
    let records;
    try {
        records = await readEntries({ gitdir, files, path: CONFLICTS_PATH, kind: 'conflicts' });
    } catch (error) {
        if (error?.code === 'PENDING_DOCUMENT_INVALID') return;
        throw error;
    }
    const existing = readLocalConflictSides({ userRoot, backendId });
    /** @type {Record<string, 'ours' | 'theirs'>} */
    const next = {};
    for (const record of Object.values(records)) {
        const fingerprint = conflictRecordVersion(record);
        if (existing[fingerprint]) {
            next[fingerprint] = existing[fingerprint];
            continue;
        }
        const inferred = await inferLocalSide({ gitdir, localHead, mergeParents: record.mergeParents });
        if (inferred) next[fingerprint] = inferred;
    }
    if (!sameSideMap(existing, next)) {
        await writeLocalConflictSides({ userRoot, backendId, sides: next });
    }
}
