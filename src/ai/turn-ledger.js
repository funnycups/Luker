import { InvalidArgumentError, NotFoundError } from '../storage/errors.js';
import { getNamedDocRepo } from '../storage/index.js';
import { assertSafeRepoName, assertSafeRepoNameShape } from '../storage/name-validation.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { runGatedWrite } from '../sync/in-progress-gate.js';
import { unpinTrashEntry } from '../trash/service.js';
import {
    buildResourceUnifiedDiff,
    canonicalizeForDiff,
    computeThreeWayRevert,
} from './diff-revert.js';
import { withOwnerVfsWriteLock } from './vfs/path-utils.js';

export const RESERVED_LEDGER_PREFIX = '__luker_ai_turn_';

const GLOBAL_STATE_BUCKET = 'globalStates';
const TURN_INDEX_DOC_NAME = `${RESERVED_LEDGER_PREFIX}index`;
// downstream-limit(storage): SQLite and filesystem globalStates retention ceiling bounding per-user turn snapshot growth and LAN sync pack size
const DEFAULT_MAX_STORED_TURNS = 100;

function assertValidOwner(owner, { requireUserRoot = false } = {}) {
    if (!owner || typeof owner.handle !== 'string' || !owner.handle.trim()) {
        throw new InvalidArgumentError('turn-ledger: owner.handle must be a non-empty string');
    }
    if (requireUserRoot) {
        const root = owner.directories?.root;
        if (typeof root !== 'string' || !root.trim()) {
            throw new InvalidArgumentError('turn-ledger: owner.directories.root must be a non-empty string');
        }
    }
}

function validateTurnId(turnId) {
    const canonical = assertSafeRepoNameShape(turnId, { field: 'turnId', extension: '' });
    if (canonical === 'index') {
        throw new InvalidArgumentError('turn-ledger: turnId "index" is reserved');
    }
    assertSafeRepoName(`${RESERVED_LEDGER_PREFIX}${canonical}`, { field: 'turnDocName', extension: '' });
    return canonical;
}

function turnDocName(turnId) {
    return `${RESERVED_LEDGER_PREFIX}${turnId}`;
}

function activeTurnKey(handle, turnId) {
    return `${handle}\0${turnId}`;
}

function cloneSnapshot(kind, rawSnapshot) {
    const resolved = typeof rawSnapshot === 'function' ? rawSnapshot() : rawSnapshot;
    if (!resolved || typeof resolved !== 'object') {
        throw new InvalidArgumentError('turn-ledger: snapshot must be an object with { existed, value }');
    }
    const snapshotKind = resolved.kind ?? kind;
    if (snapshotKind !== 'json' && snapshotKind !== 'text') {
        throw new InvalidArgumentError(`turn-ledger: unsupported snapshot kind "${snapshotKind}"`);
    }
    const existed = Boolean(resolved.existed);
    if (!existed) {
        return { existed: false, kind: snapshotKind, value: null };
    }
    if (snapshotKind === 'text') {
        return { existed: true, kind: 'text', value: String(resolved.value ?? '') };
    }
    if (resolved.value === undefined) {
        throw new InvalidArgumentError('turn-ledger: existing json snapshot must define value');
    }
    return {
        existed: true,
        kind: 'json',
        value: JSON.parse(JSON.stringify(resolved.value)),
    };
}

function classifyAction(beforeSnapshot, afterSnapshot) {
    if (!beforeSnapshot.existed && afterSnapshot.existed) {
        return 'add';
    }
    if (beforeSnapshot.existed && !afterSnapshot.existed) {
        return 'delete';
    }
    return 'modify';
}

function isNetNoop(beforeSnapshot, afterSnapshot) {
    if (!beforeSnapshot.existed && !afterSnapshot.existed) {
        return true;
    }
    if (beforeSnapshot.existed !== afterSnapshot.existed) {
        return false;
    }
    return canonicalizeForDiff(beforeSnapshot.kind, beforeSnapshot.value)
        === canonicalizeForDiff(afterSnapshot.kind, afterSnapshot.value);
}

