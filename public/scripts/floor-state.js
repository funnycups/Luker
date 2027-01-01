/**
 * Floor State — instance-based API for plugins / CardApps.
 *
 * Each instance owns one chat-state namespace (the "data" namespace) and
 * a private commit log stored in a sibling namespace (`<ns>__floor_log`).
 * Instances no longer subscribe to the global event bus; instead, every
 * live instance is registered into a module-level `allInstances` set, and
 * core code calls the `settle*` exports (`settleMessageDeleted`,
 * `settleMessageSwiped`, `settleMessageSwipeDeleted`, `settleChatChanged`,
 * `settleBranchCreated`) **before** the corresponding `eventSource.emit(...)`
 * notifies plugin listeners. This guarantees that any plugin observing a
 * structural event sees a fully settled floor-state — there is no longer
 * a race between floor-state's listener and plugin listeners on the
 * shared event bus.
 *
 * Why per-instance:
 *  - swipe / delete / chat-change semantics are intrinsically per-namespace;
 *    a shared global log forced unrelated namespaces to be coupled
 *  - one namespace = one owner = clear contract; double-write conflicts
 *    with raw chat-state are precluded by convention
 *  - tests can mock the deps cleanly
 *
 * Plugins must call `instance.destroy()` if they want to detach from
 * the registry (rare; typically the instance lives for the page session).
 */

import {
    LOG_VERSION,
    isValidCommit,
    normalizeLog,
    buildSwipeMapFromChat,
    computeTargetState,
    shouldKeepCommit,
    getActiveLogTailFloor,
    pruneInactiveCommitsAboveFloor,
    truncateCommits,
    removeSwipeFromCommits,
    inferCommitTargetFromChat,
    resolveCommitTarget,
    isTransientReason,
} from './floor-state/core.js';
import { applyPatch } from './util/fast-json-patch.js';
import { getChatStateTargetKey } from './lib/chat-integrity-recovery.js';
import { STATE_ERROR_REASONS, makeStateError, makeStateOk } from './lib/state-errors.js';

const LOG_SUFFIX = '__floor_log';

/**
 * Compose a `LOG_WRITE_FAILED` hint that names the offending log namespace
 * and folds in the underlying writer's hint (if any).
 */
function logWriteFailedHint(namespace, underlyingHint) {
    return `private log ${namespace}__floor_log: ${underlyingHint || 'write rejected'}`;
}

let defaultChatStateCacheInvalidator = null;

/**
 * Registers the core chat-state request cache invalidator so
 * `invalidateFloorStateCache()` also drops stale chat-state read entries.
 *
 * @param {((options?: { target?: object | null, namespaces?: string[] | null }) => Promise<void> | void) | null} invalidator
 */
export function registerFloorStateChatCacheInvalidator(invalidator) {
    defaultChatStateCacheInvalidator = typeof invalidator === 'function' ? invalidator : null;
}

/**
 * Resolve runtime deps from script.js. Lazy so test files can
 * import this module without pulling in the full app bundle.
 *
 * Floor-state no longer subscribes to the global event bus; structural
 * events are driven by core via the settle* exports below. So
 * eventSource/event_types are not needed here.
 */
async function makeDefaultDeps() {
    const script = await import('../script.js');
    if (typeof script.invalidateChatStateCache === 'function') {
        defaultChatStateCacheInvalidator = script.invalidateChatStateCache;
    }
    return {
        getChatState: script.getChatState,
        updateChatState: script.updateChatState,
        deleteChatState: script.deleteChatState,
        invalidateChatStateCache: script.invalidateChatStateCache,
        buildObjectPatchOperationsAsync: script.buildObjectPatchOperationsAsync,
        getChat: () => script.chat,
        getCurrentChatId: script.getCurrentChatId,
        getTarget: () => script.resolveChatStateTarget(),
        isChatSavesPaused: script.isChatSavesPaused,
        watchChatOpens: script.watchChatOpens,
    };
}

/**
 * Module-level registry of all live FloorState instances. Each instance
 * registers itself in `createFloorStateWithDeps` and removes itself in
 * `destroy()`. Core code calls the `settle*` exports below to drive every
 * registered instance through a structural event in lock-step BEFORE the
 * corresponding `eventSource.emit(...)` notifies plugin subscribers — so
 * plugin handlers always observe a settled floor-state.
 *
 * Each plugin still owns its own instance with its own namespace and ready
 * gate; the registry only enumerates them.
 */
const allInstances = new Set();

/** Remember the chat an operation is started in, for {@link isChatLoaded}. */
function captureOrigin(runtime) {
    return {
        target: runtime.getTarget?.() ?? null,
        isPaused: Boolean(runtime.isChatSavesPaused?.()),
        isOpenOutdated: runtime.watchChatOpens?.(),
    };
}

/** Tell whether the messages that were loaded when `origin` was captured still are. */
function isChatLoaded(runtime, origin) {
    if (getChatStateTargetKey(runtime.getTarget?.() ?? null) === getChatStateTargetKey(origin.target)) return true;
    // `/ask` pauses saves and selects another character for a moment, but the messages stay.
    const isAsk = origin.isPaused || runtime.isChatSavesPaused?.();
    return Boolean(origin.target && isAsk && origin.isOpenOutdated?.() === false);
}

/**
 * Pair every live instance with the chat that is open now, because the user
 * can open another chat before the last instance has settled.
 */
function captureOrigins() {
    return [...allInstances].map(inst => [inst, inst.__captureOrigin()]);
}

/**
 * Drive every live instance through a floor-truncation settle (deleting,
 * inserting, cloning, or moving messages from `fromFloor` onward).
 * Call BEFORE `eventSource.emit(MESSAGE_DELETED, ...)` / `reloadCurrentChat()`
 * from core.
 *
 * For tail truncations `fromFloor` equals the new `chat.length`; for mid-chat
 * structural edits `fromFloor` is the earliest mutated message index so every
 * commit at `floor >= fromFloor` is dropped while `floor < fromFloor` stays
 * intact.
 *
 * Serial loop: instances live in independent namespaces and don't depend
 * on each other, but the underlying chat-state writer typically serializes
 * per-chat anyway, so a parallel `Promise.all` would not buy speed.
 *
 * @param {number} fromFloor
 * @returns {Promise<void>}
 */
