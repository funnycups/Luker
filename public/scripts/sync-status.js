/**
 * Sync status: reads what sync left for the user to decide (pending file
 * conflicts, chat conflict branches and restored chats, files sync cannot
 * update) and opens the Data window on its conflicts page on page load
 * while anything is pending, and again when a status check finds something
 * not shown yet. Also holds the helpers that page uses to preview, resolve
 * and dismiss those items.
 */
import * as scriptModule from '../script.js';
import { invalidateAllCharacterResources } from './character/resource-read.js';
import { eventSource, event_types } from './events.js';
import { invalidateFloorStateCache } from './floor-state.js';
import { getGroups, groups, openGroupById, openGroupChat, selected_group } from './group-chats.js';
import { t } from './i18n.js';
import { invalidateThemeResourceReads } from './lib/preset-resource-invalidation.js';
import { isUserFontsLoaded, refreshUserFonts } from './font-library.js';
import { invalidateResourceReadsByPrefix, invalidateResourceReadsWhere } from './resource-read.js';
import {
    isGenerationInFlight,
    isGenerationRuntimeSettled,
    onGenerationRuntimeSettled,
} from './state/generation-runtime-store.js';
import { initializeSyncActivity } from './sync-activity.js';

/**
 * Category of a synced path, by the user-directory layout of
 * `USER_DIRECTORY_TEMPLATE` in `src/constants.js` and the paths of
 * `src/sync/categories.js`. Longer prefixes come first.
 */
const PATH_CATEGORIES = [
    ['user/files/', 'user-files'],
    ['user/fonts/', 'fonts'],
    ['user/workflows/', 'comfy-workflows'],
    ['user/images/', 'user-images'],
    ['characters/', 'characters'],
    ['chats/', 'chats'],
    ['groups/', 'chats'],
    ['group chats/', 'chats'],
    ['worlds/', 'worlds'],
    ['card-apps/', 'card-apps'],
    ['skills/', 'skills'],
    ['OpenAI Settings/', 'openai-presets'],
    ['NovelAI Settings/', 'novelai-presets'],
    ['KoboldAI Settings/', 'koboldai-presets'],
    ['TextGen Settings/', 'textgen-presets'],
    ['instruct/', 'instruct'],
    ['context/', 'context'],
    ['sysprompt/', 'sysprompt'],
    ['reasoning/', 'reasoning'],
    ['themes/', 'themes'],
    ['movingUI/', 'movingUI'],
    ['QuickReplies/', 'quickreplies'],
    ['assets/', 'assets'],
    ['backgrounds/', 'backgrounds'],
    ['User Avatars/', 'avatars'],
    ['vectors/', 'vectors'],
    ['extensions/', 'extensions'],
    ['states/', 'global-states'],
    ['image-metadata.json', 'image-metadata'],
    ['stats.json', 'stats'],
    ['settings.json', 'settings'],
    ['secrets.json', 'secrets'],
];

const SETTINGS_REHYDRATE_CATEGORIES = new Set([
    'settings',
    'openai-presets',
    'novelai-presets',
    'koboldai-presets',
    'textgen-presets',
    'instruct',
    'context',
    'sysprompt',
    'reasoning',
    'themes',
    'movingUI',
    'quickreplies',
    'backgrounds',
    'global-states',
    'extensions',
]);
const CHARACTER_REHYDRATE_CATEGORIES = new Set(['characters', 'avatars', 'card-apps', 'worlds']);
const CHARACTER_RESOURCE_INVALIDATION_CATEGORIES = new Set(['characters', 'avatars', 'card-apps']);
const PRESET_CATEGORY_API_IDS = Object.freeze({
    'openai-presets': 'openai',
    'novelai-presets': 'novel',
    'koboldai-presets': 'kobold',
    'textgen-presets': 'textgenerationwebui',
    instruct: 'instruct',
    context: 'context',
    sysprompt: 'sysprompt',
    reasoning: 'reasoning',
});
const CATALOG_INVALIDATION_CATEGORIES = new Set([
    'settings',
    'worlds',
    'themes',
    'movingUI',
    'quickreplies',
    ...Object.keys(PRESET_CATEGORY_API_IDS),
]);
const PRESET_STATE_REHYDRATE_CATEGORIES = new Set([
    'settings',
    'characters',
    'openai-presets',
    'novelai-presets',
    'koboldai-presets',
    'textgen-presets',
]);
const WORLDS_REHYDRATE_CATEGORIES = new Set(['worlds']);
const GROUPS_REHYDRATE_CATEGORIES = new Set(['groups', 'chats']);
const CHAT_REHYDRATE_CATEGORIES = new Set(['chats']);

