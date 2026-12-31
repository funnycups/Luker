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
