// SPDX-License-Identifier: AGPL-3.0-or-later

import { invalidateAllCharacterResources } from '../character/resource-read.js';
import { invalidateFloorStateCache } from '../floor-state.js';
import { t } from '../i18n.js';
import { invalidateThemeResourceReads } from '../lib/preset-resource-invalidation.js';
import { isUserFontsLoaded, refreshUserFonts } from '../font-library.js';
import { invalidateResourceReadsByPrefix, invalidateResourceReadsWhere } from '../resource-read.js';
import {
    isGenerationInFlight,
    isGenerationRuntimeSettled,
    onGenerationRuntimeSettled,
} from '../state/generation-runtime-store.js';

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

export const LIVE_APPLY_MERGE_CASES = new Set([
    'pairing-pull',
    'fast-forward',
    'merged',
    'merged-unrelated',
]);

const ENDPOINTS = {
    status: '/api/sync/v1/status',
    blob: (backendId, oid) => `/api/sync/v1/blob/${encodeURIComponent(backendId)}/${encodeURIComponent(oid)}`,
    resolve: '/api/sync/v1/conflicts/resolve',
    dismiss: '/api/sync/v1/notices/dismiss',
};

const STATUS_POLL_MS = 30_000;
const ACTIVE_STATUS_POLL_MS = 5000;
const STATUS_RETRY_DELAY_MS = 1000;

const TEXT_EXTENSIONS = ['.json', '.jsonl', '.txt', '.md', '.yaml', '.yml', '.css', '.js'];
const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];

export function categoryOfPath(path) {
    const normalized = String(path || '');
    return PATH_CATEGORIES.find(([prefix]) => (prefix.endsWith('/') ? normalized.startsWith(prefix) : normalized === prefix))?.[1] ?? null;
}

export function syncResponseAppliedLocalChanges(body) {
    if (!body || body.ok !== true) return false;
    if (LIVE_APPLY_MERGE_CASES.has(body.lastSync?.mergeCase)) return true;
    if (Number(body.conflicts) > 0) return true;
    return false;
}

export const conflictKey = entry => `c:${entry.path}:${entry.createdAt}`;
export const noticeKey = notice => `n:${notice.path}`;

export function reportingBackends(entry) {
    return [...new Set([...(entry?.backends ?? []), ...Object.keys(entry?.recordVersions ?? {}), entry?.backendId].filter(Boolean))];
}

export function recordUnknown(entry, status) {
    return !status || reportingBackends(entry).some(id => status.errors?.[id] || status.backends?.[id]?.pendingError);
}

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