/** Merge cases in `src/sync/pipeline/cycle.js` that reconcile changes into live files. */
export const LIVE_APPLY_MERGE_CASES = new Set([
    'pairing-pull',
    'fast-forward',
    'merged',
    'merged-unrelated',
]);

/** @param {string} path Synced path */
export function categoryOfPath(path) {
    const normalized = String(path || '');
    return PATH_CATEGORIES.find(([prefix]) => (prefix.endsWith('/') ? normalized.startsWith(prefix) : normalized === prefix))?.[1] ?? null;
}

/**
 * Returns whether a sync or pairing response indicates the server reconciled
 * changes into local workspace files.
 *
 * @param {any} body
 * @returns {boolean}
 */
export function syncResponseAppliedLocalChanges(body) {
    if (!body || body.ok !== true) return false;
    if (LIVE_APPLY_MERGE_CASES.has(body.lastSync?.mergeCase)) return true;
    if (Number(body.conflicts) > 0) return true;
    return false;
}

let pendingDeferredRehydrateAll = false;
const pendingDeferredRehydrateCategories = new Set();
let unsubscribeDeferredGenerationSettle = null;

function isSyncRehydrateBlockedByGeneration() {
    return Boolean(isGenerationInFlight() || !isGenerationRuntimeSettled());
}

function clearDeferredRehydrateState() {
    pendingDeferredRehydrateAll = false;
    pendingDeferredRehydrateCategories.clear();
    if (typeof unsubscribeDeferredGenerationSettle === 'function') {
        unsubscribeDeferredGenerationSettle();
    }
    unsubscribeDeferredGenerationSettle = null;
}

function resolveEffectiveRehydrateCategories({ categories = null, paths = null } = {}) {
    if (Array.isArray(paths) && paths.length > 0) {
        const mapped = new Set();
        let hasUnknownPath = false;
        for (const p of paths) {
            const cat = categoryOfPath(p);
            if (cat) mapped.add(cat);
            else hasUnknownPath = true;
        }
        if (!hasUnknownPath && mapped.size > 0) {
            return mapped;
        }
        return null;
    }
    if (Array.isArray(categories) && categories.length > 0 && !categories.includes('all')) {
        return new Set(categories);
    }
    return null;
}

