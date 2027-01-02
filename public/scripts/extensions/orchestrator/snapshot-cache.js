/**
 * Anchor + active-snapshot cache for the orchestrator.
 *
 * Owns two pieces of module-private state, both scoped to the active
 * chat by `chatKey`:
 *
 *   1. `latestAnchorMap` — a copy of the floor-state data namespace
 *      (`{ chatIndex → snapshot }`) that the UI / panel rendering paths
 *      read synchronously. It is rebuilt after every orchestration
 *      commit, after every chat-structural event, and on chat change.
 *      A null value means "no chat is loaded"; an empty object means
 *      "loaded but no anchors yet".
 *
 *   2. `latestOrchestrationSnapshot` — the single anchor entry that is
 *      currently "active" for capsule injection. Picked by
 *      `pickLatestValidSnapshot` (highest 0-based chat index whose
 *      anchor message still exists and whose stored content hash matches
 *      the live message). Falls to null when no entry is valid.
 *
 * Both state slots are cleared together by `clearCacheForChatChange`
 * when the page chat key transitions away from the cached chat.
 *
 * The set of structural events that can invalidate cached entries is
 * handled by `persistence.js` at the floor-state layer; this module
 * just rereads the data namespace and reselects the active snapshot
 * via `refreshOrchestratorStateAfterStructuralEvent`.
 *
 * `getChatKey` and `getCurrentAvatar` live here because every cache
 * operation needs them; the runner inline trace builders (loop / agenda
 * / spec) also import `getChatKey` from this module so the run-panel
 * store can scope the active run to the current chat.
 */

import {
    buildLastUserAnchorFromMessages,
    compactStageOutputs,
    getAnchorMessageAt,
    isStoredOrchestrationSnapshotValidForMessages,
    normalizeAnchorChatIndex,
} from './anchors.js';
import {
    commitAnchorSnapshot,
    loadAnchorMap,
    migrateLegacyAnchorsIfNeeded,
    pickLatestValidSnapshot,
} from './persistence.js';
import { i18nFormat } from './i18n.js';
import { STATE_ERROR_REASONS, makeStateError } from '../../lib/state-errors.js';

const MODULE_NAME = 'orchestrator';

let latestOrchestrationSnapshot = null;
let latestAnchorMap = null;

export function getCurrentAvatar(context) {
    return context?.characters?.[context?.characterId]?.avatar || '';
}

export function getChatKey(context) {
    const chatId = String(context?.chatId || context?.getCurrentChatId?.() || '').trim();
    if (context?.groupId) {
        return `group:${context.groupId}:${chatId}`;
    }
    const avatar = String(context?.characters?.[context?.characterId]?.avatar || '').trim();
    if (!avatar || !chatId) {
        return '';
    }
    return `char:${avatar}:${chatId}`;
}

/** Key of the saved `chatOverrides` setting. The override of a group applies to all of its chats. */
export function getChatOverrideKey(context) {
    return context?.groupId ? `group:${context.groupId}` : getChatKey(context);
}

export function getActiveSnapshot() {
    return latestOrchestrationSnapshot;
}

export function setActiveSnapshot(snapshot) {
    latestOrchestrationSnapshot = snapshot && typeof snapshot === 'object' ? snapshot : null;
}

export function clearCacheForChatChange() {
    latestOrchestrationSnapshot = null;
    latestAnchorMap = null;
}

function setLatestAnchorMap(chatKey, anchors) {
    const normalizedChatKey = String(chatKey || '').trim();
    if (!normalizedChatKey) {
        latestAnchorMap = null;
        return;
    }
    const map = anchors && typeof anchors === 'object' && !Array.isArray(anchors) ? anchors : {};
    latestAnchorMap = { chatKey: normalizedChatKey, anchors: structuredClone(map) };
}

export function getLoadedAnchorMap(context) {
    const chatKey = getChatKey(context);
    if (!latestAnchorMap || String(latestAnchorMap.chatKey || '') !== String(chatKey || '')) {
        return {};
    }
    return latestAnchorMap.anchors;
}

export function getLoadedOrchestrationHistoryAnchors(context) {
    const map = getLoadedAnchorMap(context);
    return Object.keys(map)
        .map(normalizeAnchorChatIndex)
        .filter((value) => value >= 0)
        .sort((a, b) => a - b);
}