export async function settleMessageDeleted(fromFloor) {
    for (const [inst, origin] of captureOrigins()) {
        await inst.__handleMessageDeleted(fromFloor, origin);
    }
}

/**
 * Drive every live instance through a MESSAGE_SWIPED settle.
 * Call BEFORE `eventSource.emit(MESSAGE_SWIPED, ...)` from core.
 */
export async function settleMessageSwiped() {
    for (const inst of allInstances) {
        await inst.__handleMessageSwiped();
    }
}

/**
 * Drive every live instance through a MESSAGE_SWIPE_DELETED settle.
 * Call BEFORE `eventSource.emit(MESSAGE_SWIPE_DELETED, ...)` from core.
 *
 * @param {{messageId: number, swipeId: number, newSwipeId?: number, wasActive?: boolean}} payload
 */
export async function settleMessageSwipeDeleted(payload) {
    for (const [inst, origin] of captureOrigins()) {
        await inst.__handleSwipeDeleted(payload, origin);
    }
}

/**
 * Drive every live instance through a CHAT_CHANGED settle.
 * Call BEFORE `eventSource.emit(CHAT_CHANGED, ...)` from core.
 */
export async function settleChatChanged() {
    for (const inst of allInstances) {
        await inst.__handleChatChanged();
    }
}

/**
 * Drive every live instance through a CHAT_BRANCH_CREATED settle.
 * Call BEFORE `eventSource.emit(CHAT_BRANCH_CREATED, ...)` from core.
 */
export async function settleBranchCreated(payload) {
    for (const inst of allInstances) {
        await inst.__handleBranchCreated(payload);
    }
}

/**
 * Clear in-memory replay caches for active FloorState instances without
 * touching disk or mutating logs. When `namespace` is provided, only
 * instances matching that normalized namespace are invalidated; when
 * omitted, every registered instance is invalidated.
 *
 * @param {string|null} [namespace]
 * @returns {number} Number of invalidated instances
 */
export function invalidateFloorStateCache(namespace = null) {
    const hasFilter = namespace !== undefined && namespace !== null && String(namespace).trim() !== '';
    const target = hasFilter ? String(namespace).trim().toLowerCase() : '';
    let count = 0;
    const invalidators = new Set();
    if (typeof defaultChatStateCacheInvalidator === 'function') {
        invalidators.add(defaultChatStateCacheInvalidator);
    }
    for (const inst of allInstances) {
        if (!hasFilter || inst.namespace === target) {
            inst.__invalidateCache?.();
            if (typeof inst.__invalidateChatStateCache === 'function') {
                invalidators.add(inst.__invalidateChatStateCache);
            }
            count += 1;
        }
    }
    const cacheOptions = hasFilter
        ? { namespaces: [target, `${target}${LOG_SUFFIX}`, `${target}__orphans`] }
        : {};
    for (const invalidate of invalidators) {
        Promise.resolve(invalidate(cacheOptions)).catch((err) => {
            console.warn('[floor-state] Failed to invalidate chat state cache:', err);
        });
    }
    return count;
}

/**
 * Create a floor state instance bound to a chat-state namespace.
 *
 * Returns a Promise so default deps can be lazily resolved without
 * forcing module-load-time evaluation of script.js (which has DOM /
 * jQuery side effects unsuitable for Node test environments).
 *
 * @param {{ namespace: string }} options
 * @returns {Promise<FloorStateInstance>}
 */
export async function createFloorState(options) {
    const deps = await makeDefaultDeps();
    return createFloorStateWithDeps(options, deps);
}

/**
 * Pure read-only snapshot of a floor-state namespace.
 *
 * Unlike `createFloorState()`, this helper never registers into `allInstances`,
 * never runs legacy migration, never writes `__orphans` backups or truncates
 * broken logs, and never calls `updateChatState` / `deleteChatState`.
 *
 * @param {{ namespace: string }} options
 * @param {object|null} [depsOverride=null]
 * @returns {Promise<{ ok: boolean, state: object|null, reason?: string, hint?: string }>}
 */
export async function readFloorStateSnapshot(options, depsOverride = null) {
    const namespace = String(options?.namespace ?? '').trim().toLowerCase();
    if (!namespace || namespace.endsWith(LOG_SUFFIX)) {
        return {
            ok: false,
            state: null,
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
            hint: !namespace
                ? 'readFloorStateSnapshot requires a non-empty namespace'
                : `namespace must not end with "${LOG_SUFFIX}"`,
        };
    }

    const runtime = depsOverride || await makeDefaultDeps();
    if (typeof runtime?.getChatState !== 'function') {
        return { ok: false, state: null, reason: STATE_ERROR_REASONS.VALIDATION_ARGS };
    }

    if (typeof runtime.getCurrentChatId === 'function') {
        const chatId = String(runtime.getCurrentChatId() || '').trim();
        if (!chatId) {
            return { ok: false, state: null, reason: STATE_ERROR_REASONS.VALIDATION_TARGET };
        }
    }

    const chat = typeof runtime.getChat === 'function' ? runtime.getChat() : null;
    if (!Array.isArray(chat) && typeof runtime.getCurrentChatId !== 'function') {
        return { ok: false, state: null, reason: STATE_ERROR_REASONS.VALIDATION_TARGET };
    }

    const logNamespace = `${namespace}${LOG_SUFFIX}`;
    const origin = captureOrigin(runtime);
    let logResult;
    try {
        logResult = await runtime.getChatState(logNamespace);
    } catch (error) {
        return {
            ok: false,
            state: null,
            reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
            hint: String(error?.message || error),
        };
    }
    if (!isChatLoaded(runtime, origin)) {
        return { ...makeStateError(STATE_ERROR_REASONS.VALIDATION_TARGET, 'another chat was opened during the read'), state: null };
    }
    if (logResult && logResult.ok === false) {
        return {
            ok: false,
            state: null,
            reason: logResult.reason || STATE_ERROR_REASONS.HTTP_ERROR,
            ...(logResult.hint ? { hint: logResult.hint } : {}),
        };
    }

    const rawLog = logResult?.ok ? logResult.state : logResult;
    const log = normalizeLog(rawLog);
    if (log.commits.length === 0) {
        return { ok: true, state: null };
    }

    const swipeMap = buildSwipeMapFromChat(Array.isArray(chat) ? chat : []);
    try {
        const state = computeTargetState(log.commits, swipeMap);
        return { ok: true, state: state === null ? null : structuredClone(state) };
    } catch (error) {
        return {
            ok: false,
            state: null,
            reason: STATE_ERROR_REASONS.REPLAY_BROKEN,
            hint: String(error?.message || error),
        };
    }
}