async function runSyncDomainRehydration(effectiveCategories) {
    const needsSettings = !effectiveCategories || [...effectiveCategories].some(cat => SETTINGS_REHYDRATE_CATEGORIES.has(cat));
    const needsWorlds = !effectiveCategories || [...effectiveCategories].some(cat => WORLDS_REHYDRATE_CATEGORIES.has(cat));
    const needsCharacters = !effectiveCategories || [...effectiveCategories].some(cat => CHARACTER_REHYDRATE_CATEGORIES.has(cat));
    const needsGroups = !effectiveCategories || [...effectiveCategories].some(cat => GROUPS_REHYDRATE_CATEGORIES.has(cat));
    const needsChats = !effectiveCategories || [...effectiveCategories].some(cat => CHAT_REHYDRATE_CATEGORIES.has(cat));
    const needsFonts = effectiveCategories ? effectiveCategories.has('fonts') : isUserFontsLoaded();

    if (needsSettings && typeof scriptModule.getSettings === 'function') {
        try {
            await scriptModule.getSettings();
        } catch (error) {
            console.error('[sync] failed to rehydrate settings after sync write', error);
        }
    }

    if (needsWorlds && typeof scriptModule.syncAfterBatchLorebooksMutated === 'function') {
        try {
            await scriptModule.syncAfterBatchLorebooksMutated();
        } catch (error) {
            console.error('[sync] failed to rehydrate worldbooks after sync write', error);
        }
    }

    if (needsCharacters && typeof scriptModule.getCharacters === 'function') {
        try {
            await scriptModule.getCharacters();
        } catch (error) {
            console.error('[sync] failed to rehydrate characters after sync write', error);
        }
    }

    if (needsGroups && typeof getGroups === 'function') {
        try {
            await getGroups();
        } catch (error) {
            console.error('[sync] failed to rehydrate groups after sync write', error);
        }
    }

    if (needsChats) {
        const hasActiveChat = Boolean(selected_group) || scriptModule.this_chid !== undefined;
        if (hasActiveChat && typeof scriptModule.reloadCurrentChat === 'function') {
            try {
                await scriptModule.reloadCurrentChat();
            } catch (error) {
                console.error('[sync] failed to reload current chat after sync write', error);
            }
        }
    }

    if (needsFonts) {
        try {
            await refreshUserFonts();
        } catch (error) {
            console.error('[sync] failed to refresh custom fonts after sync write', error);
        }
    }
}

function enqueueDeferredSyncRehydration(effectiveCategories) {
    if (!effectiveCategories) {
        pendingDeferredRehydrateAll = true;
    } else if (!pendingDeferredRehydrateAll) {
        for (const cat of effectiveCategories) {
            pendingDeferredRehydrateCategories.add(cat);
        }
    }
    if (unsubscribeDeferredGenerationSettle) {
        return;
    }
    unsubscribeDeferredGenerationSettle = onGenerationRuntimeSettled(() => {
        if (isSyncRehydrateBlockedByGeneration()) {
            return;
        }
        const runAll = pendingDeferredRehydrateAll;
        const queued = runAll ? null : new Set(pendingDeferredRehydrateCategories);
        clearDeferredRehydrateState();
        if (!runAll && (!queued || queued.size === 0)) {
            return;
        }
        void runSyncDomainRehydration(queued);
    });
}

function invalidatePresetCategoryResourceReads(apiIds) {
    if (!apiIds || apiIds.size === 0) {
        return;
    }
    invalidateResourceReadsWhere((url) => {
        if (!url.startsWith('/api/presets/')) {
            return false;
        }
        const queryIndex = url.indexOf('?');
        if (queryIndex === -1) {
            return false;
        }
        const query = new URLSearchParams(url.slice(queryIndex + 1));
        const rawApiId = String(query.get('apiId') || '').trim();
        const normalized = rawApiId === 'koboldhorde' ? 'kobold' : rawApiId;
        return apiIds.has(normalized);
    });
}