export function setLatestOrchestrationSnapshotFromPick(chatKey, pick) {
    const normalizedChatKey = String(chatKey || '').trim();
    const anchorChatIndex = normalizeAnchorChatIndex(pick?.chatIndex);
    if (!normalizedChatKey || !pick || anchorChatIndex < 0) {
        latestOrchestrationSnapshot = null;
        return;
    }
    latestOrchestrationSnapshot = {
        chatKey: normalizedChatKey,
        anchorChatIndex,
        anchorHash: String(pick.snapshot?.anchorHash || '').trim(),
        capsuleText: String(pick.snapshot?.capsuleText || '').trim(),
        stageOutputs: Array.isArray(pick.snapshot?.stageOutputs)
            ? structuredClone(pick.snapshot.stageOutputs)
            : [],
    };
}

/**
 * Refresh `latestOrchestrationSnapshot` from the cached anchor map for
 * the given chat. Synchronous. Uses `pickLatestValidSnapshot` to find
 * the highest-floor entry whose anchor message still exists and whose
 * stored hash matches the live message text.
 */
export function refreshActiveSnapshotFromCache(context) {
    const chatKey = getChatKey(context);
    if (!chatKey) {
        latestOrchestrationSnapshot = null;
        return null;
    }
    const map = getLoadedAnchorMap(context);
    const pick = pickLatestValidSnapshot(context, map);
    setLatestOrchestrationSnapshotFromPick(chatKey, pick);
    return latestOrchestrationSnapshot;
}

/**
 * Read the floor-state data namespace, run the legacy migration if a
 * pre-v2 chat is being opened for the first time, and refresh the
 * in-memory caches that drive UI rendering.
 *
 * Safe to call repeatedly — the migration is idempotent and the
 * floor-state instance shares its ready gate so concurrent calls
 * coalesce on the same `fs.ready()` promise.
 */
export async function loadOrchestratorChatState(context) {
    const chatKey = getChatKey(context);
    if (!chatKey) {
        latestOrchestrationSnapshot = null;
        latestAnchorMap = null;
        return;
    }

    try {
        await migrateLegacyAnchorsIfNeeded(context);
        const map = await loadAnchorMap(context);
        if (getChatKey(context) !== chatKey) return;
        setLatestAnchorMap(chatKey, map);
        refreshActiveSnapshotFromCache(context);
    } catch (error) {
        // Another chat was opened meanwhile and loads its own state.
        if (error?.reason === STATE_ERROR_REASONS.VALIDATION_TARGET) return;
        console.error(`[${MODULE_NAME}] Failed to load orchestration state`, error);
        globalThis.toastr?.error?.(i18nFormat('Failed to load orchestration state: ${0}', String(error?.message || error)));
    }
}

export function getLatestOrchestrationEntry(context) {
    const chatKey = getChatKey(context);
    if (!latestOrchestrationSnapshot || typeof latestOrchestrationSnapshot !== 'object') {
        return null;
    }
    if (String(latestOrchestrationSnapshot.chatKey || '') !== String(chatKey || '')) {
        return null;
    }
    const anchorChatIndex = normalizeAnchorChatIndex(latestOrchestrationSnapshot.anchorChatIndex);
    const injectedText = String(latestOrchestrationSnapshot.capsuleText || '').trim();
    if (anchorChatIndex < 0 || !injectedText) {
        return null;
    }
    return {
        anchorChatIndex,
        anchorFloor: anchorChatIndex + 1,
        injectedText,
    };
}

export function canReuseLatestOrchestrationSnapshot(chatKey, anchor) {
    if (!latestOrchestrationSnapshot || typeof latestOrchestrationSnapshot !== 'object') {
        return false;
    }
    if (!anchor || typeof anchor !== 'object') {
        return false;
    }
    if (String(latestOrchestrationSnapshot.chatKey || '') !== String(chatKey || '')) {
        return false;
    }
    const storedIndex = normalizeAnchorChatIndex(latestOrchestrationSnapshot.anchorChatIndex);
    const candidateIndex = normalizeAnchorChatIndex(anchor.chatIndex);
    return storedIndex >= 0
        && storedIndex === candidateIndex
        && String(latestOrchestrationSnapshot.anchorHash || '') === String(anchor.hash || '');
}