function isSkillRootResourceId(resourceId) {
    if (!resourceId.startsWith('skill:')) return false;
    const slashIdx = resourceId.lastIndexOf('/');
    if (slashIdx < 0) return false;
    try {
        return decodeURIComponent(resourceId.slice(slashIdx + 1)) === 'SKILL.md';
    } catch {
        return resourceId.slice(slashIdx + 1) === 'SKILL.md';
    }
}

function extractChatFloorIndex(resourceId) {
    if (!resourceId.startsWith('chat_floor:')) return null;
    const hashIdx = resourceId.lastIndexOf('#');
    if (hashIdx < 0) return null;
    const n = Number(resourceId.slice(hashIdx + 1));
    return Number.isFinite(n) ? n : null;
}

/**
 * Compute topological apply priority for a planned revert action so that:
 * - Deletions always remove child resources before their parent containers
 *   (and higher-indexed chat floors before lower-indexed ones).
 * - Restores/writes always materialize parent containers before their children
 *   (and lower-indexed chat floors before higher-indexed ones).
 */
function revertApplyPriority(item) {
    const id = String(item?.resourceId || '');
    const isDelete = item?.action === 'delete';

    if (id.startsWith('trash_delete:')) {
        return 5;
    }

    const isLeafChild = id.startsWith('wb_entry:')
        || id.startsWith('bound_preset_state:')
        || id.startsWith('state:preset:')
        || id.startsWith('theme_css:')
        || id.startsWith('card_app_file:')
        || id.startsWith('card_app_bin:')
        || (id.startsWith('skill:') && !isSkillRootResourceId(id));
    const isSkillRoot = isSkillRootResourceId(id);
    const isContainerParent = id.startsWith('wb_meta:')
        || id.startsWith('bound_preset:')
        || id.startsWith('preset:')
        || id.startsWith('theme:')
        || id.startsWith('card:')
        || id.startsWith('group:');

    if (id.startsWith('chat_floor:')) {
        return isDelete ? 24 : 22;
    }
    if (id.startsWith('floor_state:') || id.startsWith('floor_state_log:')) {
        return isDelete ? 25 : 28;
    }
    if (id.startsWith('state:chat:')) {
        return 26;
    }
    if (id.startsWith('mg_node:')) {
        return isDelete ? 28 : 27;
    }
    if (id.startsWith('mg_edges:')) {
        return isDelete ? 27 : 28;
    }

    if (isDelete) {
        if (isLeafChild) return 10;
        if (isSkillRoot) return 20;
        if (isContainerParent) return 40;
        return 30;
    }

    if (isContainerParent) return 10;
    if (isSkillRoot) return 20;
    if (isLeafChild) return 40;
    return 30;
}

function sortPlannedRevertApplies(entries) {
    return entries
        .map((item, idx) => ({ item, idx }))
        .sort((a, b) => {
            const pa = revertApplyPriority(a.item);
            const pb = revertApplyPriority(b.item);
            if (pa !== pb) return pa - pb;
            if (a.item.action === b.item.action) {
                const fa = extractChatFloorIndex(String(a.item.resourceId || ''));
                const fb = extractChatFloorIndex(String(b.item.resourceId || ''));
                if (fa !== null && fb !== null && fa !== fb) {
                    return a.item.action === 'delete' ? fb - fa : fa - fb;
                }
            }
            return a.idx - b.idx;
        })
        .map(x => x.item);
}

/**
 * Create a server-side turn ledger manager that coalesces per-turn resource
 * mutations, persists non-empty turn records to NamedDocRepo (`globalStates`),
 * prunes oldest records beyond `maxStoredTurns`, and executes three-way reverts.
 *
 * @param {{ maxStoredTurns?: number }} [options]
 */
