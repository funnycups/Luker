import path from 'node:path';

import sanitize from 'sanitize-filename';

import { parse } from './character-card-parser.js';
import { getCharacterMetadataIndex } from './characters/cache.js';

/**
 * Resolves the sanitized display name a character files its owned assets
 * under (chat images in user/images/<name>, expression sprites in
 * characters/<name>). Returns '' when the card cannot be read or the name
 * sanitizes to nothing.
 *
 * @param {string} characterFilePath Absolute path to the character card
 * @returns {Promise<string>}
 */
export async function readCharacterFolderName(characterFilePath) {
    try {
        const rawData = await parse(characterFilePath, 'png');
        const cardData = rawData ? JSON.parse(rawData) : null;
        const name = String(cardData?.data?.name ?? cardData?.name ?? '').trim();
        const folderName = sanitize(name);
        if (!folderName || folderName === '.' || folderName === '..') {
            return '';
        }
        return folderName;
    } catch (error) {
        console.warn('Failed to resolve character folder name:', error);
        return '';
    }
}

/**
 * Whether any remaining card resolves to the same sanitized folder name.
 * @param {string} charactersDir The user's characters directory
 * @param {string} folderName Sanitized folder name to check
 * @param {{ excludeAvatars?: string[], owner?: object }} [options] Card filenames to ignore and optional character owner
 * @returns {Promise<boolean>}
 */
export async function isCharacterFolderNameShared(charactersDir, folderName, { excludeAvatars = [], owner } = {}) {
    if (!folderName) {
        return false;
    }
    const excluded = new Set(excludeAvatars.map(avatar => String(avatar)));
    const hasDir = typeof charactersDir === 'string' && charactersDir.length > 0;
    const ownerDir = owner?.directories?.characters;
    const target = hasDir
        ? (typeof ownerDir === 'string' && ownerDir.length > 0 && path.resolve(ownerDir) === path.resolve(charactersDir)
            ? owner
            : charactersDir)
        : owner;

    let index;
    try {
        index = await getCharacterMetadataIndex(target);
    } catch (error) {
        console.warn('Failed to list character cards while checking folder name sharing:', error);
        return true;
    }

    for (const [avatar, entry] of index) {
        if (excluded.has(avatar)) {
            continue;
        }
        if (entry.notCharacterCard) {
            continue;
        }
        if (entry.folderName && entry.folderName === folderName) {
            return true;
        }
        if (entry.error || !entry.folderName) {
            console.warn(`Skipping asset cascade for "${folderName}": card "${avatar}" could not be read, so its folder ownership is unknown.`);
            return true;
        }
    }
    return false;
}