/**
 * Synchronous variant accepting injected deps. Exported for tests; CardApp
 * and plugin code should prefer createFloorState() above.
 *
 * @param {{ namespace: string }} options
 * @param {object} deps
 * @returns {FloorStateInstance}
 */
export function createFloorStateWithDeps(options, deps) {
    const namespace = String(options?.namespace ?? '').trim().toLowerCase();
    if (!namespace) {
        throw new Error('[floor-state] createFloorState requires a non-empty namespace');
    }
    if (namespace.endsWith(LOG_SUFFIX)) {
        throw new Error(`[floor-state] namespace must not end with "${LOG_SUFFIX}"`);
    }
    const logNamespace = `${namespace}${LOG_SUFFIX}`;
    const runtime = deps;

    let destroyed = false;

    // ready gate: pending while one or more long-running operations
    // (truncate, swipe-delete, patch+commit) are in flight, resolved otherwise.
    // Counted so nested / overlapping begin/end calls compose correctly — the
    // gate only resolves when the LAST in-flight operation completes.
    let pendingCount = 0;
    let readyPromise = Promise.resolve();
    let pendingResolver = null;

    function beginPending() {
        if (pendingCount === 0) {
            readyPromise = new Promise((resolve) => { pendingResolver = resolve; });
        }
        pendingCount++;
    }

    function endPending() {
        if (pendingCount === 0) return;
        pendingCount--;
        if (pendingCount === 0 && pendingResolver) {
            const r = pendingResolver;
            pendingResolver = null;
            r();
        }
    }

    // Replay cache. `fs.get()` derives the materialized state from the log
    // (commit chain replay) rather than reading a separate persisted data
    // namespace; this cache memoizes the replay so consecutive `get()` calls
    // don't re-walk the log. Invalidated on every write path (patch,
    // structural event handlers) so a stale cache is impossible once a
    // mutation lands.
    const CACHE_UNSET = Symbol('floor-state:cache-unset');
    let cachedReplay = CACHE_UNSET;
    let cachedOrigin = null;
    let migrationDone = false;
    let migrationPromise = null;
    // Serialize every write op — update / patch / reset / handleMessageDeleted
    // / handleSwipeDeleted / handleBranchCreated — so no two writes can
    // observe an intermediate log state.
    //
    // Update alone was not enough: patch(), reset(), and the structural-event
    // handlers all called runtime.updateChatState directly, so an in-flight
    // update()'s (get → reducer → diff → patch) window overlapped with any of
    // them. The update's precomputed test ops were built against the
    // pre-race state; when reset / handleXxx reshaped the log first, the
    // test ops appended after that reshape asserted values that no longer
    // held, and replay threw. Recovery then truncated the whole broken floor
    // to __orphans, wiping real user data. Symptom seen in production: two
    // sibling commits on the same floor both asserting `test /nodeSeq === N`,
    // one committing to the reshaped state and one to the pre-reshape state.
    //
    // The queue is a single-slot mutex: every public write enqueues an async
    // task that runs after the previous slot resolves (success or failure).
    // update() runs its (get → reducer → diff → patch) sequence inside its
    // own queue slot; the patch step calls patchImpl() directly so it does
    // not re-enqueue and deadlock. Same shape applies to reset/handleXxx —
    // each has a public wrapper that enqueues around an internal `*Impl` fn.
    let updateQueue = Promise.resolve();

    function enqueueWrite(run) {
        const queued = updateQueue.then(run, run);
        updateQueue = queued.catch(() => {});
        return queued;
    }

    function invalidateCache() {
        cachedReplay = CACHE_UNSET;
    }

    // Every operation stays bound to the chat it was started in: its requests
    // name that chat, and it stops once floors of the live chat array would
    // belong to a different one.
    function targetChanged() {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_TARGET,
            `another chat was opened before namespace=${namespace} was processed`);
    }

    /**
     * Read and normalize the private commit log.
     *
     * `runtime.getChatState` returns an envelope `{ok, state, reason, hint}`;
     * a failed read (`ok === false` or thrown transport exception) surfaces as
     * `{ ok: false, log: null, reason, hint }` so callers never mistake an I/O
     * failure for an empty log or poison `cachedReplay` with `null`.
     */
    async function readLog(readOptions = undefined) {
        let result;
        try {
            result = readOptions !== undefined
                ? await runtime.getChatState(logNamespace, readOptions)
                : await runtime.getChatState(logNamespace);
        } catch (error) {
            return {
                ok: false,
                log: null,
                reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
                hint: String(error?.message || error),
                rawError: error,
            };
        }
        if (result && result.ok === false) {
            return {
                ok: false,
                log: null,
                reason: result.reason || STATE_ERROR_REASONS.HTTP_ERROR,
                ...(result.hint ? { hint: String(result.hint) } : {}),
            };
        }
        const raw = result?.ok ? result.state : result;
        return { ok: true, log: normalizeLog(raw) };
    }

    /**
     * Replace the entire commit log with the given log object.
     *
     * @returns {Promise<{ok: true} | {ok: false, reason: string, hint: string}>}
     */
    async function writeLog(nextLog, target) {
        const result = await runtime.updateChatState(logNamespace, () => nextLog, { target });
        if (!result || result.ok === false) {
            const hint = logWriteFailedHint(namespace, result?.hint);
            console.warn(`[floor-state:${namespace}] writeLog failed`, result);
            return makeStateError(STATE_ERROR_REASONS.LOG_WRITE_FAILED, hint);
        }
        return makeStateOk();
    }

    /**
     * Append a single commit. Read-modify-write under updateChatState's
     * own retry semantics; commit log lives in its own namespace so this
     * does not contend with business writes.
     *
     * Enforces active-timeline floor monotonicity against the chat's
     * `swipeMap`: refuses any commit whose floor sits below an active commit
     * (including one written concurrently before this updateChatState turn),
     * and prunes unreachable commits strictly above `commit.floor` (floors
     * beyond `chat.length` or inactive swipes on higher floors) so the stored
     * log remains strictly monotonic in append order while keeping sibling
     * swipes on `commit.floor` intact.
     *
     * @returns {Promise<{ok: true} | {ok: false, reason: string, hint: string}>}
     */
    async function appendCommit(commit, swipeMap, target) {
        if (!isValidCommit(commit)) {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_COMMIT,
                'commit failed isValidCommit (malformed shape)',
            );
        }
        let monotonicityViolation = null;
        const result = await runtime.updateChatState(logNamespace, (current) => {
            monotonicityViolation = null;
            const next = normalizeLog(current);
            const activeTailFloor = getActiveLogTailFloor(next.commits, swipeMap);
            if (activeTailFloor > commit.floor) {
                monotonicityViolation = makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_COMMIT,
                    `override floor=${commit.floor} below log tail=${activeTailFloor}, would violate monotonicity`,
                );
                return current;
            }
            const pruned = pruneInactiveCommitsAboveFloor(next.commits, commit.floor, swipeMap);
            if (pruned.length < next.commits.length) {
                console.info(
                    `[floor-state:${namespace}] pruned ${next.commits.length - pruned.length} inactive commit(s) above floor ${commit.floor} before append`,
                );
                next.commits = pruned;
            }
            next.commits.push(commit);
            return next;
        }, { target });
        if (monotonicityViolation) {
            return monotonicityViolation;
        }
        if (!result || result.ok === false) {
            const hint = logWriteFailedHint(namespace, result?.hint);
            console.warn(`[floor-state:${namespace}] appendCommit failed`, result);
            return makeStateError(STATE_ERROR_REASONS.LOG_WRITE_FAILED, hint);
        }
        return makeStateOk();
    }

    /**
     * Truncate commits at floor >= fromFloor, then invalidate the cache.
     *
     * Enqueued through `updateQueue` so it can't observe / clobber an
     * in-flight update/patch/reset — same contract as every other write.
     */
    async function handleMessageDeleted(fromFloor, origin = captureOrigin(runtime)) {
        if (destroyed) return;
        return enqueueWrite(async () => {
            // Without a target (temporary chat), the requests would go to the chat that is open by then.
            if (destroyed || (!origin.target && !isChatLoaded(runtime, origin))) return;
            beginPending();
            try {
                const logRes = await readLog({ target: origin.target });
                if (!logRes.ok) {
                    console.warn(`[floor-state:${namespace}] truncate failed`, logRes.rawError || logRes);
                    return;
                }
                const log = logRes.log;
                const survivors = truncateCommits(log.commits, Number(fromFloor));
                if (survivors.length !== log.commits.length) {
                    const writeResult = await writeLog({ version: LOG_VERSION, commits: survivors }, origin.target);
                    if (!writeResult.ok) {
                        console.warn(`[floor-state:${namespace}] truncate write failed (${writeResult.reason}): ${writeResult.hint}`);
                        return; // stale cache matches stale log on disk
                    }
                }
                invalidateCache();
            } catch (error) {
                console.warn(`[floor-state:${namespace}] truncate failed`, error);
            } finally {
                endPending();
            }
        });
    }

    /**
     * Drop deleted swipe and shift higher swipeIds down on that floor.
     * When the deleted swipe was active, also truncate commits at higher floors
     * so deleting an active mid-chat swipe cannot leave a gap in the chain.
     *
     * Enqueued through `updateQueue`; see handleMessageDeleted note.
     */
    async function handleSwipeDeleted(payload, origin = captureOrigin(runtime)) {
        if (destroyed) return;
        const messageId = Number(payload?.messageId);
        const swipeId = Number(payload?.swipeId);
        const truncateAfter = Boolean(payload?.wasActive);
        if (!Number.isInteger(messageId) || !Number.isInteger(swipeId)) return;
        return enqueueWrite(async () => {
            // Without a target (temporary chat), the requests would go to the chat that is open by then.
            if (destroyed || (!origin.target && !isChatLoaded(runtime, origin))) return;
            beginPending();
            try {
                const logRes = await readLog({ target: origin.target });
                if (!logRes.ok) {
                    console.warn(`[floor-state:${namespace}] swipe-delete failed`, logRes.rawError || logRes);
                    return;
                }
                const log = logRes.log;
                const next = removeSwipeFromCommits(log.commits, messageId, swipeId, { truncateAfter });
                if (next.length !== log.commits.length || next.some((c, i) => c !== log.commits[i])) {
                    const writeResult = await writeLog({ version: LOG_VERSION, commits: next }, origin.target);
                    if (!writeResult.ok) {
                        console.warn(`[floor-state:${namespace}] swipe-delete write failed (${writeResult.reason}): ${writeResult.hint}`);
                        return; // stale cache matches stale log on disk
                    }
                }
                invalidateCache();
            } catch (error) {
                console.warn(`[floor-state:${namespace}] swipe-delete failed`, error);
            } finally {
                endPending();
            }
        });
    }

    /**
     * Inherit the source chat's commit log into a freshly-created branch /
     * checkpoint chat. The host (`createBranch` in `bookmarks.js`) only copies
     * the chat file itself; chat-state sidecars do NOT follow automatically.
     * Without this handler the next CHAT_CHANGED into the new branch would
     * find an empty log and silently lose all accumulated state.
     *
     * Strategy: read the source chat's log, truncate commits past the branch
     * point (mesId is the last included floor; new chat length = mesId + 1),
     * and write the result to the target chat's log sidecar. The target's
     * materialized state is derived on first `get()` against the new log.
     */
    async function handleBranchCreated(payload) {
        if (destroyed) return;
        const sourceTarget = payload?.sourceTarget;
        const targetTarget = payload?.targetTarget;
        const mesId = Number(payload?.mesId);
        if (!sourceTarget || typeof sourceTarget !== 'object') return;
        if (!targetTarget || typeof targetTarget !== 'object') return;
        if (!Number.isInteger(mesId) || mesId < 0) return;
        return enqueueWrite(async () => {
            if (destroyed) return;
            try {
                const sourceRes = await readLog({ target: sourceTarget });
                if (!sourceRes.ok) {
                    console.warn(`[floor-state:${namespace}] branch inheritance read failed (${sourceRes.reason}): ${sourceRes.hint || 'log read failed'}`);
                    return;
                }
                const sourceLog = sourceRes.log;
                const survivors = truncateCommits(sourceLog.commits, mesId + 1);
                if (survivors.length === 0) return;
                const result = await runtime.updateChatState(
                    logNamespace,
                    () => ({ version: LOG_VERSION, commits: survivors }),
                    { target: targetTarget },
                );
                if (!result || result.ok === false) {
                    const hint = logWriteFailedHint(namespace, result?.hint);
                    console.warn(`[floor-state:${namespace}] branch inheritance write failed (${STATE_ERROR_REASONS.LOG_WRITE_FAILED}): ${hint}`);
                }
            } catch (error) {
                console.warn(`[floor-state:${namespace}] branch inheritance failed`, error);
            }
        });
    }

    // --- structural-event handlers (driven by core via settle* exports) ---

    const __handleChatChanged = async () => {
        if (destroyed) return;
        invalidateCache();
    };
    const __handleMessageSwiped = async () => {
        if (destroyed) return;
        invalidateCache();
    };
    const __handleMessageDeleted = (fromFloor, origin) => handleMessageDeleted(fromFloor, origin);
    const __handleSwipeDeleted = (payload, origin) => handleSwipeDeleted(payload, origin);
    const __handleBranchCreated = (payload) => handleBranchCreated(payload);

    // --- public API ---

    /**
     * Apply RFC 6902 operations as a new commit at the current chat tail
     * (floor, swipeId).
     *
     * The operations MUST be an incremental diff from the current materialized
     * state to the desired next state. Replay (`computeTargetState` in core.js)
     * walks commits in order and applies surviving patches against `{}` — each
     * commit assumes the prior surviving commits' patches are already in place.
     * Snapshot-from-empty patches (a commit that overwrites the whole state)
     * defeat the point of the log: every commit then carries a full state copy,
     * blowing up log size.
     *
     * If you have a fresh `next` object rather than a precomputed diff, prefer
     * `update(reducer)` — it reads the current state, runs your reducer, and
     * computes the diff for you.
     *
     * Single-write semantics: the log is the only persisted source of truth.
     * Materialized state is derived on demand via `get()` (log replay). A
     * successful patch means exactly one log append landed; there is no
     * separate data-namespace write that could disagree with the log.
     *
     * Plugins that attach state to a non-tail floor (e.g. a memory extension
     * tagging an older message) can pass an explicit `{ floor }` — the swipeId
     * is then read from that floor's current swipe, or can be pinned with
     * `{ floor, swipeId }`. An invalid override (out-of-range floor, negative
     * swipeId) is rejected so misuse fails fast instead of silently
     * mis-attributing the commit.
     *
     * @param {object[]} operations — incremental RFC 6902 diff (prev → next)
     * @param {{floor?: number, swipeId?: number}} [options]
     * @returns {Promise<boolean>} true on success
     */
    async function patch(operations, options) {
        if (destroyed) {
            return makeStateError(STATE_ERROR_REASONS.INSTANCE_DESTROYED,
                `floor-state instance for namespace=${namespace} was destroyed`);
        }
        if (!Array.isArray(operations)) {
            return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
                'operations must be an array');
        }
        if (operations.length === 0) {
            return makeStateOk({ updated: false });
        }
        const origin = captureOrigin(runtime);
        return enqueueWrite(async () => {
            if (destroyed) {
                return makeStateError(STATE_ERROR_REASONS.INSTANCE_DESTROYED,
                    `floor-state instance for namespace=${namespace} was destroyed`);
            }
            return patchImpl(operations, options, origin);
        });
    }

    /**
     * Internal patch impl. Callers MUST already hold the updateQueue slot
     * (either via `patch()`'s enqueue wrapper or `update()`'s enqueued
     * run block). This is why `run` inside `update()` calls `patchImpl`
     * rather than `patch` — re-enqueueing from inside the queued task
     * would deadlock (Promise chain never resolves because the outer task
     * is waiting on the inner enqueue slot, which waits on the outer task).
     *
     * Reads chat/log inline so target resolution and monotonicity checks
     * observe queue-coherent state. Callers that computed target off a
     * stale snapshot would otherwise land patches whose floor is below
     * the log tail written by an earlier queued op.
     */
    async function patchImpl(operations, options, origin) {
        if (!isChatLoaded(runtime, origin)) return targetChanged();
        const chat = runtime.getChat();
        const hasOverride = options !== null && options !== undefined
            && typeof options === 'object'
            && options.floor !== undefined && options.floor !== null;
        const target = hasOverride
            ? resolveCommitTarget(chat, options)
            : inferCommitTargetFromChat(chat);
        if (!target) {
            if (hasOverride) {
                const len = Array.isArray(chat) ? chat.length : 0;
                return makeStateError(STATE_ERROR_REASONS.VALIDATION_COMMIT,
                    `override floor=${options?.floor} out of range (chat.length=${len})`);
            }
            return makeStateOk({ updated: false });
        }
        // Taken before any wait: a chat that is opened or reloaded meanwhile replaces the live messages.
        const swipeMap = buildSwipeMapFromChat(chat);

        // Monotonicity check against the active replay timeline: refuse an
        // override below the highest surviving commit on the live chat, while
        // letting `appendCommit` prune unreachable commits (inactive swipes or
        // out-of-range floors) strictly above `target.floor`.
        if (hasOverride) {
            const logRes = await readLog({ target: origin.target });
            if (!isChatLoaded(runtime, origin)) return targetChanged();
            if (!logRes.ok) {
                return makeStateError(logRes.reason, logRes.hint || 'failed to read commit log');
            }
            const log = logRes.log;
            const activeTailFloor = getActiveLogTailFloor(log.commits, swipeMap);
            if (activeTailFloor > target.floor) {
                return makeStateError(STATE_ERROR_REASONS.VALIDATION_COMMIT,
                    `override floor=${target.floor} below log tail=${activeTailFloor}, would violate monotonicity`);
            }
        }

        beginPending();
        try {
            const appendResult = await appendCommit({
                floor: target.floor,
                swipeId: target.swipeId,
                patches: operations,
            }, swipeMap, origin.target);
            if (!appendResult.ok) return appendResult;
            invalidateCache();
            return makeStateOk({ updated: true });
        } finally {
            endPending();
        }
    }

    /**
     * Read current state, run reducer, diff into incremental RFC 6902
     * operations, apply patch + append commit. Returns false on patch
     * failure. Preferred over `patch()` when you have a fresh `next` object
     * rather than a precomputed diff — `update` guarantees the recorded
     * patches are incremental against the current materialized state, which
     * is what replay expects.
     *
     * Accepts the same `{ floor, swipeId? }` override as `patch()`; when
     * provided, the resulting commit is tagged with the override instead of
     * the chat tail. The reducer always sees the materialized current state —
     * the override only controls which (floor, swipeId) the diff is attributed
     * to in the commit log.
     *
     * @param {(state: object) => object} reducer
     * @param {{floor?: number, swipeId?: number}} [options]
     * @returns {Promise<boolean>}
     */
    async function update(reducer, options) {
        if (destroyed) {
            return makeStateError(STATE_ERROR_REASONS.INSTANCE_DESTROYED,
                `floor-state instance for namespace=${namespace} was destroyed`);
        }
        if (typeof reducer !== 'function') {
            return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
                `updater must be a function (got: ${typeof reducer})`);
        }
        const origin = captureOrigin(runtime);
        return enqueueWrite(async () => {
            if (destroyed) {
                return makeStateError(STATE_ERROR_REASONS.INSTANCE_DESTROYED,
                    `floor-state instance for namespace=${namespace} was destroyed`);
            }
            if (!isChatLoaded(runtime, origin)) return targetChanged();
            const readResult = await readState(origin);
            if (!readResult.ok) return readResult;
            const current = readResult.state ?? {};
            let next;
            try {
                next = await reducer(current);
            } catch (reducerError) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    `reducer threw: ${String(reducerError?.message || reducerError)}`,
                );
            }
            if (!next || typeof next !== 'object' || Array.isArray(next)) {
                return makeStateOk({ updated: false });
            }
            const operations = await runtime.buildObjectPatchOperationsAsync(current, next);
            if (!Array.isArray(operations) || operations.length === 0) {
                return makeStateOk({ updated: false });
            }
            // Call patchImpl directly — we already own the queue slot; going
            // through patch() would re-enqueue and deadlock.
            return patchImpl(operations, options, origin);
        });
    }

    /**
     * Replace the entire commit log with the supplied commit list, atomically.
     *
     * Use this for import / rebuild / reset workflows — anything that wants
     * to install a fresh history rather than append to the existing one.
     * Passing an empty array clears the log.
     *
     * Every commit is validated against `isValidCommit` plus a chat-range
     * check on its `floor` (must be `< chat.length`); the whole batch is
     * rejected if any commit fails, so the log never lands in a partly-valid
     * state. Single underlying write — there is no separate data namespace
     * to keep in sync (the log is the only persisted source of truth; see
     * `get()` for replay semantics).
     *
     * @param {object[]} commits — commit list in replay order
     * @returns {Promise<boolean>} true when the new log is durably persisted
     */
    async function reset(commits) {
        if (destroyed) {
            return makeStateError(STATE_ERROR_REASONS.INSTANCE_DESTROYED,
                `floor-state instance for namespace=${namespace} was destroyed`);
        }
        if (!Array.isArray(commits)) {
            return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS, 'commits must be an array');
        }
        const origin = captureOrigin(runtime);
        return enqueueWrite(async () => {
            if (destroyed) {
                return makeStateError(STATE_ERROR_REASONS.INSTANCE_DESTROYED,
                    `floor-state instance for namespace=${namespace} was destroyed`);
            }
            if (!isChatLoaded(runtime, origin)) return targetChanged();
            const chat = runtime.getChat();
            const chatLen = Array.isArray(chat) ? chat.length : 0;
            for (let i = 0; i < commits.length; i++) {
                const commit = commits[i];
                if (!isValidCommit(commit)) {
                    return makeStateError(STATE_ERROR_REASONS.VALIDATION_COMMIT,
                        `commit #${i}: malformed`);
                }
                if (commit.floor >= chatLen) {
                    return makeStateError(STATE_ERROR_REASONS.VALIDATION_COMMIT,
                        `commit #${i}: floor=${commit.floor} out of range (chat.length=${chatLen})`);
                }
            }
            beginPending();
            try {
                const writeResult = await writeLog({ version: LOG_VERSION, commits }, origin.target);
                if (!writeResult.ok) return writeResult;
                invalidateCache();
                return makeStateOk({ updated: true });
            } finally {
                endPending();
            }
        });
    }

    /**
     * Materialize the log into in-memory state. Replays surviving commits
     * filtered by the current chat's swipe map. Pure function over the log
     * + chat — never touches disk for the data namespace (that namespace is
     * no longer the source of truth; the log is). Result is structuredClone'd
     * for the caller so cache contents stay encapsulated.
     *
     * Replay can throw when the commit chain is broken (RFC 6902 `test`
     * failures from a historical concurrent write — fs.update is now
     * serialized but old logs written before that fix may still contain
     * stale-prev-base commits). When that happens we locate the first
     * failing commit, identify its `floor`, back the full log up to
     * `<ns>__orphans`, and truncate every commit on that floor or later.
     * The race producing these bad commits always writes to the in-flight
     * (chat-tail) floor, so a truncate by broken floor preserves all prior
     * floors' state and discards the racing siblings together with the
     * actual broken commit — equivalent to the user manually deleting the
     * in-flight message.
     *
     * @returns {Promise<object|null>}
     */
    async function get() {
        return readState(captureOrigin(runtime));
    }

    async function readState(origin) {
        if (destroyed) {
            return { ok: false, state: null,
                reason: STATE_ERROR_REASONS.INSTANCE_DESTROYED,
                hint: `floor-state instance for namespace=${namespace} was destroyed` };
        }
        await migrateIfNeeded();
        if (!isChatLoaded(runtime, origin)) return { ...targetChanged(), state: null };
        // `/ask` selects another character, but what was cached before it still fits the loaded messages.
        if (cachedReplay !== CACHE_UNSET && ((origin.isPaused && !cachedOrigin.isPaused)
            || getChatStateTargetKey(cachedOrigin.target) === getChatStateTargetKey(origin.target))) {
            return { ok: true, state: cachedReplay === null ? null : structuredClone(cachedReplay) };
        }
        const logRes = await readLog({ target: origin.target });
        if (!isChatLoaded(runtime, origin)) return { ...targetChanged(), state: null };
        if (!logRes.ok) {
            return {
                ok: false,
                state: null,
                reason: logRes.reason,
                ...(logRes.hint ? { hint: logRes.hint } : {}),
            };
        }
        const log = logRes.log;
        invalidateCache(); // may still hold the state of the previous chat
        cachedOrigin = origin;
        if (log.commits.length === 0) {
            cachedReplay = null;
            return { ok: true, state: null };
        }
        const swipeMap = buildSwipeMapFromChat(runtime.getChat());
        let recoveredThisCall = false;
        try {
            cachedReplay = computeTargetState(log.commits, swipeMap);
        } catch (error) {
            console.warn(`[floor-state:${namespace}] replay failed, truncating by broken floor`, error);
            const recovered = await recoverByTruncatingBrokenFloor(log, swipeMap, error, origin.target);
            if (!isChatLoaded(runtime, origin)) return { ...targetChanged(), state: null };
            if (recovered && recovered.ok === false) {
                cachedReplay = CACHE_UNSET;
                return recovered;
            }
            cachedReplay = recovered;
            cachedOrigin = origin;
            recoveredThisCall = true;
        }
        const envelope = { ok: true, state: cachedReplay === null ? null : structuredClone(cachedReplay) };
        // One-shot signal: only the caller whose fs.get() actually drove the
        // truncate-recovery sees `recovered: true`. Subsequent calls hit the
        // `cachedReplay !== CACHE_UNSET` fast path above and get the plain
        // envelope. Consumers use this to fire a one-time user-visible
        // notification exactly when data was lost — not on every later refresh
        // that happens to observe the leftover `<ns>__orphans` sidecar.
        if (recoveredThisCall) envelope.recovered = true;
        return envelope;
    }

    /**
     * Locate the first commit whose patches throw on replay, back the full
     * log up to `<ns>__orphans` (annotated with brokenCommitIndex /
     * brokenFloor / error), then rewrite the log keeping only commits whose
     * floor is strictly less than the broken floor. Returns the recomputed
     * target state, or null when nothing survives the truncate.
     *
     * Truncating by floor (not by commit index) is deliberate: concurrent
     * writes that produce broken commits all target the same in-flight chat
     * tail, so the broken commit's siblings on that floor are part of the
     * same racing batch and would otherwise leave half-applied garbage in
     * the graph. Truncating the whole floor produces the same outcome as
     * the user manually deleting that message — which is what they'd do
     * anyway once they noticed the broken state.
     */
    async function recoverByTruncatingBrokenFloor(log, swipeMap, replayError, target) {
        let probe = {};
        let brokenIndex = -1;
        for (let i = 0; i < log.commits.length; i++) {
            const commit = log.commits[i];
            if (!shouldKeepCommit(commit, swipeMap)) continue;
            try { probe = applyPatch(probe, commit.patches, false, true).newDocument; } catch (_) { brokenIndex = i; break; }
        }
        if (brokenIndex < 0) {
            return { ok: false, state: null,
                reason: STATE_ERROR_REASONS.REPLAY_BROKEN,
                hint: `replay failed but no broken commit found: ${String(replayError?.message || replayError)}` };
        }
        const brokenFloor = log.commits[brokenIndex].floor;
        if (typeof runtime.updateChatState === 'function') {
            const backupResult = await runtime.updateChatState(
                `${namespace}__orphans`,
                () => ({
                    recoveredFromBrokenLog: true,
                    replayError: String(replayError?.message || replayError || 'unknown'),
                    brokenCommitIndex: brokenIndex,
                    brokenFloor,
                    brokenLog: log,
                }),
                { target, maxOperations: 16000 },
            );
            if (!backupResult.ok) {
                console.warn(`[floor-state:${namespace}] recovery: orphans backup write failed (${backupResult.reason}): ${backupResult.hint}, continuing`);
            }
        }
        const survivors = log.commits.filter((c) => c.floor < brokenFloor);
        const writeResult = await writeLog({ version: LOG_VERSION, commits: survivors }, target);
        if (!writeResult.ok) {
            return { ok: false, state: null,
                reason: STATE_ERROR_REASONS.REPLAY_BROKEN,
                hint: `replay failed at commit #${brokenIndex} (floor=${brokenFloor}); recovery write also failed: ${writeResult.hint}` };
        }
        if (survivors.length === 0) return null;
        return computeTargetState(survivors, buildSwipeMapFromChat(runtime.getChat()));
    }

    /**
     * One-shot promotion of the legacy data namespace into a fresh log
     * baseline. Runs on first `get()` per instance. Two cases:
     *
     *   1. `data == null` — nothing to promote, mark done and skip.
     *
     *   2. `data != null` — capture any drift between the data sidecar and
     *      log replay to `<namespace>__orphans`, then delete the data
     *      sidecar.
     *
     * If replay throws while computing the drift baseline we silently
     * swallow the failure and still delete the data sidecar: the broken-log
     * recovery in `get()` handles replay failures on its own and the
     * orphans backup it writes carries everything needed for forensics.
     *
     * Idempotent: success marks `migrationDone = true`. Failure also marks
     * done — we don't want to loop on a permanently broken state; the next
     * `get()` will surface the underlying error to the caller.
     */
    async function migrateIfNeeded() {
        if (migrationDone) return;
        if (migrationPromise) return migrationPromise;
        const { target } = captureOrigin(runtime);
        migrationPromise = (async () => {
            try {
                const dataResult = await runtime.getChatState(namespace, { target });
                // Read failed transiently? Don't latch — retry on next get().
                if (dataResult && dataResult.ok === false) {
                    if (isTransientReason(dataResult.reason)) {
                        console.warn(`[floor-state:${namespace}] migration read failed transiently (${dataResult.reason}): ${dataResult.hint}; will retry on next get()`);
                        return;
                    }
                    console.warn(`[floor-state:${namespace}] migration read failed terminally (${dataResult.reason}): ${dataResult.hint}; abandoning migration`);
                    migrationDone = true;
                    return;
                }
                const data = dataResult?.ok ? dataResult.state : dataResult;
                if (data == null || typeof data !== 'object') {
                    migrationDone = true;
                    return;
                }
                const logRes = await readLog({ target });
                if (!logRes.ok) {
                    if (isTransientReason(logRes.reason)) {
                        console.warn(`[floor-state:${namespace}] migration log read failed transiently (${logRes.reason}): ${logRes.hint}; will retry on next get()`);
                        return;
                    }
                    console.warn(`[floor-state:${namespace}] migration log read failed terminally (${logRes.reason}): ${logRes.hint}; abandoning migration`);
                    migrationDone = true;
                    return;
                }
                const log = logRes.log;
                let replay = {};
                if (log.commits.length > 0) {
                    try { replay = computeTargetState(log.commits, buildSwipeMapFromChat(runtime.getChat())); } catch (_) { /* leave replay as {} */ }
                }
                await captureOrphansAndDeleteData(data, replay, target);
                migrationDone = true;
            } catch (error) {
                if (error?.retryable) {
                    console.warn(`[floor-state:${namespace}] migration failed retryably, will retry on next access`, error);
                    return;
                }
                console.error(`[floor-state:${namespace}] migration failed, marking done to avoid loop`, error);
                migrationDone = true;
            } finally {
                migrationPromise = null;
            }
        })();
        return migrationPromise;
    }

    async function captureOrphansAndDeleteData(data, replay, target) {
        let diff = [];
        if (typeof runtime.buildObjectPatchOperationsAsync === 'function') {
            try {
                diff = await runtime.buildObjectPatchOperationsAsync(replay, data);
            } catch (diffErr) {
                console.warn(`[floor-state:${namespace}] migration: diff failed, treating entire data as drift`, diffErr);
                diff = [{ op: 'replace', path: '', value: data }];
            }
        }
        if (Array.isArray(diff) && diff.length > 0 && typeof runtime.updateChatState === 'function') {
            const backupResult = await runtime.updateChatState(
                `${namespace}__orphans`,
                () => ({ dataPayload: data, replayPayload: replay, diff }),
                { target, maxOperations: 16000 },
            );
            if (!backupResult.ok) {
                console.warn(`[floor-state:${namespace}] migration: orphans backup write failed (${backupResult.reason}): ${backupResult.hint}; preserving legacy data, will retry next mount`);
                const retryErr = new Error('migration backup failed');
                retryErr.retryable = true;
                throw retryErr;
            }
        }
        if (typeof runtime.deleteChatState === 'function') {
            const deleteResult = await runtime.deleteChatState(namespace, { target });
            if (!deleteResult.ok) {
                console.warn(`[floor-state:${namespace}] migration: delete failed (${deleteResult.reason}): ${deleteResult.hint}; will retry next mount`);
                const retryErr = new Error('migration delete failed');
                retryErr.retryable = true;
                throw retryErr;
            }
        }
    }

    /**
     * Resolve when no write or structural settle is in flight. Plugins that
     * read state inside event handlers should `await ready()` first to avoid
     * stale reads against an unsettled log.
     *
     * @returns {Promise<void>}
     */
    function ready() {
        return readyPromise;
    }

    /**
     * Detach from the registry. Optional — most instances live for the page session.
     *
     * `purge: true` additionally deletes the log sidecar from disk for the
     * current target. Use this when the namespace is being permanently
     * abandoned (e.g. a plugin's "reset / wipe" UI action). The data
     * namespace, if any legacy file still exists, is left alone — that one
     * is migration's responsibility on next mount.
     *
     * @param {{purge?: boolean}} [options]
     * @returns {Promise<{ok: true} | {ok: false, reason: string, hint: string}>}
     *     `{ok: true}` on detach (always succeeds unless purge was requested
     *     and the underlying chat-state delete failed, in which case the
     *     embedded chat-state failure envelope is returned).
     */
    async function destroy({ purge = false } = {}) {
        if (destroyed) return makeStateOk();
        destroyed = true;
        allInstances.delete(instance);
        pendingCount = 0;
        if (pendingResolver) { const r = pendingResolver; pendingResolver = null; r(); }
        invalidateCache();
        if (!purge) return makeStateOk();
        if (typeof runtime.deleteChatState !== 'function') {
            console.warn(`[floor-state:${namespace}] destroy(purge): deleteChatState unavailable`);
            return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
                'deleteChatState dep is missing');
        }
        const deleteResult = await runtime.deleteChatState(logNamespace);
        if (!deleteResult || deleteResult.ok === false) {
            const hint = deleteResult?.hint || 'log sidecar delete rejected';
            console.warn(`[floor-state:${namespace}] destroy(purge): delete failed: ${hint}`);
            return makeStateError(
                deleteResult?.reason || STATE_ERROR_REASONS.HTTP_ERROR,
                hint,
            );
        }
        return makeStateOk();
    }

    /**
     * Read-only accessor: how many commits are currently persisted in the
     * private log sidecar. Read failure or destroyed instance → 0.
     *
     * Consumers use this to distinguish "genuinely empty state" from
     * "replay returned empty because chat state can't project the log"
     * (e.g. chat array is empty mid-load, all commits skipped by
     * shouldKeepCommit's swipeMap check). When log has commits but
     * replay is empty, callers should preserve their cache rather than
     * overwriting with an empty payload — otherwise a subsequent write
     * would diff `realLog → empty` and persist a graph-wiping commit.
     */
    async function getLogSize() {
        if (destroyed) return 0;
        const logRes = await readLog();
        return logRes.ok && Array.isArray(logRes.log?.commits) ? logRes.log.commits.length : 0;
    }

    const instance = Object.freeze({
        namespace,
        patch,
        update,
        reset,
        get,
        getLogSize,
        ready,
        destroy,
        // Internal handlers driven by floor-state.settle* / invalidateFloorStateCache — not for plugin use.
        __captureOrigin: () => captureOrigin(runtime),
        __invalidateCache: invalidateCache,
        __invalidateChatStateCache: typeof runtime.invalidateChatStateCache === 'function'
            ? runtime.invalidateChatStateCache
            : null,
        __handleChatChanged,
        __handleMessageSwiped,
        __handleMessageDeleted,
        __handleSwipeDeleted,
        __handleBranchCreated,
    });

    allInstances.add(instance);

    return instance;
}