function pendingKeys(status) {
    return [
        ...status.conflicts.map(conflictKey),
        ...status.notices.map(noticeKey),
        ...Object.entries(status.backends ?? {}).flatMap(([id, b]) => (b.lastSync?.stalled ?? []).map(p => `s:${id}:${p}`)),
    ];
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

export function createSyncStatusController({
    getRequestHeaders = () => ({ 'Content-Type': 'application/json' }),
    getSettings = null,
    syncAfterBatchLorebooksMutated = null,
    getCharacters = null,
    getCharactersList = () => [],
    confirmChatSwitchGuard = async () => true,
    selectCharacterById = async () => false,
    openCharacterChat = async () => false,
    getThisChid = () => undefined,
    reloadCurrentChat = null,
    invalidateChatStateCache = null,
    invalidatePresetStateCache = null,
    getGroups = null,
    getGroupsList = () => [],
    getSelectedGroup = () => null,
    openGroupById = async () => false,
    openGroupChat = async () => false,
    initialConfigured = false,
    persistConfigured = null,
    onStatusUpdated = null,
    onStatusReadFailed = null,
    notifyError = null,
    isDataWindowOpen = () => false,
    openSyncIssues = async () => {},
    onCheckCompleted = null,
    isPageVisible = () => true,
} = {}) {
    let pendingDeferredRehydrateAll = false;
    const pendingDeferredRehydrateCategories = new Set();
    let unsubscribeDeferredGenerationSettle = null;

    let pollTimer = null;
    let activityRunning = false;
    let syncConfigured = Boolean(initialConfigured);
    const shownKeys = new Set();
    let statusReadFailed = false;
    let checks = 0;
    let statusVersion = 0;
    /** @type {number | null} */
    let lastSeenLiveReconcileSeq = null;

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

    async function runSyncDomainRehydration(effectiveCategories) {
        const needsSettings = !effectiveCategories || [...effectiveCategories].some(cat => SETTINGS_REHYDRATE_CATEGORIES.has(cat));
        const needsWorlds = !effectiveCategories || [...effectiveCategories].some(cat => WORLDS_REHYDRATE_CATEGORIES.has(cat));
        const needsCharacters = !effectiveCategories || [...effectiveCategories].some(cat => CHARACTER_REHYDRATE_CATEGORIES.has(cat));
        const needsGroups = !effectiveCategories || [...effectiveCategories].some(cat => GROUPS_REHYDRATE_CATEGORIES.has(cat));
        const needsChats = !effectiveCategories || [...effectiveCategories].some(cat => CHAT_REHYDRATE_CATEGORIES.has(cat));
        const needsFonts = effectiveCategories ? effectiveCategories.has('fonts') : isUserFontsLoaded();

        if (needsSettings && typeof getSettings === 'function') {
            try {
                await getSettings();
            } catch (error) {
                console.error('[sync] failed to rehydrate settings after sync write', error);
            }
        }

        if (needsWorlds && typeof syncAfterBatchLorebooksMutated === 'function') {
            try {
                await syncAfterBatchLorebooksMutated();
            } catch (error) {
                console.error('[sync] failed to rehydrate worldbooks after sync write', error);
            }
        }

        if (needsCharacters && typeof getCharacters === 'function') {
            try {
                await getCharacters();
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
            const hasActiveChat = Boolean(getSelectedGroup?.()) || getThisChid?.() !== undefined;
            if (hasActiveChat && typeof reloadCurrentChat === 'function') {
                try {
                    await reloadCurrentChat();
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

    async function invalidateAndRehydrateAfterSyncWrite({ categories = null, paths = null } = {}) {
        const effectiveCategories = resolveEffectiveRehydrateCategories({ categories, paths });
        invalidateResourceReadsForSyncCategories(effectiveCategories);
        const needsChats = !effectiveCategories || [...effectiveCategories].some(cat => CHAT_REHYDRATE_CATEGORIES.has(cat));
        if (needsChats) {
            invalidateFloorStateCache(null);
            if (typeof invalidateChatStateCache === 'function') {
                try {
                    await invalidateChatStateCache();
                } catch (error) {
                    console.error('[sync] failed to invalidate chat state cache after sync write', error);
                }
            }
        }
        const needsPresetState = !effectiveCategories || [...effectiveCategories].some(cat => PRESET_STATE_REHYDRATE_CATEGORIES.has(cat));
        if (needsPresetState && typeof invalidatePresetStateCache === 'function') {
            try {
                await invalidatePresetStateCache();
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

    function acknowledgeLiveReconcileSeq(seq) {
        if (typeof seq !== 'number' || !Number.isFinite(seq) || seq < 0) return;
        if (lastSeenLiveReconcileSeq === null || seq > lastSeenLiveReconcileSeq) {
            lastSeenLiveReconcileSeq = seq;
        }
    }

    function resetLiveReconcileSeqTracking() {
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

    function createPreviewCache() {
        const blobs = new Map();
        const urls = new Map();
        let revoked = false;
        return {
            blob(backendId, oid) {
                const key = `${backendId}:${oid}`;
                if (!blobs.has(key)) {
                    blobs.set(key, fetch(ENDPOINTS.blob(backendId, oid), { headers: getRequestHeaders() }).then(response => {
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

    async function findCharacterIndex(avatar) {
        const listBefore = getCharactersList?.() || [];
        const index = listBefore.findIndex(c => c.avatar === avatar);
        if (index >= 0) return index;
        if (typeof getCharacters === 'function') {
            await getCharacters();
        }
        const listAfter = getCharactersList?.() || [];
        return listAfter.findIndex(c => c.avatar === avatar);
    }

    async function openSyncNoticeTarget(notice) {
        const { target } = notice;
        const restored = notice.kind === 'restored';
        const failure = (message, code) => Object.assign(new Error(message), { code });
        const missing = () => failure(restored ? t`The chat could not be found.` : t`The branch chat could not be found.`, 'CHAT_MISSING');
        if (target.kind === 'group') {
            if (target.groupId === null) {
                throw failure(restored ? t`The group of this chat could not be found.` : t`The group of this branch chat could not be found.`, 'GROUP_MISSING');
            }
            if (typeof getGroups === 'function') {
                await getGroups();
            }
            const groupsList = getGroupsList?.() || [];
            const group = groupsList.find(g => g.id === target.groupId);
            if (!group || !group.chats.includes(target.name)) throw missing();
            let guardPromise = null;
            try {
                guardPromise = confirmChatSwitchGuard();
                if (!await guardPromise) {
                    return false;
                }
                if (getSelectedGroup?.() !== target.groupId && !await openGroupById(target.groupId, { skipSwitchGuard: true })) {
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
            guardPromise = confirmChatSwitchGuard();
            if (!await guardPromise) {
                return false;
            }
            if (!await selectCharacterById(index, { skipSwitchGuard: true })) {
                return false;
            }
            return await openCharacterChat(target.name, { skipSwitchGuard: true });
        } finally {
            guardPromise?.releaseBumpedEpoch?.();
        }
    }

    function invalidateSyncStatusReads() {
        statusVersion += 1;
    }

    function statusFailure() {
        console.error('[sync] status read failed');
        if (!syncConfigured) return;
        onStatusReadFailed?.();
        if (!statusReadFailed) {
            notifyError?.(t`Could not read sync status. Check the connection and retry.`, t`Sync`);
        }
        statusReadFailed = true;
    }

    async function fetchStatus() {
        const response = await fetch(ENDPOINTS.status, { headers: getRequestHeaders() });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const status = await response.json();
        if (
            !Array.isArray(status?.conflicts)
            || !Array.isArray(status?.notices)
            || ![status.backends, status.errors].every(value => value !== null && typeof value === 'object' && !Array.isArray(value))
        ) {
            throw new Error('Invalid sync status response');
        }
        return status;
    }

    async function requestStatus(version) {
        let status;
        try {
            status = await fetchStatus();
        } catch (error) {
            if (!(error instanceof TypeError) || version !== statusVersion) throw error;
            await new Promise(resolve => setTimeout(resolve, STATUS_RETRY_DELAY_MS));
            if (version !== statusVersion) return null;
            status = await fetchStatus();
        }
        const configured = Object.keys(status.backends).length > 0;
        if (configured !== syncConfigured) {
            syncConfigured = configured;
            persistConfigured?.(configured);
        }
        return status;
    }

    async function readStatus() {
        const version = ++statusVersion;
        try {
            const status = await requestStatus(version);
            if (!status || version !== statusVersion) return null;
            statusReadFailed = false;
            await reconcileLiveSeqFromStatus(status);
            onStatusUpdated?.(status);
            return status;
        } catch (error) {
            if (version === statusVersion) statusFailure();
            throw error;
        }
    }

    async function dismissSyncNotice(notice) {
        statusVersion += 1;
        try {
            const response = await fetch(ENDPOINTS.dismiss, {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ paths: [notice.path] }),
            });
            const body = await response.json();
            if (!response.ok) throw Object.assign(new Error(body.error || `HTTP ${response.status}`), { code: body.code });
            const result = body.results?.find(item => item.path === notice.path);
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

    async function submitConflictChoices(choices) {
        const response = await fetch(ENDPOINTS.resolve, {
            method: 'POST',
            headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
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

    async function check({ showSeen = false } = {}) {
        const version = ++statusVersion;
        try {
            const status = await requestStatus(version);
            if (!status || version !== statusVersion) return;
            statusReadFailed = false;
            await reconcileLiveSeqFromStatus(status);
            onStatusUpdated?.(status);
            for (const backendId of Object.keys(status.errors ?? {})) {
                notifyError?.(t`Could not read pending sync records for ${backendId}.`, t`Sync`);
            }
            const keys = pendingKeys(status);
            const unseen = keys.some(key => !shownKeys.has(key));
            const windowOpen = Boolean(isDataWindowOpen?.());
            if (keys.length > 0 && (showSeen || (unseen && !windowOpen))) {
                await openSyncIssues();
                for (const key of keys) shownKeys.add(key);
            } else if (windowOpen) {
                for (const key of keys) shownKeys.add(key);
            }
        } catch {
            if (version === statusVersion) statusFailure();
        } finally {
            checks += 1;
            onCheckCompleted?.(checks);
        }
    }

    function schedulePoll() {
        clearTimeout(pollTimer);
        pollTimer = setTimeout(async () => {
            pollTimer = null;
            if (isPageVisible()) await check();
            schedulePoll();
        }, activityRunning ? ACTIVE_STATUS_POLL_MS : STATUS_POLL_MS);
    }

    function setActivityRunning(running) {
        const next = Boolean(running);
        if (activityRunning === next) return;
        activityRunning = next;
        if (pollTimer !== null) schedulePoll();
    }

    function checkSyncStatusNow({ showSeen = false } = {}) {
        return check({ showSeen });
    }

    return Object.freeze({
        acknowledgeLiveReconcileSeq,
        resetLiveReconcileSeqTracking,
        invalidateAndRehydrateAfterSyncWrite,
        createPreviewCache,
        openSyncNoticeTarget,
        dismissSyncNotice,
        submitConflictChoices,
        invalidateSyncStatusReads,
        readStatus,
        checkSyncStatusNow,
        schedulePoll,
        setActivityRunning,
    });
}