export function createTurnLedgerManager({
    maxStoredTurns = DEFAULT_MAX_STORED_TURNS,
} = {}) {
    if (!Number.isInteger(maxStoredTurns) || maxStoredTurns < 1) {
        throw new InvalidArgumentError('createTurnLedgerManager: maxStoredTurns must be a positive integer');
    }

    /** @type {Map<string, { handle: string, sessionId: string, turnId: string, tabId: string | null, startedAt: string, inFlightOps: number, evictOnIdle: boolean, mutations: Map<string, any> }>} */
    const activeTurns = new Map();

    function evictUserActiveTurns(handle) {
        if (typeof handle !== 'string' || !handle) return 0;
        let removed = 0;
        for (const [key, entry] of activeTurns.entries()) {
            if (entry.handle === handle) {
                activeTurns.delete(key);
                removed += 1;
            }
        }
        return removed;
    }

    function evictTabActiveTurns(handle, tabId) {
        if (typeof handle !== 'string' || !handle || typeof tabId !== 'string' || !tabId) return 0;
        let removed = 0;
        for (const [key, entry] of activeTurns.entries()) {
            if (entry.handle === handle && entry.tabId === tabId) {
                if (entry.inFlightOps > 0) {
                    entry.evictOnIdle = true;
                } else {
                    activeTurns.delete(key);
                    removed += 1;
                }
            }
        }
        return removed;
    }

    function evictSessionActiveTurns(handle, sessionId) {
        if (typeof handle !== 'string' || !handle || typeof sessionId !== 'string' || !sessionId) return 0;
        let removed = 0;
        for (const [key, entry] of activeTurns.entries()) {
            if (entry.handle === handle && entry.sessionId === sessionId) {
                if (entry.inFlightOps > 0) {
                    entry.evictOnIdle = true;
                } else {
                    activeTurns.delete(key);
                    removed += 1;
                }
            }
        }
        return removed;
    }

    function beginTurnOperation(handle, turnId) {
        if (typeof handle !== 'string' || !handle || typeof turnId !== 'string' || !turnId) return;
        const entry = activeTurns.get(activeTurnKey(handle, turnId));
        if (entry) {
            entry.inFlightOps += 1;
        }
    }

    function listActiveTurnMutationsByPrefix(owner, { turnId, prefix } = {}) {
        if (!owner || typeof owner.handle !== 'string' || !owner.handle.trim()) return [];
        if (typeof turnId !== 'string' || !turnId.trim() || typeof prefix !== 'string') return [];
        let canonicalTurnId;
        try {
            canonicalTurnId = validateTurnId(turnId);
        } catch {
            return [];
        }
        const activeTurn = activeTurns.get(activeTurnKey(owner.handle, canonicalTurnId));
        if (!activeTurn) return [];
        const out = [];
        for (const [resourceId, mutation] of activeTurn.mutations.entries()) {
            if (resourceId.startsWith(prefix)) {
                out.push({
                    resourceId,
                    beforeSnapshot: cloneSnapshot(mutation.kind, mutation.beforeSnapshot),
                });
            }
        }
        return out;
    }

    function endTurnOperation(handle, turnId, { isTabConnected } = {}) {
        if (typeof handle !== 'string' || !handle || typeof turnId !== 'string' || !turnId) return;
        const key = activeTurnKey(handle, turnId);
        const entry = activeTurns.get(key);
        if (!entry) return;
        entry.inFlightOps = Math.max(0, entry.inFlightOps - 1);
        if (entry.inFlightOps === 0 && entry.evictOnIdle) {
            if (entry.tabId && typeof isTabConnected === 'function' && isTabConnected(entry.tabId)) {
                entry.evictOnIdle = false;
                return;
            }
            activeTurns.delete(key);
        }
    }

    /**
     * Initialize an in-memory active turn tracker for the given owner and turnId.
     *
     * @param {{ handle: string, directories?: { root?: string } }} owner
     * @param {{ sessionId?: string, turnId: string, tabId?: string | null }} params
     */
    function beginTurn(owner, { sessionId = '', turnId, tabId = null } = {}) {
        assertValidOwner(owner);
        const canonicalTurnId = validateTurnId(turnId);
        const key = activeTurnKey(owner.handle, canonicalTurnId);
        if (activeTurns.has(key)) {
            throw new Error(`turn-ledger: turn "${canonicalTurnId}" is already active`);
        }

        const startedAt = new Date().toISOString();
        const entry = {
            handle: owner.handle,
            sessionId: String(sessionId ?? ''),
            turnId: canonicalTurnId,
            tabId: tabId ?? null,
            startedAt,
            inFlightOps: 0,
            evictOnIdle: false,
            persistedOnDisk: false,
            mutations: new Map(),
        };
        activeTurns.set(key, entry);

        return {
            sessionId: entry.sessionId,
            turnId: entry.turnId,
            tabId: entry.tabId,
            startedAt: entry.startedAt,
        };
    }

    /**
     * Record a mutation within an active turn. Captures `beforeSnapshot` (T0)
     * only on the first touch of `resourceId` within `turnId`, and updates
     * `afterSnapshot` (T1) on every subsequent touch.
     *
     * @param {{ handle: string }} owner
     * @param {{
     *   turnId: string,
     *   resourceId: string,
     *   path: string,
     *   label: string,
     *   kind: 'json' | 'text',
     *   readBefore?: { existed: boolean, kind?: 'json' | 'text', value: any } | (() => { existed: boolean, kind?: 'json' | 'text', value: any }),
     *   readAfter: { existed: boolean, kind?: 'json' | 'text', value: any } | (() => { existed: boolean, kind?: 'json' | 'text', value: any }),
     * }} params
     */
    function recordMutation(owner, { turnId, resourceId, path, label, kind, readBefore, readAfter } = {}) {
        assertValidOwner(owner);
        const canonicalTurnId = validateTurnId(turnId);
        if (typeof resourceId !== 'string' || !resourceId.trim()) {
            throw new InvalidArgumentError('turn-ledger: resourceId must be a non-empty string');
        }
        if (kind !== 'json' && kind !== 'text') {
            throw new InvalidArgumentError(`turn-ledger: unsupported mutation kind "${kind}"`);
        }

        const key = activeTurnKey(owner.handle, canonicalTurnId);
        const activeTurn = activeTurns.get(key);
        if (!activeTurn) {
            throw new Error(`turn-ledger: turn "${canonicalTurnId}" is not active for handle "${owner.handle}"`);
        }

        const existing = activeTurn.mutations.get(resourceId);
        const afterSnapshot = cloneSnapshot(kind, readAfter);

        if (!existing) {
            const beforeSnapshot = cloneSnapshot(kind, readBefore);
            activeTurn.mutations.set(resourceId, {
                resourceId,
                path: String(path || ''),
                label: String(label || path || resourceId),
                kind,
                beforeSnapshot,
                afterSnapshot,
            });
        } else {
            existing.afterSnapshot = afterSnapshot;
            if (path) existing.path = String(path);
            if (label) existing.label = String(label);
        }
    }

    function buildCoalescedTurnPayload(activeTurn) {
        const changes = [];
        const persistedRecords = [];

        for (const mutation of activeTurn.mutations.values()) {
            if (isNetNoop(mutation.beforeSnapshot, mutation.afterSnapshot)) {
                continue;
            }
            const action = classifyAction(mutation.beforeSnapshot, mutation.afterSnapshot);
            const unifiedDiff = buildResourceUnifiedDiff({
                path: mutation.path,
                beforeSnapshot: mutation.beforeSnapshot,
                afterSnapshot: mutation.afterSnapshot,
            });
            changes.push({
                resourceId: mutation.resourceId,
                path: mutation.path,
                label: mutation.label,
                action,
                unifiedDiff,
            });
            persistedRecords.push({
                resourceId: mutation.resourceId,
                path: mutation.path,
                label: mutation.label,
                kind: mutation.kind,
                action,
                beforeSnapshot: mutation.beforeSnapshot,
                afterSnapshot: mutation.afterSnapshot,
                unifiedDiff,
            });
        }

        return { changes, persistedRecords };
    }

    async function persistTurnDocAndIndex(owner, activeTurn, persistedRecords, { status = 'finalized', timestamp } = {}) {
        assertWritable();
        assertValidOwner(owner, { requireUserRoot: true });

        const canonicalTurnId = activeTurn.turnId;
        const ts = timestamp || new Date().toISOString();
        const turnDoc = {
            version: 1,
            turnId: canonicalTurnId,
            sessionId: activeTurn.sessionId,
            tabId: activeTurn.tabId,
            status,
            startedAt: activeTurn.startedAt,
            updatedAt: ts,
            finalizedAt: status === 'finalized' ? ts : null,
            records: persistedRecords,
        };

        await withOwnerVfsWriteLock(owner, async () => {
            await runGatedWrite(
                { userRoot: owner.directories.root, handle: owner.handle },
                async () => {
                    const repo = getNamedDocRepo();
                    await repo.save(owner.handle, GLOBAL_STATE_BUCKET, turnDocName(canonicalTurnId), turnDoc);

                    const existingIndex = await repo.get(owner.handle, GLOBAL_STATE_BUCKET, TURN_INDEX_DOC_NAME);
                    const turns = Array.isArray(existingIndex?.turns)
                        ? existingIndex.turns.filter(entry => entry && entry.turnId !== canonicalTurnId)
                        : [];

                    turns.push({
                        turnId: canonicalTurnId,
                        sessionId: activeTurn.sessionId,
                        status,
                        updatedAt: ts,
                        finalizedAt: status === 'finalized' ? ts : null,
                    });

                    while (turns.length > maxStoredTurns) {
                        const evicted = turns.shift();
                        if (evicted?.turnId) {
                            const evictedDoc = await repo.get(owner.handle, GLOBAL_STATE_BUCKET, turnDocName(evicted.turnId));
                            if (Array.isArray(evictedDoc?.records)) {
                                for (const rec of evictedDoc.records) {
                                    const rid = String(rec?.resourceId || '');
                                    if (!rid.startsWith('trash_delete:')) continue;
                                    try {
                                        const tokenId = decodeURIComponent(rid.slice('trash_delete:'.length));
                                        await unpinTrashEntry(owner, tokenId);
                                    } catch (unpinErr) {
                                        console.error('[turn-ledger] Failed to unpin evicted trash entry:', unpinErr?.message || unpinErr);
                                    }
                                }
                            }
                            await repo.delete(owner.handle, GLOBAL_STATE_BUCKET, turnDocName(evicted.turnId));
                        }
                    }

                    await repo.save(owner.handle, GLOBAL_STATE_BUCKET, TURN_INDEX_DOC_NAME, {
                        version: 1,
                        turns,
                    });
                },
            );
        });

        activeTurn.persistedOnDisk = true;
    }

    async function deleteTurnDocAndIndexEntry(owner, canonicalTurnId) {
        assertWritable();
        assertValidOwner(owner, { requireUserRoot: true });

        await withOwnerVfsWriteLock(owner, async () => {
            await runGatedWrite(
                { userRoot: owner.directories.root, handle: owner.handle },
                async () => {
                    const repo = getNamedDocRepo();
                    await repo.delete(owner.handle, GLOBAL_STATE_BUCKET, turnDocName(canonicalTurnId));

                    const existingIndex = await repo.get(owner.handle, GLOBAL_STATE_BUCKET, TURN_INDEX_DOC_NAME);
                    if (!Array.isArray(existingIndex?.turns)) {
                        return;
                    }
                    const nextTurns = existingIndex.turns.filter(entry => entry && entry.turnId !== canonicalTurnId);
                    if (nextTurns.length !== existingIndex.turns.length) {
                        await repo.save(owner.handle, GLOBAL_STATE_BUCKET, TURN_INDEX_DOC_NAME, {
                            version: 1,
                            turns: nextTurns,
                        });
                    }
                },
            );
        });
    }

    /**
     * Incrementally persist an active turn's coalesced mutations to disk while
     * keeping the turn open for further tool calls. If earlier mutations were
     * reverted back to net no-op within the same turn, removes any previously
     * written in-progress snapshot.
     *
     * @param {{ handle: string, directories?: { root?: string } }} owner
     * @param {{ sessionId?: string, turnId: string }} params
     * @returns {Promise<{ turnId: string, status: 'in_progress', changes: Array<{ resourceId: string, path: string, label: string, action: 'add' | 'modify' | 'delete', unifiedDiff: string }> }>}
     */
    async function checkpointTurn(owner, { sessionId, turnId } = {}) {
        assertValidOwner(owner);
        const canonicalTurnId = validateTurnId(turnId);
        const key = activeTurnKey(owner.handle, canonicalTurnId);
        const activeTurn = activeTurns.get(key);
        if (!activeTurn) {
            throw new Error(`turn-ledger: turn "${canonicalTurnId}" is not active for handle "${owner.handle}"`);
        }
        if (sessionId !== undefined && activeTurn.sessionId && String(sessionId) !== activeTurn.sessionId) {
            throw new InvalidArgumentError(
                `turn-ledger: sessionId mismatch for turn "${canonicalTurnId}" (expected "${activeTurn.sessionId}", got "${sessionId}")`,
            );
        }

        const { changes, persistedRecords } = buildCoalescedTurnPayload(activeTurn);
        if (changes.length === 0) {
            if (activeTurn.persistedOnDisk) {
                await deleteTurnDocAndIndexEntry(owner, canonicalTurnId);
                activeTurn.persistedOnDisk = false;
            }
            return { turnId: canonicalTurnId, status: 'in_progress', changes: [] };
        }

        await persistTurnDocAndIndex(owner, activeTurn, persistedRecords, {
            status: 'in_progress',
            timestamp: new Date().toISOString(),
        });

        return { turnId: canonicalTurnId, status: 'in_progress', changes };
    }

    /**
     * Finalize an active turn, coalescing mutations and dropping net no-ops.
     * When `changes.length === 0`, performs zero disk writes (or cleans up any
     * earlier in-progress checkpoint that became a net no-op) and emits no sync
     * dirty notifications. When `changes.length > 0`, persists the turn doc and
     * updates the bounded index under `assertWritable()` + `runGatedWrite`.
     *
     * @param {{ handle: string, directories?: { root?: string } }} owner
     * @param {{ sessionId?: string, turnId: string }} params
     * @returns {Promise<{ turnId: string, changes: Array<{ resourceId: string, path: string, label: string, action: 'add' | 'modify' | 'delete', unifiedDiff: string }> }>}
     */
    async function finalizeTurn(owner, { sessionId, turnId } = {}) {
        assertValidOwner(owner);
        const canonicalTurnId = validateTurnId(turnId);
        const key = activeTurnKey(owner.handle, canonicalTurnId);
        const activeTurn = activeTurns.get(key);
        if (!activeTurn) {
            throw new Error(`turn-ledger: turn "${canonicalTurnId}" is not active for handle "${owner.handle}"`);
        }
        if (sessionId !== undefined && activeTurn.sessionId && String(sessionId) !== activeTurn.sessionId) {
            throw new InvalidArgumentError(
                `turn-ledger: sessionId mismatch for turn "${canonicalTurnId}" (expected "${activeTurn.sessionId}", got "${sessionId}")`,
            );
        }

        activeTurns.delete(key);

        const { changes, persistedRecords } = buildCoalescedTurnPayload(activeTurn);

        if (changes.length === 0) {
            if (activeTurn.persistedOnDisk) {
                await deleteTurnDocAndIndexEntry(owner, canonicalTurnId);
                activeTurn.persistedOnDisk = false;
            }
            return { turnId: canonicalTurnId, changes: [] };
        }

        await persistTurnDocAndIndex(owner, activeTurn, persistedRecords, {
            status: 'finalized',
            timestamp: new Date().toISOString(),
        });

        return { turnId: canonicalTurnId, changes };
    }

    /**
     * Read a persisted turn record by `turnId`.
     *
     * @param {{ handle: string }} owner
     * @param {string} turnId
     */
    async function getTurn(owner, turnId) {
        assertValidOwner(owner);
        const canonicalTurnId = validateTurnId(turnId);
        return getNamedDocRepo().get(owner.handle, GLOBAL_STATE_BUCKET, turnDocName(canonicalTurnId));
    }

    /**
     * Read public turn metadata and unified-diff change summary for an active or
     * persisted turn without exposing raw before/after snapshots.
     *
     * @param {{ handle: string }} owner
     * @param {string} turnId
     */
    async function getTurnSummary(owner, turnId) {
        assertValidOwner(owner);
        const canonicalTurnId = validateTurnId(turnId);
        const activeTurn = activeTurns.get(activeTurnKey(owner.handle, canonicalTurnId));
        if (activeTurn) {
            const { changes } = buildCoalescedTurnPayload(activeTurn);
            return {
                turnId: canonicalTurnId,
                sessionId: activeTurn.sessionId,
                status: 'in_progress',
                startedAt: activeTurn.startedAt,
                updatedAt: new Date().toISOString(),
                finalizedAt: null,
                changes,
            };
        }
        const turnDoc = await getTurn(owner, canonicalTurnId);
        if (!turnDoc || !Array.isArray(turnDoc.records)) {
            return null;
        }
        return {
            turnId: canonicalTurnId,
            sessionId: String(turnDoc.sessionId || ''),
            status: turnDoc.status === 'in_progress' ? 'in_progress' : 'finalized',
            startedAt: turnDoc.startedAt || null,
            updatedAt: turnDoc.updatedAt || turnDoc.finalizedAt || null,
            finalizedAt: turnDoc.finalizedAt || null,
            changes: turnDoc.records.map(r => ({
                resourceId: r.resourceId,
                path: r.path,
                label: r.label,
                action: r.action,
                unifiedDiff: r.unifiedDiff,
            })),
        };
    }

    /**
     * Revert a persisted turn (or a subset of `resourceIds`) atomically via
     * validate-then-apply inside a single `runGatedWrite` lock:
     * - Preflight (read-only): compute three-way revert decisions and
     *   parent/child survival checks across all target records. If ANY record
     *   produces a conflict, abort immediately with zero disk writes.
     * - Apply: persist every planned mutation in reverse order.
     *
     * @param {{ handle: string, directories?: { root?: string } }} owner
     * @param {{
     *   turnId: string,
     *   resourceIds?: string[],
     *   readResourceState: (record: any) => Promise<{ existed: boolean, kind?: 'json' | 'text', value: any }> | { existed: boolean, kind?: 'json' | 'text', value: any },
     *   preflightResourceState?: (params: { resourceId: string, path: string, label: string, kind: 'json' | 'text', action: 'write' | 'delete', nextValue?: any, record: any, plannedDeletes: Set<string> }) => Promise<{ status: 'conflict', reason?: string } | void> | { status: 'conflict', reason?: string } | void,
     *   applyResourceState: (params: { resourceId: string, path: string, label: string, kind: 'json' | 'text', action: 'write' | 'delete', nextValue?: any, record: any }) => Promise<void> | void,
     * }} params
     * @returns {Promise<{ ok: boolean, reverted: string[], skippedNoop: string[], conflicts: Array<{ resourceId: string, path: string, label: string, reason: string, conflicts?: Array<{ line: number, current: string[], expected: string[], target: string[] }> }> }>}
     */
    async function revertTurn(owner, { turnId, resourceIds, readResourceState, preflightResourceState = null, applyResourceState } = {}) {
        assertWritable();
        assertValidOwner(owner, { requireUserRoot: true });
        const canonicalTurnId = validateTurnId(turnId);

        if (typeof readResourceState !== 'function') {
            throw new InvalidArgumentError('turn-ledger.revertTurn: readResourceState must be a function');
        }
        if (typeof applyResourceState !== 'function') {
            throw new InvalidArgumentError('turn-ledger.revertTurn: applyResourceState must be a function');
        }

        const repo = getNamedDocRepo();
        const turnDoc = await repo.get(owner.handle, GLOBAL_STATE_BUCKET, turnDocName(canonicalTurnId));
        if (!turnDoc || !Array.isArray(turnDoc.records)) {
            throw new NotFoundError('turn-ledger', { handle: owner.handle, turnId: canonicalTurnId });
        }
        activeTurns.delete(activeTurnKey(owner.handle, canonicalTurnId));

        const filterSet = Array.isArray(resourceIds) ? new Set(resourceIds) : null;
        const targetRecords = (filterSet
            ? turnDoc.records.filter(r => filterSet.has(r.resourceId))
            : turnDoc.records
        ).slice().reverse();

        const reverted = [];
        const skippedNoop = [];
        const conflicts = [];

        await withOwnerVfsWriteLock(owner, async () => {
            await runGatedWrite(
                { userRoot: owner.directories.root, handle: owner.handle },
                async () => {
                    // Preflight pass 1 (read-only): compute every three-way revert decision and
                    // populate the complete `plannedDeletes` set before any parent/child
                    // survival check runs, so same-turn writes in arbitrary parent/child
                    // order never report false surviving-child conflicts.
                    const candidateApplies = [];
                    const plannedDeletes = new Set();
                    const plannedWrites = new Set();

                    for (const record of targetRecords) {
                        const rawCurrent = await readResourceState(record);
                        const currentSnapshot = cloneSnapshot(record.kind, rawCurrent);
                        const outcome = computeThreeWayRevert({
                            currentSnapshot,
                            turnBeforeSnapshot: record.beforeSnapshot,
                            turnAfterSnapshot: record.afterSnapshot,
                        });

                        if (outcome.status === 'noop') {
                            skippedNoop.push(record.resourceId);
                            continue;
                        }

                        if (outcome.status === 'conflict') {
                            const conflictEntry = {
                                resourceId: record.resourceId,
                                path: record.path,
                                label: record.label,
                                reason: outcome.reason || 'Conflict reverting resource.',
                            };
                            if (Array.isArray(outcome.conflicts) && outcome.conflicts.length > 0) {
                                conflictEntry.conflicts = outcome.conflicts;
                            }
                            conflicts.push(conflictEntry);
                            continue;
                        }

                        if (outcome.status === 'delete') {
                            plannedDeletes.add(record.resourceId);
                        } else if (outcome.status === 'write') {
                            plannedWrites.add(record.resourceId);
                        }
                        candidateApplies.push({
                            resourceId: record.resourceId,
                            path: record.path,
                            label: record.label,
                            kind: record.kind,
                            action: outcome.status,
                            nextValue: outcome.nextValue,
                            record,
                        });
                    }

                    // Preflight pass 2 (read-only): run parent/child survival and write-target
                    // preflight checks against the complete `plannedDeletes` and `plannedWrites` sets.
                    const plannedApplies = [];
                    for (const candidate of candidateApplies) {
                        if (typeof preflightResourceState === 'function') {
                            const preflightRes = await preflightResourceState({
                                ...candidate,
                                plannedDeletes,
                                plannedWrites,
                            });
                            if (preflightRes && preflightRes.status === 'conflict') {
                                conflicts.push({
                                    resourceId: candidate.resourceId,
                                    path: candidate.path,
                                    label: candidate.label,
                                    reason: preflightRes.reason || 'Conflict reverting resource.',
                                });
                                continue;
                            }
                        }
                        plannedApplies.push(candidate);
                    }

                    // Atomic abort: if ANY record conflicted during preflight, perform zero disk writes.
                    if (conflicts.length > 0) {
                        return;
                    }

                    // Apply pass: execute validated mutations in dependency-safe topological order
                    // (child deletions before parent container deletions; parent restores before children).
                    const orderedApplies = sortPlannedRevertApplies(plannedApplies);
                    for (const payload of orderedApplies) {
                        const applyResult = await applyResourceState(payload);
                        if (applyResult && applyResult.status === 'conflict') {
                            conflicts.push({
                                resourceId: payload.resourceId,
                                path: payload.path,
                                label: payload.label,
                                reason: applyResult.reason || 'Conflict reverting resource.',
                            });
                            continue;
                        }
                        reverted.push(payload.resourceId);
                    }
                },
            );
        });

        return {
            ok: conflicts.length === 0,
            reverted,
            skippedNoop,
            conflicts,
        };
    }

    function hasActiveTurn(owner, turnId) {
        if (!owner || typeof owner.handle !== 'string' || !owner.handle.trim()) return false;
        if (typeof turnId !== 'string' || !turnId.trim()) return false;
        let canonicalTurnId;
        try {
            canonicalTurnId = validateTurnId(turnId);
        } catch {
            return false;
        }
        return activeTurns.has(activeTurnKey(owner.handle, canonicalTurnId));
    }

    return {
        beginTurn,
        recordMutation,
        checkpointTurn,
        finalizeTurn,
        getTurn,
        getTurnSummary,
        hasActiveTurn,
        revertTurn,
        evictUserActiveTurns,
        evictTabActiveTurns,
        evictSessionActiveTurns,
        beginTurnOperation,
        endTurnOperation,
        listActiveTurnMutationsByPrefix,
        getActiveTurnCount: () => activeTurns.size,
    };
}
