import path from 'node:path';

import storage from 'node-persist';

import { DEFAULT_USER } from '../constants.js';
import { color } from '../util.js';
import { getInitialSeenVersionFields } from '../whats-new.js';
import { AVATAR_PREFIX, KEY_PREFIX } from './config.js';

/**
 * Converts a user handle to a storage key.
 * @param {string} handle User handle
 * @returns {string} The key for the user storage
 */
export function toKey(handle) {
    return `${KEY_PREFIX}${handle}`;
}

/**
 * Converts a user handle to a storage key for avatars.
 * @param {string} handle User handle
 * @returns {string} The key for the avatar storage
 */
export function toAvatarKey(handle) {
    return `${AVATAR_PREFIX}${handle}`;
}

/**
 * Initializes the user storage.
 * @param {string} dataRoot The root directory for user data
 * @returns {Promise<void>}
 */
export async function initUserStorage(dataRoot) {
    console.log('Using data root:', color.green(dataRoot));
    await storage.init({
        dir: path.join(dataRoot, '_storage'),
        ttl: false, // Never expire
        expiredInterval: 0,
    });

    const keys = await getAllUserHandles();

    // If there are no users, create the default user
    if (keys.length === 0) {
        const initialSeen = await getInitialSeenVersionFields();
        await storage.setItem(toKey(DEFAULT_USER.handle), { ...DEFAULT_USER, ...initialSeen });
    }
}

/**
 * Gets a list of all user handles.
 * @returns {Promise<string[]>} - The list of user handles
 */
export async function getAllUserHandles() {
    const keys = await storage.keys(x => x.key.startsWith(KEY_PREFIX));
    const handles = keys.map(x => x.replace(KEY_PREFIX, ''));
    return handles;
}

/**
 * Strips credential fields from a user record.
 * @param {import('../users.js').User} user Raw user record
 * @returns {{ handle: string, name: string, created: number, enabled: boolean, admin: boolean }}
 */
function sanitizeUserProfile(user) {
    return {
        handle: user.handle,
        name: user.name,
        created: user.created,
        enabled: Boolean(user.enabled),
        admin: Boolean(user.admin),
    };
}

/**
 * Binds user account read helpers to a module-evaluation config snapshot.
 * @param {{ enableAccounts: boolean }} userConfig Config snapshot
 */
export function createUserAccountReaders(userConfig) {
    const { enableAccounts } = userConfig;

    /**
     * Gets all of the users.
     * @returns {Promise<import('../users.js').User[]>}
     */
    async function getAllUsers() {
        if (!enableAccounts) {
            return [];
        }
        const handles = await getAllUserHandles();
        const records = await Promise.all(handles.map(handle => storage.getItem(toKey(handle))));
        /**
         * @type {import('../users.js').User[]}
         */
        const users = records.filter(record => record && typeof record === 'object' && typeof record.handle === 'string');
        return users;
    }

    /**
     * Gets all of the enabled users.
     * @returns {Promise<import('../users.js').User[]>}
     */
    async function getAllEnabledUsers() {
        const users = await getAllUsers();
        return users.filter(x => x.enabled);
    }

    /**
     * Looks up a sanitized user profile by handle without returning password or salt fields.
     * @param {string} handle User handle
     * @returns {Promise<{ handle: string, name: string, created: number, enabled: boolean, admin: boolean } | null>}
     */
    async function getUserByHandle(handle) {
        if (typeof handle !== 'string' || !handle.trim()) {
            return null;
        }

        if (!enableAccounts) {
            return handle === DEFAULT_USER.handle ? sanitizeUserProfile(DEFAULT_USER) : null;
        }

        /** @type {import('../users.js').User | undefined} */
        const user = await storage.getItem(toKey(handle));
        return user ? sanitizeUserProfile(user) : null;
    }

    return {
        getAllUsers,
        getAllEnabledUsers,
        getUserByHandle,
    };
}