/**
 * Persist a freshly-completed orchestration as a floor-state commit, and
 * refresh the in-memory cache + active snapshot so subsequent reads see
 * the new entry. Anchors past the new floor are not proactively pruned —
 * floor-state's structural-event handlers drop them when the user
 * actually deletes / swipes the higher floors. If the user merely
 * generates again at a lower floor without truncating, the higher
 * entries stay in the namespace but are filtered at consume time by the
 * anchor-hash + is_user check.
 *
 * Returns the freshly-stored active snapshot, or null when the input
 * was incomplete. Callers that need a UI rebuild after the state
 * changes should refresh their own view of the result.
 */
export async function storeCompletedOrchestrationSnapshot(context, anchor, capsuleText, stageOutputs) {
    const chatKey = getChatKey(context);
    const anchorChatIndex = normalizeAnchorChatIndex(anchor?.chatIndex);
    const anchorHash = String(anchor?.hash || '').trim();
    const nextCapsuleText = String(capsuleText || '').trim();
    if (!chatKey || anchorChatIndex < 0 || !anchorHash || !nextCapsuleText) {
        return null;
    }

    const nextSnapshot = {
        anchorHash,
        capsuleText: nextCapsuleText,
        stageOutputs: compactStageOutputs(stageOutputs || []),
    };

    const result = await commitAnchorSnapshot(context, anchor, nextSnapshot);
    // Another chat was opened meanwhile, and the cache holds its anchors now.
    if (getChatKey(context) !== chatKey || result.reason === STATE_ERROR_REASONS.VALIDATION_TARGET) {
        return null;
    }
    if (!result.ok) {
        throw new Error(`Failed to persist orchestration snapshot (${result.reason}): ${result.hint}`);
    }

    const map = { ...getLoadedAnchorMap(context), [anchorChatIndex]: nextSnapshot };
    setLatestAnchorMap(chatKey, map);
    setLatestOrchestrationSnapshotFromPick(chatKey, {
        chatIndex: anchorChatIndex,
        snapshot: nextSnapshot,
    });
    return latestOrchestrationSnapshot;
}

function shallowEqualAnchorMaps(left, right) {
    const leftKeys = Object.keys(left || {}).sort();
    const rightKeys = Object.keys(right || {}).sort();
    if (leftKeys.length !== rightKeys.length) return false;
    for (let i = 0; i < leftKeys.length; i++) {
        if (leftKeys[i] !== rightKeys[i]) return false;
    }
    return true;
}

function shallowEqualActiveSnapshots(left, right) {
    if (!left && !right) return true;
    if (!left || !right) return false;
    return String(left.chatKey || '') === String(right.chatKey || '')
        && normalizeAnchorChatIndex(left.anchorChatIndex) === normalizeAnchorChatIndex(right.anchorChatIndex)
        && String(left.anchorHash || '') === String(right.anchorHash || '')
        && String(left.capsuleText || '') === String(right.capsuleText || '');
}

/**
 * After a structural event (chat change, message delete, message edit),
 * re-read the floor-state data namespace and reselect the active snapshot.
 * Returns whether the active snapshot or the anchor set actually changed,
 * so callers can decide whether to clear the capsule prompt and refresh
 * the UI.
 */
export async function refreshOrchestratorStateAfterStructuralEvent(context) {
    const chatKey = getChatKey(context);
    if (!chatKey) {
        latestOrchestrationSnapshot = null;
        latestAnchorMap = null;
        return { activeChanged: false, mapChanged: false };
    }

    const previousActive = latestOrchestrationSnapshot;
    const previousMap = getLoadedAnchorMap(context);

    let map;
    try {
        map = await loadAnchorMap(context);
    } catch (error) {
        if (error?.reason === STATE_ERROR_REASONS.VALIDATION_TARGET) {
            return { activeChanged: false, mapChanged: false };
        }
        console.error(`[${MODULE_NAME}] Failed to refresh orchestration state`, error);
        globalThis.toastr?.error?.(i18nFormat('Failed to load orchestration state: ${0}', String(error?.message || error)));
        return { activeChanged: false, mapChanged: false };
    }
    if (getChatKey(context) !== chatKey) return { activeChanged: false, mapChanged: false };
    setLatestAnchorMap(chatKey, map);
    refreshActiveSnapshotFromCache(context);

    const mapChanged = !shallowEqualAnchorMaps(previousMap, map);
    const activeChanged = !shallowEqualActiveSnapshots(previousActive, latestOrchestrationSnapshot);
    return { activeChanged, mapChanged };
}

