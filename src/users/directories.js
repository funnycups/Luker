import fs from 'node:fs';
import path from 'node:path';

import mime from 'mime-types';
import storage from 'node-persist';

import { PUBLIC_DIRECTORIES, SETTINGS_FILE, UPLOADS_DIRECTORY, USER_DIRECTORY_TEMPLATE } from '../constants.js';
import { getSettingsRepo, isStorageInitialized } from '../storage/index.js';
import { resolvePathWithinParent } from '../util.js';
import { PUBLIC_USER_AVATAR } from './config.js';
import { getAllUserHandles, toAvatarKey } from './storage.js';

/**
 * Cache for user directories.
 * @type {Map<string, import('../users.js').UserDirectoryList>}
 */
const DIRECTORIES_CACHE = new Map();

/**
 * Ensures that the content directories exist.
 * @returns {Promise<import('../users.js').UserDirectoryList[]>} - The list of user directories
 */
export async function ensurePublicDirectoriesExist() {
    for (const dir of Object.values(PUBLIC_DIRECTORIES)) {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }

    const userHandles = await getAllUserHandles();
    const directoriesList = userHandles.map(handle => getUserDirectories(handle));
    for (const userDirectories of directoriesList) {
        for (const dir of Object.values(userDirectories)) {
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }
        }
    }
    return directoriesList;
}

export function cleanUploads() {
    try {
        const uploadsPath = path.join(globalThis.DATA_ROOT, UPLOADS_DIRECTORY);
        if (fs.existsSync(uploadsPath)) {
            const uploads = fs.readdirSync(uploadsPath);

            if (!uploads.length) {
                return;
            }

            console.debug(`Cleaning uploads folder (${uploads.length} files)`);
            uploads.forEach(file => {
                const pathToFile = path.join(uploadsPath, file);
                // Recursive so restore-upload session directories (not just
                // multer's flat temp files) are purged on boot too.
                fs.rmSync(pathToFile, { recursive: true, force: true });
            });
        }
    } catch (err) {
        console.error(err);
    }
}

/**
 * Gets a list of all user directories.
 * @returns {Promise<import('../users.js').UserDirectoryList[]>} - The list of user directories
 */
export async function getUserDirectoriesList() {
    const userHandles = await getAllUserHandles();
    const directoriesList = userHandles.map(handle => getUserDirectories(handle));
    return directoriesList;
}

/**
 * Gets the directories listing for the provided user.
 * @param {string} handle User handle
 * @returns {import('../users.js').UserDirectoryList} User directories
 */
export function getUserDirectories(handle) {
    if (DIRECTORIES_CACHE.has(handle)) {
        const cache = DIRECTORIES_CACHE.get(handle);
        if (cache) {
            return cache;
        }
    }

    const directories = structuredClone(USER_DIRECTORY_TEMPLATE);
    for (const key in directories) {
        directories[key] = path.join(globalThis.DATA_ROOT, handle, USER_DIRECTORY_TEMPLATE[key]);
    }
    DIRECTORIES_CACHE.set(handle, directories);
    return directories;
}

/**
 * Removes cached directory mappings for a deleted user handle.
 * @param {string} handle
 */
export function evictUserDirectoriesCache(handle) {
    if (typeof handle === 'string' && handle.length > 0) {
        DIRECTORIES_CACHE.delete(handle);
    }
}

/**
 * Gets the avatar URL for the provided user.
 * @param {string} handle User handle
 * @returns {Promise<string>} User avatar URL
 */
export async function getUserAvatar(handle) {
    try {
        // Check if the user has a custom avatar
        const avatarKey = toAvatarKey(handle);
        const avatar = await storage.getItem(avatarKey);

        if (avatar) {
            return avatar;
        }

        // Fallback to reading from SettingsRepo (or settings.json before storage init)
        const directory = getUserDirectories(handle);
        let settings = null;
        if (isStorageInitialized()) {
            settings = await getSettingsRepo().get(handle);
        }
        if (!settings) {
            const pathToSettings = path.join(directory.root, SETTINGS_FILE);
            settings = fs.existsSync(pathToSettings) ? JSON.parse(fs.readFileSync(pathToSettings, 'utf8')) : {};
        }
        const avatarFile = settings?.power_user?.default_persona || settings?.user_avatar;
        if (!avatarFile) {
            return PUBLIC_USER_AVATAR;
        }
        const avatarPath = resolvePathWithinParent(directory.avatars, avatarFile);
        if (!avatarPath || !fs.existsSync(avatarPath)) {
            return PUBLIC_USER_AVATAR;
        }
        const mimeType = mime.lookup(avatarPath);
        const base64Content = fs.readFileSync(avatarPath, 'base64');
        return `data:${mimeType};base64,${base64Content}`;
    } catch {
        // Ignore errors
        return PUBLIC_USER_AVATAR;
    }
}
