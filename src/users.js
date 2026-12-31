import { readUserModuleConfig } from './users/config.js';
import { createUserAccountReaders } from './users/storage.js';
import { createSecurityAudit } from './users/security-audit.js';
import { createAuthMiddleware } from './users/auth-middleware.js';
import { createQuotaMiddleware } from './users/quota-middleware.js';

/**
 * @typedef {Object} User
 * @property {string} handle - The user's short handle. Used for directories and other references
 * @property {string} name - The user's name. Displayed in the UI
 * @property {number} created - The timestamp when the user was created
 * @property {string} password - Scrypt hash of the user's password
 * @property {string} salt - Salt used for hashing the password
 * @property {boolean} enabled - Whether the user is enabled
 * @property {boolean} admin - Whether the user is an admin (can manage other users)
 * @property {number} [sessionEpoch] - Incremented to end all sessions of the user, absent until first used
 */

/**
 * @typedef {Object} UserViewModel
 * @property {string} handle - The user's short handle. Used for directories and other references
 * @property {string} name - The user's name. Displayed in the UI
 * @property {string} avatar - The user's avatar image
 * @property {boolean} [admin] - Whether the user is an admin
 * @property {boolean} password - Whether the user is password protected
 * @property {boolean} [enabled] - Whether the user is enabled
 * @property {number} [created] - When the user was created
 * @property {string[]} [oauthProviders] - OAuth providers bound to this account (login page uses this to route OAuth-only accounts to the provider flow instead of the password form)
 */

/**
 * @typedef {Object} UserDirectoryList
 * @property {string} root - The root directory for the user
 * @property {string} thumbnails - The directory where the thumbnails are stored
 * @property {string} thumbnailsBg - The directory where the background thumbnails are stored
 * @property {string} thumbnailsAvatar - The directory where the avatar thumbnails are stored
 * @property {string} thumbnailsPersona - The directory where the persona thumbnails are stored
 * @property {string} worlds - The directory where the WI are stored
 * @property {string} user - The directory where the user's public data is stored
 * @property {string} avatars - The directory where the avatars are stored
 * @property {string} userImages - The directory where the images are stored
 * @property {string} groups - The directory where the groups are stored
 * @property {string} groupChats - The directory where the group chats are stored
 * @property {string} chats - The directory where the chats are stored
 * @property {string} characters - The directory where the characters are stored
 * @property {string} backgrounds - The directory where the backgrounds are stored
 * @property {string} novelAI_Settings - The directory where the NovelAI settings are stored
 * @property {string} koboldAI_Settings - The directory where the KoboldAI settings are stored
 * @property {string} openAI_Settings - The directory where the OpenAI settings are stored
 * @property {string} textGen_Settings - The directory where the TextGen settings are stored
 * @property {string} themes - The directory where the themes are stored
 * @property {string} movingUI - The directory where the moving UI data is stored
 * @property {string} extensions - The directory where the extensions are stored
 * @property {string} instruct - The directory where the instruct templates is stored
 * @property {string} context - The directory where the context templates is stored
 * @property {string} quickreplies - The directory where the quick replies are stored
 * @property {string} assets - The directory where the assets are stored
 * @property {string} comfyWorkflows - The directory where the ComfyUI workflows are stored
 * @property {string} files - The directory where the uploaded files are stored
 * @property {string} fonts - The directory where the custom fonts are stored
 * @property {string} vectors - The directory where the vectors are stored
 * @property {string} backups - The directory where the backups are stored
 * @property {string} sysprompt - The directory where the system prompt data is stored
 * @property {string} reasoning - The directory where the reasoning templates are stored
 * @property {string} cardApps - The directory where the CardApps are stored
 * @property {string} states - The directory where the global state documents are stored
 */

// Capture auth flags once per evaluation of this module so query-string
// re-imports stay isolated from the default single-user module instance.
const userConfig = readUserModuleConfig();

export const ENABLE_ACCOUNTS = userConfig.enableAccounts;

export const { getAllEnabledUsers, getUserByHandle } = createUserAccountReaders(userConfig);
export const { verifySecuritySettings } = createSecurityAudit(userConfig, { getAllEnabledUsers });
export const {
    shouldRedirectToLogin,
    tryAutoLogin,
    setUserDataMiddleware,
    loginPageMiddleware,
    isRequestAdmin,
} = createAuthMiddleware(userConfig);
export const { enforceUserQuotaMiddleware } = createQuotaMiddleware(userConfig);

export {
    KEY_PREFIX,
    USER_BACKUP_SELECTION_DEFAULTS,
} from './users/config.js';
export {
    API_TOKEN_PREFIX,
    createApiToken,
    extractLukerBearerToken,
    listApiTokens,
    resolveUserFromApiToken,
    revokeAllApiTokensForHandle,
    revokeApiToken,
} from './users/api-tokens.js';
export {
    buildOAuthServerMetadata,
    createDeviceAuthManager,
    DEFAULT_DEVICE_CLIENT_ID,
    DEFAULT_DEVICE_SCOPE,
    defaultDeviceAuthManager,
    DEVICE_GRANT_TYPE,
    normalizeUserCode,
    sanitizeDeviceMetadata,
    sanitizeLocalRedirectPath,
} from './users/device-auth.js';

export {
    getCookieSecret,
    getPasswordSalt,
    getCookieSessionName,
    getSessionCookieAge,
    getSessionTimeoutMs,
    isSessionExpired,
    setSessionUser,
    endAllUserSessions,
    getPasswordHash,
    getCsrfSecret,
    getAccountVersion,
} from './users/crypto.js';

export {
    toKey,
    toAvatarKey,
    initUserStorage,
    getAllUserHandles,
} from './users/storage.js';

export {
    ensurePublicDirectoriesExist,
    cleanUploads,
    getUserDirectoriesList,
    getUserDirectories,
    evictUserDirectoriesCache,
    getUserAvatar,
} from './users/directories.js';

export {
    getMigrationBackupDirectory,
    migrateUserData,
    migrateSystemPrompts,
    migratePublicOverrides,
} from './users/migrations.js';

export {
    hasProxyForwardingHeaders,
    timingSafeStringEqual,
    resolveUserFromBasicAuth,
    requireLoginMiddleware,
    requireAdminMiddleware,
} from './users/auth-middleware.js';

export {
    QuotaExceededError,
    isQuotaEnforcedRequest,
    evictStorageUsageCache,
    getUserQuotaStatus,
    assertWithinUserQuota,
    assertNetStorageGrowthWithinQuota,
    enforcePostParseUserQuotaMiddleware,
    quotaErrorHandler,
} from './users/quota-middleware.js';

export {
    normalizeUserBackupSelection,
    getUserBackupTargets,
    createBackupArchive,
} from './users/backup.js';

export { router } from './users/static-router.js';
