import { color, getConfigValue } from '../util.js';
import { filterValidIpPatterns } from '../express-common.js';

export const KEY_PREFIX = 'user:';
export const AVATAR_PREFIX = 'avatar:';
export const PUBLIC_USER_AVATAR = '/img/user-default.png';
export const COOKIE_SECRET_PATH = 'cookie-secret.txt';

export const STORAGE_KEYS = {
    csrfSecret: 'csrfSecret',
    /**
     * @deprecated Read from COOKIE_SECRET_PATH in DATA_ROOT instead.
     */
    cookieSecret: 'cookieSecret',
};

export const QUOTA_ENFORCED_PATH_PREFIXES = Object.freeze([
    '/api/chats/save',
    '/api/chats/append',
    '/api/chats/patch',
    '/api/chats/import',
    '/api/chats/merge',
    '/api/chats/split',
    '/api/chats/branch',
    '/api/chats/convert-to-group',
    '/api/chats/state/patch',
    '/api/chats/group/save',
    '/api/chats/group/append',
    '/api/chats/group/patch',
    '/api/chats/group/import',
    '/api/chats/group/merge',
    '/api/chats/group/split',
    '/api/worldinfo/edit',
    '/api/worldinfo/import',
    '/api/worldinfo/patch',
    '/api/characters/create',
    '/api/characters/edit',
    '/api/characters/patch',
    '/api/characters/import',
    '/api/characters/duplicate',
    '/api/characters/batch-duplicate',
    '/api/characters/state/set',
    '/api/characters/state/patch',
    '/api/presets/save',
    '/api/presets/patch',
    '/api/presets/state/patch',
    '/api/sysprompt/save',
    '/api/instruct/save',
    '/api/context/save',
    '/api/reasoning/save',
    '/api/themes/save',
    '/api/themes/patch',
    '/api/fonts/upload',
    '/api/fonts/import-url',
    '/api/quick-replies/save',
    '/api/moving-ui/save',
    '/api/settings/save',
    '/api/settings/patch',
    '/api/settings/make-snapshot',
    '/api/users/me/settings/save',
    '/api/state/set',
    '/api/state/patch',
    '/api/images/upload',
    '/api/images/copy',
    '/api/files/upload',
    '/api/files/upload-attachment',
    '/api/files/copy',
    '/api/backgrounds/upload',
    '/api/backgrounds/copy',
    '/api/avatars/upload',
    '/api/avatars/copy',
    '/api/sprites/upload',
    '/api/sprites/upload-zip',
    '/api/assets/download',
    '/api/content/importURL',
    '/api/content/importUUID',
    '/api/groups/create',
    '/api/groups/edit',
    '/api/sd/comfy/save-workflow',
    '/api/sd/character-sources/fetch-image',
    '/api/sd/character-sources/promote-local-image',
    '/api/sd/character-sources/promote-staged',
    '/api/vector/insert',
    '/api/secrets/write',
    '/api/image-metadata/folders/create',
    '/api/image-metadata/folders/set-thumbnails',
    '/api/image-metadata/folders/update',
    '/api/skills/extract-embed/execute',
    '/api/skills/import-bundled',
    '/api/skills/import-from-url',
    '/api/skills/copy-scope',
    '/api/skills/global',
    '/api/skills/workbench',
    '/api/skills/character',
    '/api/skills/preset',
    '/api/skills/orch-preset',
    '/api/ai/vfs/edit',
    '/api/ai/vfs/raw',
    '/api/ai/vfs/mv',
    '/api/ai/vfs/mkdir',
    '/api/ai/turns/checkpoint',
]);

export const USER_BACKUP_SELECTION_DEFAULTS = Object.freeze({
    settings: true,
    secrets: true,
    characters: true,
    chats: true,
    lorebooks: true,
    presets: true,
    assets: true,
    extensions: true,
    globalExtensions: false,
    vectors: false,
});

/**
 * Reads a module-evaluation snapshot of user authentication config flags.
 * @returns {{ enableAccounts: boolean, autheliaAuth: boolean, authentikAuth: boolean, perUserBasicAuth: boolean, trustedProxies: string[] }}
 */
export function readUserModuleConfig() {
    return {
        enableAccounts: getConfigValue('enableUserAccounts', false, 'boolean'),
        autheliaAuth: getConfigValue('sso.autheliaAuth', false, 'boolean'),
        authentikAuth: getConfigValue('sso.authentikAuth', false, 'boolean'),
        perUserBasicAuth: getConfigValue('perUserBasicAuth', false, 'boolean'),
        trustedProxies: filterValidIpPatterns(
            getConfigValue('sso.trustedProxies', ['127.0.0.1', '::1']) ?? [],
            (entry, message) => `${color.red('Warning')}: Ignoring invalid sso.trustedProxies entry ${color.yellow(entry)} - ${message}`,
        ),
    };
}
