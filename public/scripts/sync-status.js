/**
 * Browser host binding for `sync/status-controller.js`.
 */
import * as scriptModule from '../script.js';
import { eventSource, event_types } from './events.js';
import { getGroups, groups, openGroupById, openGroupChat, selected_group } from './group-chats.js';
import { initializeSyncActivity } from './sync-activity.js';
import {
    LIVE_APPLY_MERGE_CASES,
    categoryOfPath,
    conflictKey,
    createSyncStatusController,
    loadSyncPreview,
    noticeKey,
    recordUnknown,
    reportingBackends,
    syncResponseAppliedLocalChanges,
} from './sync/status-controller.js';

export {
    LIVE_APPLY_MERGE_CASES,
    categoryOfPath,
    conflictKey,
    createSyncStatusController,
    loadSyncPreview,
    noticeKey,
    recordUnknown,
    reportingBackends,
    syncResponseAppliedLocalChanges,
};

const CONFIGURED_STORAGE_KEY = 'syncConfigured';

export const defaultSyncStatusController = createSyncStatusController({
    getRequestHeaders: (...args) => scriptModule.getRequestHeaders(...args),
    getSettings: () => (typeof scriptModule.getSettings === 'function' ? scriptModule.getSettings() : undefined),
    syncAfterBatchLorebooksMutated: () => (
        typeof scriptModule.syncAfterBatchLorebooksMutated === 'function'
            ? scriptModule.syncAfterBatchLorebooksMutated()
            : undefined
    ),
    getCharacters: () => (typeof scriptModule.getCharacters === 'function' ? scriptModule.getCharacters() : undefined),
    getCharactersList: () => scriptModule.characters,
    confirmChatSwitchGuard: (...args) => scriptModule.confirmChatSwitchGuard(...args),
    selectCharacterById: (...args) => scriptModule.selectCharacterById(...args),
    openCharacterChat: (...args) => scriptModule.openCharacterChat(...args),
    getThisChid: () => scriptModule.this_chid,
    reloadCurrentChat: () => (typeof scriptModule.reloadCurrentChat === 'function' ? scriptModule.reloadCurrentChat() : undefined),
    invalidateChatStateCache: () => (
        typeof scriptModule.invalidateChatStateCache === 'function'
            ? scriptModule.invalidateChatStateCache()
            : undefined
    ),
    invalidatePresetStateCache: () => (
        typeof scriptModule.invalidatePresetStateCache === 'function'
            ? scriptModule.invalidatePresetStateCache()
            : undefined
    ),
    getGroups: () => (typeof getGroups === 'function' ? getGroups() : undefined),
    getGroupsList: () => groups,
    getSelectedGroup: () => selected_group,
    openGroupById: (...args) => openGroupById(...args),
    openGroupChat: (...args) => openGroupChat(...args),
    initialConfigured: globalThis.localStorage?.getItem(CONFIGURED_STORAGE_KEY) === 'true',
    persistConfigured: (configured) => {
        globalThis.localStorage?.setItem(CONFIGURED_STORAGE_KEY, String(configured));
    },
    onStatusUpdated: (status) => {
        globalThis.document?.dispatchEvent?.(new CustomEvent('sync-status-updated', { detail: status }));
    },
    onStatusReadFailed: () => {
        globalThis.document?.dispatchEvent?.(new CustomEvent('sync-status-read-failed'));
    },
    notifyError: (message, title) => {
        globalThis.toastr?.error?.(message, title);
    },
    isDataWindowOpen: () => globalThis.document?.querySelector?.('dialog.dw-layer[open]') !== null,
    openSyncIssues: async () => {
        try {
            const { openDataWindow } = await import('./data-window.js');
            openDataWindow({ tab: 'sync', view: 'conflicts' });
        } catch (error) {
            console.error('[sync] could not open the Data window', error);
        }
    },
    onCheckCompleted: (checks) => {
        if (globalThis.document?.body?.dataset) {
            globalThis.document.body.dataset.syncStatusChecks = String(checks);
        }
    },
    isPageVisible: () => globalThis.document?.visibilityState === 'visible',
});

export const {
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
} = defaultSyncStatusController;

globalThis.document?.addEventListener?.('sync-activity-updated', (event) => {
    defaultSyncStatusController.setActivityRunning(event?.detail?.running);
});

eventSource.on(event_types.APP_READY, async () => {
    initializeSyncActivity();
    await defaultSyncStatusController.checkSyncStatusNow({ showSeen: true });
    defaultSyncStatusController.schedulePoll();
});

globalThis.document?.addEventListener?.('visibilitychange', () => {
    if (globalThis.document?.visibilityState === 'visible') {
        void defaultSyncStatusController.checkSyncStatusNow();
    }
});