function invalidateResourceReadsForSyncCategories(effectiveCategories) {
    if (!effectiveCategories) {
        invalidateResourceReadsByPrefix('/api/');
        invalidateAllCharacterResources();
        return;
    }

    if ([...effectiveCategories].some((cat) => CHARACTER_RESOURCE_INVALIDATION_CATEGORIES.has(cat))) {
        invalidateAllCharacterResources();
    }
    if (effectiveCategories.has('worlds')) {
        invalidateResourceReadsByPrefix('/api/worldinfo/');
    }

    const presetApiIds = new Set();
    for (const cat of effectiveCategories) {
        const apiId = PRESET_CATEGORY_API_IDS[cat];
        if (apiId) {
            presetApiIds.add(apiId);
        }
    }
    if (presetApiIds.size > 0) {
        invalidatePresetCategoryResourceReads(presetApiIds);
    }

    if (effectiveCategories.has('themes')) {
        invalidateThemeResourceReads();
    }
    if (effectiveCategories.has('fonts')) {
        invalidateResourceReadsByPrefix('/api/fonts/');
    }
    if (effectiveCategories.has('quickreplies')) {
        invalidateResourceReadsByPrefix('/api/quick-replies');
    }
    if (effectiveCategories.has('settings')) {
        invalidateResourceReadsByPrefix('/api/settings/');
    }
    if (effectiveCategories.has('movingUI')) {
        invalidateResourceReadsByPrefix('/api/moving-ui');
    }
    if (effectiveCategories.has('global-states')) {
        invalidateResourceReadsByPrefix('/api/state/');
    }
    if (effectiveCategories.has('groups') || effectiveCategories.has('chats')) {
        invalidateResourceReadsByPrefix('/api/groups/');
    }
    if (effectiveCategories.has('chats')) {
        invalidateResourceReadsByPrefix('/api/chats/');
    }
    if (effectiveCategories.has('skills') || effectiveCategories.has('extensions')) {
        invalidateResourceReadsByPrefix('/api/skills/');
    }
    if ([...effectiveCategories].some((cat) => CATALOG_INVALIDATION_CATEGORIES.has(cat))) {
        invalidateResourceReadsByPrefix('/api/resources/catalog');
    }
}

/**
 * Invalidates frontend ETag resource reads immediately after a sync operation
 * writes to the local workspace, then safely rehydrates affected settings,
 * character catalog, and current chat state when no generation is in flight so
 * stale client snapshots cannot overwrite freshly synced files.
 *
 * @param {{ categories?: string[] | null, paths?: string[] | null }} [options]
 * @returns {Promise<void>}
 */
export async function invalidateAndRehydrateAfterSyncWrite({ categories = null, paths = null } = {}) {
    const effectiveCategories = resolveEffectiveRehydrateCategories({ categories, paths });
    invalidateResourceReadsForSyncCategories(effectiveCategories);
    const needsChats = !effectiveCategories || [...effectiveCategories].some(cat => CHAT_REHYDRATE_CATEGORIES.has(cat));
    if (needsChats) {
        invalidateFloorStateCache(null);
        if (typeof scriptModule.invalidateChatStateCache === 'function') {
            try {
                await scriptModule.invalidateChatStateCache();
            } catch (error) {
                console.error('[sync] failed to invalidate chat state cache after sync write', error);
            }
        }
    }
    const needsPresetState = !effectiveCategories || [...effectiveCategories].some(cat => PRESET_STATE_REHYDRATE_CATEGORIES.has(cat));
    if (needsPresetState && typeof scriptModule.invalidatePresetStateCache === 'function') {
        try {
            await scriptModule.invalidatePresetStateCache();
        } catch (error) {
            console.error('[sync] failed to invalidate preset state cache after sync write', error);
        }
    }

    if (isSyncRehydrateBlockedByGeneration()) {
        enqueueDeferredSyncRehydration(effectiveCategories);
        return;
    }

    let mergedCategories = effectiveCategories;
    if (pendingDeferredRehydrateAll || pendingDeferredRehydrateCategories.size > 0) {
        if (!mergedCategories || pendingDeferredRehydrateAll) {
            mergedCategories = null;
        } else {
            mergedCategories = new Set([...pendingDeferredRehydrateCategories, ...mergedCategories]);
        }
        clearDeferredRehydrateState();
    }

    await runSyncDomainRehydration(mergedCategories);
}

const ENDPOINTS = {
    status: '/api/sync/v1/status',
    blob: (backendId, oid) => `/api/sync/v1/blob/${encodeURIComponent(backendId)}/${encodeURIComponent(oid)}`,
    resolve: '/api/sync/v1/conflicts/resolve',
    dismiss: '/api/sync/v1/notices/dismiss',
};