/**
 * Persist a snapshot that the user just hand-edited (Edit Last
 * Orchestration popup). Re-reads the live chat to derive the floor-state
 * commit tag (chatIndex + swipeId) so future structural events can still
 * invalidate the entry correctly.
 *
 * Returns a state envelope (`{ ok: true }` on success, `{ ok: false, reason, hint }`
 * when the anchor is invalid, the anchored user message has been deleted
 * or replaced, or the floor-state commit itself fails). Callers should
 * branch on `result.ok` and surface non-ok envelopes to the UI.
 *
 * @returns {Promise<{ ok: boolean, reason?: string, hint?: string }>}
 */
export async function persistEditedSnapshotToFloorState(context, snapshot) {
    const anchorChatIndex = normalizeAnchorChatIndex(snapshot?.anchorChatIndex);
    if (anchorChatIndex < 0) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS, 'snapshot anchorChatIndex missing or invalid');
    }
    const chatKey = getChatKey(context);
    const messages = Array.isArray(context?.chat) ? context.chat : [];
    const target = getAnchorMessageAt(messages, anchorChatIndex);
    if (!target?.message || !target.message.is_user) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_TARGET, 'anchored user message no longer present at chat index');
    }
    const swipeIdRaw = target.message.swipe_id;
    const swipeId = Number.isInteger(swipeIdRaw) && swipeIdRaw >= 0 ? swipeIdRaw : 0;
    const anchor = {
        chatIndex: anchorChatIndex,
        swipeId,
        hash: String(snapshot?.anchorHash || ''),
    };
    const dataSnapshot = {
        anchorHash: String(snapshot?.anchorHash || ''),
        capsuleText: String(snapshot?.capsuleText || ''),
        stageOutputs: Array.isArray(snapshot?.stageOutputs) ? snapshot.stageOutputs : [],
    };
    const result = await commitAnchorSnapshot(context, anchor, dataSnapshot);
    if (!result.ok) return result;
    if (chatKey && getChatKey(context) === chatKey) {
        const map = { ...getLoadedAnchorMap(context), [anchorChatIndex]: dataSnapshot };
        setLatestAnchorMap(chatKey, map);
    }
    return { ok: true };
}

/**
 * Find the most recent prior orchestration capsule text that is still
 * valid for the current chat array. Used by runtime modules to inject
 * the previous orchestration into a node prompt prelude.
 *
 * Both the current anchor and historical snapshot validation read from
 * the same message source (preferring raw `context.chat` over
 * regex-transformed `payload.coreChat`) so prompt-only regexes, hidden
 * floors, and visibility windows never cause hash mismatches.
 *
 * Caches the result on `payload.__lukerOrchPreviousCapsuleText` so the
 * function can be called multiple times within a single orchestration
 * run without rescanning the anchor map.
 */
export async function getPreviousOrchestrationCapsuleText(context, payload) {
    if (payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, '__lukerOrchPreviousCapsuleText')) {
        return String(payload.__lukerOrchPreviousCapsuleText || '');
    }
    const contextMessages = Array.isArray(context?.chat) ? context.chat : [];
    const coreMessages = Array.isArray(payload?.coreChat) ? payload.coreChat : [];
    const messages = contextMessages.length > 0 ? contextMessages : coreMessages;
    const chatKey = getChatKey(context);
    const currentAnchor = buildLastUserAnchorFromMessages(messages);
    const currentAnchorChatIndex = normalizeAnchorChatIndex(currentAnchor?.chatIndex);
    if (!chatKey || currentAnchorChatIndex < 0) {
        return '';
    }

    const candidateAnchors = getLoadedOrchestrationHistoryAnchors(context)
        .filter(anchorChatIndex => anchorChatIndex < currentAnchorChatIndex)
        .sort((left, right) => right - left);

    const anchorMap = getLoadedAnchorMap(context);
    for (const anchorChatIndex of candidateAnchors) {
        const snapshot = anchorMap[anchorChatIndex];
        if (!snapshot || !isStoredOrchestrationSnapshotValidForMessages(anchorChatIndex, snapshot, messages)) {
            continue;
        }
        const previousCapsuleText = String(snapshot.capsuleText || '').trim();
        if (payload && typeof payload === 'object') {
            payload.__lukerOrchPreviousCapsuleText = previousCapsuleText;
        }
        return previousCapsuleText;
    }

    if (payload && typeof payload === 'object') {
        payload.__lukerOrchPreviousCapsuleText = '';
    }
    return '';
}
