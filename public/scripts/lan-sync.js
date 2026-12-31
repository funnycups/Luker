import { getRequestHeaders } from '../script.js';
import {
    SYNC_ENDPOINTS,
    buildPairLink,
    createSyncHttpHelpers,
    describeSyncFailure,
    englishFallbackForCategory,
    pairFailureMessage,
    pairLinkBaseUrls,
    parsePairLink,
    pendingBackendActions,
    sanitizeHandleForPeerId,
    syncFailureReason,
} from './sync/client-helpers.js';

export {
    SYNC_ENDPOINTS,
    buildPairLink,
    describeSyncFailure,
    englishFallbackForCategory,
    pairFailureMessage,
    pairLinkBaseUrls,
    parsePairLink,
    pendingBackendActions,
    sanitizeHandleForPeerId,
    syncFailureReason,
};

const {
    claimBackendAction,
    getCurrentHandleForSync,
    loadAvailability,
    loadBackends,
    loadCategories,
    undoLastBackendSync,
} = createSyncHttpHelpers({
    getRequestHeaders: (...args) => getRequestHeaders(...args),
    onBackendActionsUpdated: () => {
        globalThis.document?.dispatchEvent?.(new CustomEvent('sync-backend-actions-updated'));
    },
});

export {
    claimBackendAction,
    getCurrentHandleForSync,
    loadAvailability,
    loadBackends,
    loadCategories,
    undoLastBackendSync,
};