// The status call is local; the interval only bounds how fast the window
// opens for conflicts found by a background sync.
const STATUS_POLL_MS = 30_000;
const ACTIVE_STATUS_POLL_MS = 5000;
// A network switch rejects the request in flight; retry once after a pause
// so the read survives the switch instead of reporting a lost connection.
const STATUS_RETRY_DELAY_MS = 1000;
// Last authoritative answer to "does this account have sync backends", kept
// across loads so a failed read can stay quiet for an account without sync.
const CONFIGURED_STORAGE_KEY = 'syncConfigured';
let pollTimer = null;
let activityRunning = false;
let syncConfigured = globalThis.localStorage?.getItem(CONFIGURED_STORAGE_KEY) === 'true';

const TEXT_EXTENSIONS = ['.json', '.jsonl', '.txt', '.md', '.yaml', '.yml', '.css', '.js'];
const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];

const shownKeys = new Set();
let statusReadFailed = false;
let checks = 0;
let statusVersion = 0;
/** @type {number | null} */
let lastSeenLiveReconcileSeq = null;

/**
 * Advances the local live-reconcile watermark when this tab has already
 * handled cache invalidation and rehydration for an explicit sync write.
 *
 * @param {number | null | undefined} seq
 */
export function acknowledgeLiveReconcileSeq(seq) {
    if (typeof seq !== 'number' || !Number.isFinite(seq) || seq < 0) return;
    if (lastSeenLiveReconcileSeq === null || seq > lastSeenLiveReconcileSeq) {
        lastSeenLiveReconcileSeq = seq;
    }
}

/** Resets the local live-reconcile baseline and clears deferred rehydration state on account reset or logout. */
export function resetLiveReconcileSeqTracking() {
    lastSeenLiveReconcileSeq = null;
    clearDeferredRehydrateState();
}

async function reconcileLiveSeqFromStatus(status) {
    const seq = status?.liveReconcileSeq;
    if (typeof seq !== 'number' || !Number.isFinite(seq) || seq < 0) return;
    if (lastSeenLiveReconcileSeq === null) {
        lastSeenLiveReconcileSeq = seq;
        return;
    }
    if (seq < lastSeenLiveReconcileSeq) {
        lastSeenLiveReconcileSeq = seq;
        return;
    }
    if (seq === lastSeenLiveReconcileSeq) return;

    const delta = seq - lastSeenLiveReconcileSeq;
    lastSeenLiveReconcileSeq = seq;
    const reported = Array.isArray(status.lastReconcileCategories)
        ? status.lastReconcileCategories.filter(cat => typeof cat === 'string' && cat.length > 0)
        : [];
    const categories = (delta > 1 || reported.length === 0 || reported.includes('all'))
        ? null
        : reported;
    await invalidateAndRehydrateAfterSyncWrite({ categories });
}

/** Key of a pending conflict; a conflict recorded again gets a new key. */
export const conflictKey = entry => `c:${entry.path}:${entry.createdAt}`;
/** Key of a pending notice. */
export const noticeKey = notice => `n:${notice.path}`;

function pendingKeys(status) {
    return [
        ...status.conflicts.map(conflictKey),
        ...status.notices.map(noticeKey),
        ...Object.entries(status.backends ?? {}).flatMap(([id, b]) => (b.lastSync?.stalled ?? []).map(p => `s:${id}:${p}`)),
    ];
}

/**
 * Blobs and object URLs of one popup, by backend and oid, so cards that
 * show the same version share one download.
 */
export function createPreviewCache() {
    const blobs = new Map();
    const urls = new Map();
    let revoked = false;
    return {
        blob(backendId, oid) {
            const key = `${backendId}:${oid}`;
            if (!blobs.has(key)) {
                blobs.set(key, fetch(ENDPOINTS.blob(backendId, oid), { headers: scriptModule.getRequestHeaders() }).then(response => {
                    if (!response.ok) throw new Error(`HTTP ${response.status}`);
                    return response.blob();
                }).catch(error => {
                    blobs.delete(key);
                    throw error;
                }));
            }
            return blobs.get(key);
        },
        async url(backendId, oid) {
            const key = `${backendId}:${oid}`;
            const blob = await this.blob(backendId, oid);
            // A download that finishes after the popup closed gets no URL, which nothing would revoke.
            if (revoked) return null;
            if (!urls.has(key)) urls.set(key, URL.createObjectURL(blob));
            return urls.get(key);
        },
        revoke() {
            revoked = true;
            for (const url of urls.values()) URL.revokeObjectURL(url);
        },
    };
}

