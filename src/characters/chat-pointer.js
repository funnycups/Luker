import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { writeWithMetadata } from '../character-card-parser.js';
import { assertWritable } from '../storage/read-only-mode.js';
import {
    invalidateAllCharacterCaches,
    invalidateCharacterCardMemoryCache,
    primeCharacterCardCache,
    readCharacterData,
} from './cache.js';
import { CharacterValidationError } from './errors.js';
import { withCharacterFileLocks } from './locks.js';

/**
 * Resolves a character PNG path inside `owner.directories.characters`,
 * rejecting empty, path-traversal, or non-local filenames.
 * @param {{ directories?: { characters?: string } }} owner
 * @param {string} avatarUrl
 * @returns {string}
 */
export function resolveCharacterCardPath(owner, avatarUrl) {
    const charactersDir = owner?.directories?.characters;
    if (typeof charactersDir !== 'string' || !charactersDir) {
        throw new CharacterValidationError('Invalid character owner: missing characters directory.');
    }
    if (typeof avatarUrl !== 'string'
        || avatarUrl.length === 0
        || avatarUrl === '.'
        || avatarUrl === '..'
        || /[/\\\x00]/.test(avatarUrl)) {
        throw new CharacterValidationError('Invalid character avatar filename.');
    }
    const resolvedDir = path.resolve(charactersDir);
    const resolved = path.resolve(resolvedDir, avatarUrl);
    if (path.dirname(resolved) !== resolvedDir) {
        throw new CharacterValidationError('Character avatar escapes its directory.');
    }
    return resolved;
}

/**
 * Reads a character PNG's current `chat` pointer without modifying or validating unrelated card fields.
 * @param {{ handle?: string, directories?: { characters?: string } }} owner
 * @param {string} avatarUrl
 * @returns {Promise<{ exists: boolean, avatarPath: string, chat: string, parsed: object | null }>}
 */
export async function readCharacterChatPointer(owner, avatarUrl) {
    const avatarPath = resolveCharacterCardPath(owner, avatarUrl);
    if (!fs.existsSync(avatarPath)) {
        return { exists: false, avatarPath, chat: '', parsed: null };
    }
    const raw = await readCharacterData(avatarPath);
    if (typeof raw !== 'string' || raw.length === 0) {
        return { exists: true, avatarPath, chat: '', parsed: null };
    }
    const parsed = JSON.parse(raw);
    const chat = typeof parsed?.chat === 'string' ? parsed.chat : '';
    return { exists: true, avatarPath, chat, parsed };
}

/**
 * Updates the top-level `chat` pointer on an existing character PNG card while preserving
 * all other card metadata chunks and refreshing card caches.
 * @param {{ handle: string, directories?: { characters?: string } }} owner
 * @param {string} avatarUrl
 * @param {string} nextChat
 * @returns {Promise<boolean>} True when the card existed and was updated
 */
export async function writeCharacterChatPointer(owner, avatarUrl, nextChat) {
    assertWritable();
    const handle = String(owner?.handle || '').trim();
    const avatarPath = resolveCharacterCardPath(owner, avatarUrl);
    return withCharacterFileLocks([avatarPath], async () => {
        if (!fs.existsSync(avatarPath)) {
            return false;
        }
        const rawBuffer = await fsPromises.readFile(avatarPath);
        const rawCard = await readCharacterData(avatarPath);
        if (typeof rawCard !== 'string' || rawCard.length === 0) {
            return false;
        }
        const parsed = JSON.parse(rawCard);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return false;
        }

        const nextCard = { ...parsed, chat: typeof nextChat === 'string' ? nextChat : '' };
        const serialized = JSON.stringify(nextCard);
        const { buffer: outputImage, preferredData } = writeWithMetadata(rawBuffer, serialized, { parsedData: nextCard });

        invalidateCharacterCardMemoryCache([avatarPath]);
        writeFileAtomicSync(avatarPath, outputImage);
        invalidateAllCharacterCaches(handle, {
            filePaths: [avatarPath],
            avatars: [avatarUrl],
        });
        await primeCharacterCardCache(avatarPath, preferredData);
        return true;
    });
}

/**
 * Reads a character PNG's `data.extensions.luker.dedicated_personas` array without mutating the card.
 * @param {{ handle?: string, directories?: { characters?: string } }} owner
 * @param {string} avatarUrl
 * @returns {Promise<{ exists: boolean, avatarPath: string, entries: Array<object> }>}
 */
export async function readCharacterDedicatedPersonas(owner, avatarUrl) {
    const avatarPath = resolveCharacterCardPath(owner, avatarUrl);
    if (!fs.existsSync(avatarPath)) {
        return { exists: false, avatarPath, entries: [] };
    }
    const raw = await readCharacterData(avatarPath);
    if (typeof raw !== 'string' || raw.length === 0) {
        return { exists: true, avatarPath, entries: [] };
    }
    const parsed = JSON.parse(raw);
    const entries = parsed?.data?.extensions?.luker?.dedicated_personas;
    return {
        exists: true,
        avatarPath,
        entries: Array.isArray(entries) ? entries : [],
    };
}

/**
 * Updates `data.extensions.luker.dedicated_personas` on an existing character PNG card
 * while preserving all other card fields and refreshing card caches.
 * @param {{ handle: string, directories?: { characters?: string } }} owner
 * @param {string} avatarUrl
 * @param {Array<object>} nextDedicatedPersonas
 * @returns {Promise<boolean>} True when the card existed and was updated
 */
export async function writeCharacterDedicatedPersonas(owner, avatarUrl, nextDedicatedPersonas) {
    assertWritable();
    const handle = String(owner?.handle || '').trim();
    const avatarPath = resolveCharacterCardPath(owner, avatarUrl);
    return withCharacterFileLocks([avatarPath], async () => {
        if (!fs.existsSync(avatarPath)) {
            return false;
        }
        const rawBuffer = await fsPromises.readFile(avatarPath);
        const rawCard = await readCharacterData(avatarPath);
        if (typeof rawCard !== 'string' || rawCard.length === 0) {
            return false;
        }
        const parsed = JSON.parse(rawCard);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return false;
        }

        const currentData = (parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data))
            ? parsed.data
            : {};
        const currentExtensions = (currentData.extensions && typeof currentData.extensions === 'object' && !Array.isArray(currentData.extensions))
            ? currentData.extensions
            : {};
        const currentLuker = (currentExtensions.luker && typeof currentExtensions.luker === 'object' && !Array.isArray(currentExtensions.luker))
            ? currentExtensions.luker
            : {};
        const nextCard = {
            ...parsed,
            data: {
                ...currentData,
                extensions: {
                    ...currentExtensions,
                    luker: {
                        ...currentLuker,
                        dedicated_personas: Array.isArray(nextDedicatedPersonas) ? nextDedicatedPersonas : [],
                    },
                },
            },
        };
        const serialized = JSON.stringify(nextCard);
        const { buffer: outputImage, preferredData } = writeWithMetadata(rawBuffer, serialized, { parsedData: nextCard });

        invalidateCharacterCardMemoryCache([avatarPath]);
        writeFileAtomicSync(avatarPath, outputImage);
        invalidateAllCharacterCaches(handle, {
            filePaths: [avatarPath],
            avatars: [avatarUrl],
        });
        await primeCharacterCardCache(avatarPath, preferredData);
        return true;
    });
}
