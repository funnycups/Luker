// public/scripts/extensions/connection-manager/request-timeout.js
//
// Standalone helper for reading a connection profile's request-timeout
// setting (seconds, 0 / absent = disabled). Lives in its own file so core
// LLM entry points can import it without a circular dependency on
// connection-manager/index.js. Profile resolution priority is shared with
// max-retries.js (exact name first, then the selected profile).

import { extension_settings } from '../../extensions.js';
import {
    clampRequestTimeout,
    createRequestTimeoutResolver,
    getProfileRequestTimeoutMs,
    getRequestTimeoutMsFromSettings,
} from './request-timeout-core.js';

export {
    clampRequestTimeout,
    createRequestTimeoutResolver,
    getProfileRequestTimeoutMs,
    getRequestTimeoutMsFromSettings,
};

export const getRequestTimeoutMs = createRequestTimeoutResolver(() => extension_settings?.connectionManager);