/**
 * Load one version of a conflicting file for preview. Text and image files
 * are told apart by the extension of the path.
 *
 * @param {ReturnType<typeof createPreviewCache>} previews
 * @param {{ backendId: string, oid: string | null, path: string }} version
 * @returns {Promise<{ kind: 'deleted' } | { kind: 'text', text: string } | { kind: 'image', url: string } | { kind: 'binary', bytes: number } | null>}
 * Null when the cache was revoked before an image finished downloading.
 */
export async function loadSyncPreview(previews, { backendId, oid, path }) {
    if (oid === null) return { kind: 'deleted' };
    const blob = await previews.blob(backendId, oid);
    const lower = path.toLowerCase();
    if (TEXT_EXTENSIONS.some(ext => lower.endsWith(ext))) return { kind: 'text', text: await blob.text() };
    if (IMAGE_EXTENSIONS.some(ext => lower.endsWith(ext))) {
        const url = await previews.url(backendId, oid);
        return url === null ? null : { kind: 'image', url };
    }
    return { kind: 'binary', bytes: blob.size };
}

/** Mark a conflict row another device resolved and disable its choices. */

export function reportingBackends(entry) {
    return [...new Set([...(entry?.backends ?? []), ...Object.keys(entry?.recordVersions ?? {}), entry?.backendId].filter(Boolean))];
}

/** True when a backend that reports the entry has pending records that could not be read. */
export function recordUnknown(entry, status) {
    return !status || reportingBackends(entry).some(id => status.errors?.[id] || status.backends?.[id]?.pendingError);
}

async function findCharacterIndex(avatar) {
    const index = scriptModule.characters.findIndex(c => c.avatar === avatar);
    if (index >= 0) return index;
    // A character a sync brought in is not in the list loaded at page start.
    await scriptModule.getCharacters();
    return scriptModule.characters.findIndex(c => c.avatar === avatar);
}

/**
 * Open the chat a notice points at.
 *
 * @param {object} notice Pending notice of the status
 * @returns {Promise<boolean>} True when opened, false when cancelled
 * @throws {Error & { code: string }} With a user-facing message when the chat or its group could not be found or opened
 */
export async function openSyncNoticeTarget(notice) {
    const { target } = notice;
    const restored = notice.kind === 'restored';
    const failure = (message, code) => Object.assign(new Error(message), { code });
    const missing = () => failure(restored ? t`The chat could not be found.` : t`The branch chat could not be found.`, 'CHAT_MISSING');
    if (target.kind === 'group') {
        if (target.groupId === null) throw failure(restored ? t`The group of this chat could not be found.` : t`The group of this branch chat could not be found.`, 'GROUP_MISSING');
        // The group list loaded at page start does not hold chats a sync added.
        await getGroups();
        const group = groups.find(g => g.id === target.groupId);
        if (!group || !group.chats.includes(target.name)) throw missing();
        let guardPromise = null;
        try {
            guardPromise = scriptModule.confirmChatSwitchGuard();
            if (!await guardPromise) {
                return false;
            }
            // `openGroupChat` switches chats within the selected group only.
            if (selected_group !== target.groupId && !await openGroupById(target.groupId, { skipSwitchGuard: true })) {
                throw failure(t`The group of this chat could not be opened.`, 'GROUP_OPEN_FAILED');
            }
            return await openGroupChat(target.groupId, target.name, { skipSwitchGuard: true });
        } finally {
            guardPromise?.releaseBumpedEpoch?.();
        }
    }
    const index = await findCharacterIndex(target.avatar);
    if (index < 0) throw missing();
    let guardPromise = null;
    try {
        guardPromise = scriptModule.confirmChatSwitchGuard();
        if (!await guardPromise) {
            return false;
        }
        if (!await scriptModule.selectCharacterById(index, { skipSwitchGuard: true })) {
            return false;
        }
        return await scriptModule.openCharacterChat(target.name, { skipSwitchGuard: true });
    } finally {
        guardPromise?.releaseBumpedEpoch?.();
    }
}

