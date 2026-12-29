import crypto from 'node:crypto';

import { ConflictError, InvalidArgumentError, NotFoundError } from '../storage/errors.js';
import { getNamedDocRepo, isStorageInitialized } from '../storage/index.js';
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
const VALID_TURN_STATUSES = new Set(['in_progress', 'finalized', 'partially_reverted', 'reverted']);

function normalizeTurnStatus(rawStatus, fallback = 'finalized') {
    const clean = String(rawStatus || '').trim();
    return VALID_TURN_STATUSES.has(clean) ? clean : fallback;
}

function normalizeTurnSource(rawSource) {
    if (typeof rawSource !== 'string') return '';
    return rawSource.trim();
}

function turnConflictError(code, message, details = undefined) {
    const err = new ConflictError(code, details);
    err.message = message;
    return err;
}

function generateAutoTurnId() {
    return `turn_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function summarizeRecordsForIndex(records) {
    if (!Array.isArray(records)) return [];
    const out = [];
    for (const rec of records) {
        if (!rec || typeof rec.resourceId !== 'string' || !rec.resourceId) continue;
        out.push({
            resourceId: rec.resourceId,
            path: String(rec.path || ''),
            label: String(rec.label || rec.path || rec.resourceId),
            action: rec.action === 'add' || rec.action === 'delete' ? rec.action : 'modify',
        });
    }
    return out;
}

function normalizeRevertedResourceIds(rawIds) {
    if (!Array.isArray(rawIds)) return [];
    const seen = new Set();
    const out = [];
    for (const id of rawIds) {
        const clean = String(id || '').trim();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        out.push(clean);
    }
    return out;
}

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
    if (beforeSnapshot.kind !== afterSnapshot.kind) {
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
    if (id.startsWith('char_rename:')) {
        return 6;
    }
    if (id.startsWith('chat_rename:')) {
        return 12;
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

    if (id.startsWith('chat_meta:')) {
        return isDelete ? 35 : 15;
    }
    if (id.startsWith('chat_floor:')) {
        return isDelete ? 24 : 22;
    }
    if (id.startsWith('floor_state:') || id.startsWith('floor_state_log:')) {
        return isDelete ? 18 : 28;
    }
    if (id.startsWith('state:chat:')) {
        return isDelete ? 19 : 26;
    }
    if (id.startsWith('mg_node:')) {
        return isDelete ? 16 : 27;
    }
    if (id.startsWith('mg_edges:')) {
        return isDelete ? 17 : 28;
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

    /** @type {Map<string, { handle: string, sessionId: string, turnId: string, tabId: string | null, startedAt: string, inFlightOps: number, disconnected: boolean, evictOnSessionDelete: boolean, finalizing: boolean, drainWaiters: Array<() => void>, persistedOnDisk: boolean, mutations: Map<string, any> }>} */
    const activeTurns = new Map();

    function wakeDrainWaiters(entry) {
        if (!entry || !Array.isArray(entry.drainWaiters) || entry.drainWaiters.length === 0) {
            return;
        }
        const waiters = entry.drainWaiters.splice(0, entry.drainWaiters.length);
        for (const wake of waiters) {
            wake();
        }
    }

    function offloadEntryIfPersisted(key, entry) {
        if (!entry || !entry.persistedOnDisk) {
            return false;
        }
        entry.mutations.clear();
        activeTurns.delete(key);
        return true;
    }

    function assertSessionMatch(canonicalTurnId, expectedSessionId, incomingSessionId) {
        if (incomingSessionId !== undefined && expectedSessionId && String(incomingSessionId) !== String(expectedSessionId)) {
            throw new InvalidArgumentError(
                `turn-ledger: sessionId mismatch for turn "${canonicalTurnId}" (expected "${expectedSessionId}", got "${incomingSessionId}")`,
            );
        }
    }

    async function restoreActiveTurnFromDisk(owner, { sessionId, turnId } = {}) {
        assertValidOwner(owner);
        const canonicalTurnId = validateTurnId(turnId);
        const key = activeTurnKey(owner.handle, canonicalTurnId);
        const existing = activeTurns.get(key);
        if (existing) {
            assertSessionMatch(canonicalTurnId, existing.sessionId, sessionId);
            return existing;
        }

        if (!isStorageInitialized()) {
            return null;
        }

        const turnDoc = await getNamedDocRepo().get(owner.handle, GLOBAL_STATE_BUCKET, turnDocName(canonicalTurnId));
        if (!turnDoc || turnDoc.status !== 'in_progress' || !Array.isArray(turnDoc.records)) {
            return null;
        }

        const persistedSessionId = String(turnDoc.sessionId || '');
        assertSessionMatch(canonicalTurnId, persistedSessionId, sessionId);

        const raced = activeTurns.get(key);
        if (raced) {
            assertSessionMatch(canonicalTurnId, raced.sessionId, sessionId);
            return raced;
        }

        const mutations = new Map();
        for (const rec of turnDoc.records) {
            if (!rec || typeof rec.resourceId !== 'string' || !rec.resourceId) continue;
            const kind = rec.kind === 'text' ? 'text' : 'json';
            mutations.set(rec.resourceId, {
                resourceId: rec.resourceId,
                path: String(rec.path || ''),
                label: String(rec.label || rec.path || rec.resourceId),
                kind,
                beforeSnapshot: cloneSnapshot(kind, rec.beforeSnapshot),
                afterSnapshot: cloneSnapshot(kind, rec.afterSnapshot),
            });
        }

        const hydrated = {
            handle: owner.handle,
            sessionId: persistedSessionId,
            source: normalizeTurnSource(turnDoc.source),
            turnId: canonicalTurnId,
            tabId: typeof turnDoc.tabId === 'string' && turnDoc.tabId ? turnDoc.tabId : null,
            startedAt: turnDoc.startedAt || new Date().toISOString(),
            inFlightOps: 0,
            disconnected: false,
            evictOnSessionDelete: false,
            finalizing: false,
            drainWaiters: [],
            persistedOnDisk: true,
            revertedResourceIds: normalizeRevertedResourceIds(turnDoc.revertedResourceIds),
            revertedAt: turnDoc.revertedAt || null,
            mutations,
        };
        activeTurns.set(key, hydrated);
        return hydrated;
    }

    function evictUserActiveTurns(handle) {
        if (typeof handle !== 'string' || !handle) return 0;
        let removed = 0;
        for (const [key, entry] of activeTurns.entries()) {
            if (entry.handle === handle) {
                activeTurns.delete(key);
                wakeDrainWaiters(entry);
                removed += 1;
            }
        }
        return removed;
    }

    function evictTabActiveTurns(handle, tabId) {
        if (typeof handle !== 'string' || !handle || typeof tabId !== 'string' || !tabId) return 0;
        let offloaded = 0;
        for (const [key, entry] of activeTurns.entries()) {
            if (entry.handle === handle && entry.tabId === tabId) {
                entry.disconnected = true;
                if (entry.inFlightOps === 0 && !entry.finalizing && offloadEntryIfPersisted(key, entry)) {
                    offloaded += 1;
                }
            }
        }
        return offloaded;
    }

    function markTabConnected(handle, tabId) {
        if (typeof handle !== 'string' || !handle || typeof tabId !== 'string' || !tabId) return 0;
        let reconnected = 0;
        for (const entry of activeTurns.values()) {
            if (entry.handle === handle && entry.tabId === tabId && entry.disconnected) {
                entry.disconnected = false;
                reconnected += 1;
            }
        }
        return reconnected;
    }

    function evictSessionActiveTurns(handle, sessionId) {
        if (typeof handle !== 'string' || !handle || typeof sessionId !== 'string' || !sessionId) return 0;
        let removed = 0;
        for (const [key, entry] of activeTurns.entries()) {
            if (entry.handle === handle && entry.sessionId === sessionId) {
                if (entry.inFlightOps > 0) {
                    entry.evictOnSessionDelete = true;
                } else {
                    activeTurns.delete(key);
                    wakeDrainWaiters(entry);
                    removed += 1;
                }
            }
        }
        return removed;
    }

    function beginTurnOperation(handle, turnId) {
        if (typeof handle !== 'string' || !handle || typeof turnId !== 'string' || !turnId) return false;
        const entry = activeTurns.get(activeTurnKey(handle, turnId));
        if (!entry || entry.finalizing) return false;
        entry.inFlightOps += 1;
        return true;
    }

    async function enterTurnOperation(owner, { sessionId, turnId } = {}) {
        assertValidOwner(owner);
        if (typeof turnId !== 'string' || !turnId.trim()) {
            return { active: false, finalizing: false };
        }
        const entry = await restoreActiveTurnFromDisk(owner, { sessionId, turnId });
        if (!entry) {
            return { active: false, finalizing: false };
        }
        if (entry.finalizing) {
            return { active: false, finalizing: true };
        }
        entry.inFlightOps += 1;
        return { active: true, finalizing: false };
    }

    function assertActiveTurn(owner, turnId, { allowFinalizing = false } = {}) {
        assertValidOwner(owner);
        const canonicalTurnId = validateTurnId(turnId);
        const entry = activeTurns.get(activeTurnKey(owner.handle, canonicalTurnId));
        if (!entry || (!allowFinalizing && entry.finalizing)) {
            throw turnConflictError('turn_not_active', `turn-ledger: turn "${canonicalTurnId}" is not active for handle "${owner.handle}"`);
        }
    }

    function isTurnFinalizing(owner, turnId) {
        if (!owner || typeof owner.handle !== 'string' || !owner.handle.trim()) return false;
        if (typeof turnId !== 'string' || !turnId.trim()) return false;
        let canonicalTurnId;
        try {
            canonicalTurnId = validateTurnId(turnId);
        } catch {
            return false;
        }
        return Boolean(activeTurns.get(activeTurnKey(owner.handle, canonicalTurnId))?.finalizing);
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
        if (entry.inFlightOps === 0) {
            wakeDrainWaiters(entry);
            if (entry.evictOnSessionDelete && !entry.finalizing) {
                activeTurns.delete(key);
                return;
            }
            if (entry.disconnected && !entry.finalizing) {
                if (entry.tabId && typeof isTabConnected === 'function' && isTabConnected(entry.tabId)) {
                    entry.disconnected = false;
                    return;
                }
                offloadEntryIfPersisted(key, entry);
            }
        }
    }

    /**
     * Initialize an in-memory active turn tracker for the given owner and turnId.
     * Auto-generates a safe turnId when omitted.
     *
     * @param {{ handle: string, directories?: { root?: string } }} owner
     * @param {{ sessionId?: string, turnId?: string, tabId?: string | null, source?: string }} params
     */
    function beginTurn(owner, { sessionId = '', turnId, tabId = null, source = '' } = {}) {
        assertValidOwner(owner);
        const rawTurnId = (turnId === undefined || turnId === null || (typeof turnId === 'string' && turnId.trim() === ''))
            ? generateAutoTurnId()
            : turnId;
        const canonicalTurnId = validateTurnId(rawTurnId);
        const key = activeTurnKey(owner.handle, canonicalTurnId);
        if (activeTurns.has(key)) {
            throw turnConflictError('turn_already_active', `turn-ledger: turn "${canonicalTurnId}" is already active`);
        }

        const normalizedSessionId = String(sessionId ?? '');
        const normalizedSource = normalizeTurnSource(source);
        if (normalizedSessionId) {
            for (const [staleKey, staleEntry] of activeTurns.entries()) {
                if (
                    staleEntry.handle === owner.handle
                    && staleEntry.sessionId === normalizedSessionId
                    && staleEntry.disconnected
                    && staleEntry.inFlightOps === 0
                    && !staleEntry.finalizing
                    && !staleEntry.persistedOnDisk
                    && staleEntry.mutations.size === 0
                ) {
                    activeTurns.delete(staleKey);
                }
            }
        }

        const startedAt = new Date().toISOString();
        const entry = {
            handle: owner.handle,
            sessionId: normalizedSessionId,
            source: normalizedSource,
            turnId: canonicalTurnId,
            tabId: tabId ?? null,
            startedAt,
            inFlightOps: 0,
            disconnected: false,
            evictOnSessionDelete: false,
            finalizing: false,
            drainWaiters: [],
            persistedOnDisk: false,
            revertedResourceIds: [],
            revertedAt: null,
            mutations: new Map(),
        };
        activeTurns.set(key, entry);

        return {
            sessionId: entry.sessionId,
            source: entry.source,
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
            throw turnConflictError('turn_not_active', `turn-ledger: turn "${canonicalTurnId}" is not active for handle "${owner.handle}"`);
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
            existing.kind = kind;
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
        const source = normalizeTurnSource(activeTurn.source);
        const revertedResourceIds = normalizeRevertedResourceIds(activeTurn.revertedResourceIds);
        const revertedAt = activeTurn.revertedAt || null;
        const indexChanges = summarizeRecordsForIndex(persistedRecords);
        const turnDoc = {
            version: 1,
            turnId: canonicalTurnId,
            sessionId: activeTurn.sessionId,
            source,
            tabId: activeTurn.tabId,
            status,
            startedAt: activeTurn.startedAt,
            updatedAt: ts,
            finalizedAt: status === 'finalized' ? ts : null,
            revertedAt,
            revertedResourceIds,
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
                        source,
                        status,
                        startedAt: activeTurn.startedAt,
                        updatedAt: ts,
                        finalizedAt: status === 'finalized' ? ts : null,
                        revertedAt,
                        revertedResourceIds,
                        changes: indexChanges,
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
        const activeTurn = await restoreActiveTurnFromDisk(owner, { sessionId, turnId: canonicalTurnId });
        if (!activeTurn) {
            throw turnConflictError('turn_not_active', `turn-ledger: turn "${canonicalTurnId}" is not active for handle "${owner.handle}"`);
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

        if (activeTurn.disconnected && activeTurn.inFlightOps === 0 && !activeTurn.finalizing) {
            offloadEntryIfPersisted(key, activeTurn);
        }

        return { turnId: canonicalTurnId, status: 'in_progress', changes };
    }

    /**
     * Finalize an active turn, waiting for any in-flight turn operations to drain,
     * coalescing mutations, and dropping net no-ops.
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
        const activeTurn = await restoreActiveTurnFromDisk(owner, { sessionId, turnId: canonicalTurnId });
        if (!activeTurn) {
            throw turnConflictError('turn_not_active', `turn-ledger: turn "${canonicalTurnId}" is not active for handle "${owner.handle}"`);
        }
        if (activeTurn.finalizing) {
            throw turnConflictError('turn_already_finalizing', `turn-ledger: turn "${canonicalTurnId}" is already finalizing for handle "${owner.handle}"`);
        }

        activeTurn.finalizing = true;
        if (activeTurn.inFlightOps > 0) {
            await new Promise((resolve) => {
                activeTurn.drainWaiters.push(resolve);
            });
            if (activeTurns.get(key) !== activeTurn) {
                throw turnConflictError('turn_not_active', `turn-ledger: turn "${canonicalTurnId}" is not active for handle "${owner.handle}"`);
            }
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

    async function listTurns(owner) {
        assertValidOwner(owner);
        /** @type {Map<string, { turnId: string, sessionId: string, source: string, status: string, startedAt: string | null, updatedAt: string | null, finalizedAt: string | null, revertedAt: string | null, revertedResourceIds: string[], changes: Array<{ resourceId: string, path: string, label: string, action: 'add' | 'modify' | 'delete' }> }>} */
        const merged = new Map();

        if (isStorageInitialized()) {
            const repo = getNamedDocRepo();
            const existingIndex = await repo.get(owner.handle, GLOBAL_STATE_BUCKET, TURN_INDEX_DOC_NAME);
            if (Array.isArray(existingIndex?.turns)) {
                for (const entry of existingIndex.turns) {
                    if (!entry || typeof entry.turnId !== 'string' || !entry.turnId) continue;
                    let summaryChanges = Array.isArray(entry.changes) ? summarizeRecordsForIndex(entry.changes) : null;
                    let source = normalizeTurnSource(entry.source);
                    let startedAt = entry.startedAt || null;
                    let status = normalizeTurnStatus(entry.status, 'finalized');
                    let updatedAt = entry.updatedAt || entry.finalizedAt || null;
                    let finalizedAt = entry.finalizedAt || null;
                    let revertedAt = entry.revertedAt || null;
                    let revertedResourceIds = normalizeRevertedResourceIds(entry.revertedResourceIds);

                    if (summaryChanges === null) {
                        const turnDoc = await repo.get(owner.handle, GLOBAL_STATE_BUCKET, turnDocName(entry.turnId));
                        if (turnDoc && Array.isArray(turnDoc.records)) {
                            summaryChanges = summarizeRecordsForIndex(turnDoc.records);
                            if (!source) source = normalizeTurnSource(turnDoc.source);
                            if (!startedAt) startedAt = turnDoc.startedAt || null;
                            status = normalizeTurnStatus(turnDoc.status, status);
                            updatedAt = turnDoc.updatedAt || updatedAt || turnDoc.finalizedAt || null;
                            finalizedAt = turnDoc.finalizedAt ?? finalizedAt;
                            revertedAt = turnDoc.revertedAt ?? revertedAt;
                            if (revertedResourceIds.length === 0) {
                                revertedResourceIds = normalizeRevertedResourceIds(turnDoc.revertedResourceIds);
                            }
                        } else {
                            summaryChanges = [];
                        }
                    }

                    merged.set(entry.turnId, {
                        turnId: entry.turnId,
                        sessionId: String(entry.sessionId || ''),
                        source,
                        status,
                        startedAt,
                        updatedAt,
                        finalizedAt,
                        revertedAt,
                        revertedResourceIds,
                        changes: summaryChanges,
                    });
                }
            }
        }

        for (const entry of activeTurns.values()) {
            if (entry.handle !== owner.handle) continue;
            const { changes } = buildCoalescedTurnPayload(entry);
            merged.set(entry.turnId, {
                turnId: entry.turnId,
                sessionId: String(entry.sessionId || ''),
                source: normalizeTurnSource(entry.source),
                status: 'in_progress',
                startedAt: entry.startedAt || null,
                updatedAt: entry.startedAt || null,
                finalizedAt: null,
                revertedAt: entry.revertedAt || null,
                revertedResourceIds: normalizeRevertedResourceIds(entry.revertedResourceIds),
                changes: summarizeRecordsForIndex(changes),
            });
        }

        const turns = [...merged.values()].sort((a, b) => {
            const ta = Date.parse(a.updatedAt || a.finalizedAt || a.startedAt || '') || 0;
            const tb = Date.parse(b.updatedAt || b.finalizedAt || b.startedAt || '') || 0;
            return tb - ta;
        });

        return { turns };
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
                source: normalizeTurnSource(activeTurn.source),
                status: 'in_progress',
                startedAt: activeTurn.startedAt,
                updatedAt: new Date().toISOString(),
                finalizedAt: null,
                revertedAt: activeTurn.revertedAt || null,
                revertedResourceIds: normalizeRevertedResourceIds(activeTurn.revertedResourceIds),
                changes,
            };
        }
        const turnDoc = await getTurn(owner, canonicalTurnId);
        if (!turnDoc || !Array.isArray(turnDoc.records)) {
            return null;
        }
        const status = normalizeTurnStatus(turnDoc.status, 'finalized');
        const persistedRevertedIds = normalizeRevertedResourceIds(turnDoc.revertedResourceIds);
        const effectiveRevertedIds = status === 'reverted' && persistedRevertedIds.length === 0
            ? turnDoc.records.map(r => r.resourceId).filter(Boolean)
            : persistedRevertedIds;
        return {
            turnId: canonicalTurnId,
            sessionId: String(turnDoc.sessionId || ''),
            source: normalizeTurnSource(turnDoc.source),
            status,
            startedAt: turnDoc.startedAt || null,
            updatedAt: turnDoc.updatedAt || turnDoc.finalizedAt || null,
            finalizedAt: turnDoc.finalizedAt || null,
            revertedAt: turnDoc.revertedAt || null,
            revertedResourceIds: effectiveRevertedIds,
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

        const allRecordIds = turnDoc.records.map(r => r.resourceId).filter(Boolean);
        const recordIdSet = new Set(allRecordIds);
        let filterSet = null;
        if (Array.isArray(resourceIds)) {
            const normalizedFilter = normalizeRevertedResourceIds(resourceIds);
            if (normalizedFilter.length > 0) {
                const unknownIds = normalizedFilter.filter(id => !recordIdSet.has(id));
                if (unknownIds.length > 0) {
                    throw new InvalidArgumentError(
                        `turn-ledger: unknown resourceId(s) for turn "${canonicalTurnId}": ${unknownIds.join(', ')}`,
                    );
                }
                filterSet = new Set(normalizedFilter);
            }
        }

        const currentStatus = normalizeTurnStatus(turnDoc.status, 'finalized');
        const persistedRevertedIds = normalizeRevertedResourceIds(turnDoc.revertedResourceIds);
        const alreadyRevertedSet = new Set(
            currentStatus === 'reverted' && persistedRevertedIds.length === 0
                ? allRecordIds
                : persistedRevertedIds,
        );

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
                        if (alreadyRevertedSet.has(record.resourceId)) {
                            skippedNoop.push(record.resourceId);
                            continue;
                        }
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

                    if (conflicts.length === 0) {
                        const nextRevertedSet = new Set(alreadyRevertedSet);
                        for (const rid of reverted) nextRevertedSet.add(rid);
                        for (const rid of skippedNoop) nextRevertedSet.add(rid);
                        const nextRevertedIds = allRecordIds.filter(id => nextRevertedSet.has(id));
                        const allReverted = allRecordIds.length > 0 && nextRevertedIds.length === allRecordIds.length;
                        const nextStatus = allReverted
                            ? 'reverted'
                            : (currentStatus === 'in_progress'
                                ? 'in_progress'
                                : (nextRevertedIds.length > 0 ? 'partially_reverted' : currentStatus));

                        const turnKey = activeTurnKey(owner.handle, canonicalTurnId);
                        const liveEntry = activeTurns.get(turnKey);
                        if (liveEntry) {
                            if (allReverted) {
                                activeTurns.delete(turnKey);
                                wakeDrainWaiters(liveEntry);
                            } else {
                                for (const rid of reverted) {
                                    liveEntry.mutations.delete(rid);
                                }
                                liveEntry.revertedResourceIds = nextRevertedIds;
                            }
                        }

                        const statusChanged = nextStatus !== currentStatus;
                        const revertedIdsChanged = nextRevertedIds.length !== persistedRevertedIds.length
                            || nextRevertedIds.some((id, i) => persistedRevertedIds[i] !== id);
                        if (statusChanged || revertedIdsChanged) {
                            const revertedAt = new Date().toISOString();
                            if (liveEntry && !allReverted) {
                                liveEntry.revertedAt = revertedAt;
                            }
                            const nextDoc = {
                                ...turnDoc,
                                status: nextStatus,
                                updatedAt: revertedAt,
                                revertedAt,
                                revertedResourceIds: nextRevertedIds,
                            };
                            await repo.save(owner.handle, GLOBAL_STATE_BUCKET, turnDocName(canonicalTurnId), nextDoc);
                            const existingIndex = await repo.get(owner.handle, GLOBAL_STATE_BUCKET, TURN_INDEX_DOC_NAME);
                            if (Array.isArray(existingIndex?.turns)) {
                                const nextTurns = existingIndex.turns.map(entry => (
                                    entry && entry.turnId === canonicalTurnId
                                        ? {
                                            ...entry,
                                            status: nextStatus,
                                            updatedAt: revertedAt,
                                            revertedAt,
                                            revertedResourceIds: nextRevertedIds,
                                            changes: Array.isArray(entry.changes)
                                                ? entry.changes
                                                : summarizeRecordsForIndex(turnDoc.records),
                                        }
                                        : entry
                                ));
                                await repo.save(owner.handle, GLOBAL_STATE_BUCKET, TURN_INDEX_DOC_NAME, {
                                    version: 1,
                                    turns: nextTurns,
                                });
                            }
                        }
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
        listTurns,
        getTurn,
        getTurnSummary,
        hasActiveTurn,
        assertActiveTurn,
        isTurnFinalizing,
        revertTurn,
        evictUserActiveTurns,
        evictTabActiveTurns,
        markTabConnected,
        evictSessionActiveTurns,
        beginTurnOperation,
        enterTurnOperation,
        endTurnOperation,
        listActiveTurnMutationsByPrefix,
        getActiveTurnCount: () => activeTurns.size,
    };
}
