/**
 * Browser host binding for `sync/source-controller.js`.
 */
import { getRequestHeaders } from '../script.js';
import { beginSyncActivity } from './sync-activity.js';
import { defaultSyncStatusController } from './sync-status.js';
import { createSyncSourceWithDeps } from './sync/source-controller.js';

export { createSyncSourceWithDeps };

/**
 * Create the sync source of the Data window.
 *
 * @param {object} state Shared snapshot, whose sync fields are updated in place
 * @param {() => void} emit Called after every change of the snapshot
 */
export function createSyncSource(state, emit) {
    return createSyncSourceWithDeps(state, emit, {
        getRequestHeaders,
        beginSyncActivity,
        onBackendActionsUpdated: () => {
            globalThis.document?.dispatchEvent?.(new CustomEvent('sync-backend-actions-updated'));
        },
        subscribeSyncEvents: ({ onStatus, onStatusFailure, onActions }) => {
            const doc = globalThis.document;
            if (!doc) return () => {};
            const handleStatus = (event) => onStatus(event.detail);
            doc.addEventListener('sync-status-updated', handleStatus);
            doc.addEventListener('sync-status-read-failed', onStatusFailure);
            doc.addEventListener('sync-backend-actions-updated', onActions);
            return () => {
                doc.removeEventListener('sync-status-updated', handleStatus);
                doc.removeEventListener('sync-status-read-failed', onStatusFailure);
                doc.removeEventListener('sync-backend-actions-updated', onActions);
            };
        },
        statusController: defaultSyncStatusController,
    });
}