/** @returns {Promise<boolean>} true when the chat was opened */

/**
 * Dismiss a notice, then read the status again to learn whether it is gone.
 * Status reads that started before are discarded.
 *
 * @param {object} notice Pending notice of the status
 * @returns {Promise<{ removed: boolean }>} `removed` is false when another backend still reports the notice
 * @throws {Error & { code?: string }} `NOTICE_UNKNOWN` when the records of a reporting backend could not be read
 */
export async function dismissSyncNotice(notice) {
    statusVersion += 1;
    try {
        const response = await fetch(ENDPOINTS.dismiss, {
            method: 'POST',
            headers: { ...scriptModule.getRequestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ paths: [notice.path] }),
        });
        const body = await response.json();
        if (!response.ok) throw Object.assign(new Error(body.error || `HTTP ${response.status}`), { code: body.code });
        const result = body.results?.find(result => result.path === notice.path);
        const latest = await readStatus();
        const failed = code => Object.assign(new Error(t`Some notices could not be dismissed. Recover the affected backends and retry.`), { code });
        if (!latest || recordUnknown(notice, latest)) throw failed('NOTICE_UNKNOWN');
        if (latest.notices.some(entry => entry.path === notice.path)) {
            if (body.ok === false || !result?.applied) throw failed('NOTICE_NOT_DISMISSED');
            return { removed: false };
        }
        return { removed: true };
    } finally {
        statusVersion += 1;
    }
}

/**
 * Send conflict choices to the server.
 *
 * @param {{ path: string, choice: string, review: object }[]} choices
 * @returns {Promise<{ results: any[], partialFailure: boolean, unapplied: string[] }>} `unapplied` lists the paths whose choice was not applied
 */
