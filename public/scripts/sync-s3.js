import { getRequestHeaders } from '../script.js';
import {
    backendSettingsUrl,
    createSyncHttpHelpers,
    s3SettingsPayload,
    syncSettingsError,
} from './sync/client-helpers.js';

export {
    backendSettingsUrl,
    s3SettingsPayload,
    syncSettingsError,
};

const { postBackendSettings } = createSyncHttpHelpers({ getRequestHeaders: (...args) => getRequestHeaders(...args) });
export { postBackendSettings };