export async function submitConflictChoices(choices) {
    const response = await fetch(ENDPOINTS.resolve, {
        method: 'POST',
        headers: { ...scriptModule.getRequestHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(choices),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(body.error || `HTTP ${response.status}`), { code: body.code });
    const results = Array.isArray(body.results) ? body.results : [];
    const appliedPaths = results.filter(result => result.applied).map(result => result.path);
    if (appliedPaths.length > 0) {
        acknowledgeLiveReconcileSeq(body.liveReconcileSeq);
        await invalidateAndRehydrateAfterSyncWrite({ paths: appliedPaths });
    }
    const resultErrors = Object.assign({}, body.errors, ...results.map(result => result.errors));
    return {
        results,
        partialFailure: body.ok === false || Object.keys(resultErrors).length > 0,
        unapplied: results.filter(result => !result.applied).map(result => result.path),
    };
}

/** Discard status reads in flight, such as before and after a choice changes the pending records. */
export function invalidateSyncStatusReads() {
    statusVersion += 1;
}

function statusFailure() {
    console.error('[sync] status read failed');
    // Without backends there is no sync state to be uncertain about.
    if (!syncConfigured) return;
    document.dispatchEvent(new CustomEvent('sync-status-read-failed'));
    if (!statusReadFailed) toastr.error(t`Could not read sync status. Check the connection and retry.`, t`Sync`);
    statusReadFailed = true;
}

async function fetchStatus() {
    const response = await fetch(ENDPOINTS.status, { headers: scriptModule.getRequestHeaders() });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const status = await response.json();
    if (!Array.isArray(status?.conflicts) || !Array.isArray(status?.notices) || ![status.backends, status.errors].every(value => value !== null && typeof value === 'object' && !Array.isArray(value))) throw new Error('Invalid sync status response');
    return status;
}

async function requestStatus(version) {
    let status;
    try {
        status = await fetchStatus();
    } catch (error) {
        // `fetch` rejects with a TypeError when the request never reached the
        // server. An answer with an error status or an invalid body is final.
        if (!(error instanceof TypeError) || version !== statusVersion) throw error;
        await new Promise(resolve => setTimeout(resolve, STATUS_RETRY_DELAY_MS));
        if (version !== statusVersion) return null;
        status = await fetchStatus();
    }
    const configured = Object.keys(status.backends).length > 0;
    if (configured !== syncConfigured) {
        syncConfigured = configured;
        globalThis.localStorage?.setItem(CONFIGURED_STORAGE_KEY, String(configured));
    }
    return status;
}

/**
 * Read the status and announce it with `sync-status-updated`.
 * Null denotes an invalidated response, never a failed read.
 * @returns {Promise<object | null>}
 */
export async function readStatus() {
    const version = ++statusVersion;
    try {
        const status = await requestStatus(version);
        if (!status || version !== statusVersion) return null;
        statusReadFailed = false;
        await reconcileLiveSeqFromStatus(status);
        document.dispatchEvent(new CustomEvent('sync-status-updated', { detail: status }));
        return status;
    } catch (error) {
        if (version === statusVersion) statusFailure();
        throw error;
    }
}

/**
 * Read the pending sync state and open the Data window when it holds something
 * not shown yet, or anything at all with `showSeen`. A check finishes once
 * the window is on screen, without waiting for the user to close it.
 */
async function check({ showSeen = false } = {}) {
    const version = ++statusVersion;
    try {
        const status = await requestStatus(version);
        if (!status || version !== statusVersion) return;
        statusReadFailed = false;
        await reconcileLiveSeqFromStatus(status);
        document.dispatchEvent(new CustomEvent('sync-status-updated', { detail: status }));
        for (const backendId of Object.keys(status.errors ?? {})) {
            toastr.error(t`Could not read pending sync records for ${backendId}.`, t`Sync`);
        }
        const keys = pendingKeys(status);
        const unseen = keys.some(key => !shownKeys.has(key));
        // An open Data window lists new items live, so they count as shown
        // without moving the user away from the page they are on.
        const windowOpen = isDataWindowOpen();
        if (keys.length > 0 && (showSeen || (unseen && !windowOpen))) {
            await showSyncIssues();
            for (const key of keys) shownKeys.add(key);
        } else if (windowOpen) {
            for (const key of keys) shownKeys.add(key);
        }
    } catch (error) {
        if (version === statusVersion) statusFailure();
    } finally {
        checks += 1;
        document.body.dataset.syncStatusChecks = String(checks);
    }
}

/** True while the Data window is on screen. */
function isDataWindowOpen() {
    return document.querySelector('dialog.dw-layer[open]') !== null;
}

/** Open the Data window on the page listing what sync left to decide. */
async function showSyncIssues() {
    try {
        const { openDataWindow } = await import('./data-window.js');
        openDataWindow({ tab: 'sync', view: 'conflicts' });
    } catch (error) {
        console.error('[sync] could not open the Data window', error);
    }
}

function schedulePoll() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
        pollTimer = null;
        if (document.visibilityState === 'visible') await check();
        schedulePoll();
    }, activityRunning ? ACTIVE_STATUS_POLL_MS : STATUS_POLL_MS);
}

document.addEventListener('sync-activity-updated', event => {
    if (activityRunning === event.detail.running) return;
    activityRunning = event.detail.running;
    if (pollTimer !== null) schedulePoll();
});

/**
 * @param {{ showSeen?: boolean }} [options] `showSeen` opens the window for
 * pending items the user already saw and closed.
 */
export function checkSyncStatusNow({ showSeen = false } = {}) {
    return check({ showSeen });
}

eventSource.on(event_types.APP_READY, async () => {
    initializeSyncActivity();
    await check({ showSeen: true });
    schedulePoll();
});
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') check();
});
