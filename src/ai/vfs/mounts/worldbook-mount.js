import { CharacterNotFoundError, CharacterValidationError } from '../../../characters/errors.js';
import { getCharacter, getCharactersSnapshot } from '../../../characters/service.js';
import { ChatValidationError } from '../../../chats/errors.js';
import { getChat } from '../../../chats/service.js';
import { PresetNotFoundError, PresetValidationError } from '../../../presets/errors.js';
import { getSettings } from '../../../settings/service.js';
import {
    deleteWorldInfoBatch,
    getWorldInfo,
    listWorldInfo,
    renameWorldInfo,
    saveWorldInfo,
} from '../../../worldinfo/service.js';
import { getCharLoreArray, readBoundPresetSnapshot, readCharacterCardSnapshot } from './character-mount.js';
import { readGlobalPresetSnapshot } from './preset-mount.js';
import { readGlobalWorldSelectSlice } from './settings-mount.js';
import {
    cachedVfsRead,
    cloneJson,
    encodeResourceSeg,
    formatJson,
    isPlainObject,
    makeDirStat,
    makeDirent,
    makeFileStat,
    makeSymlinkStat,
    parseJsonWrite,
    recordVfsMutation,
    stripJsonSuffix,
    vfsError,
    withVfsPersistentWrite,
} from '../path-utils.js';

const ENTRY_SNAKE_TO_CAMEL = Object.freeze([
    ['selective_logic', 'selectiveLogic'],
    ['exclude_recursion', 'excludeRecursion'],
    ['prevent_recursion', 'preventRecursion'],
    ['delay_until_recursion', 'delayUntilRecursion'],
]);

function jsonEqual(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Normalize a single worldbook entry:
 * - Convert `enabled` -> `disable: !enabled` and remove `enabled`
 * - Convert snake_case aliases -> camelCase canonical keys and strip aliases,
 *   preserving snake_case edits even on existing entries unless the camelCase
 *   property was also independently changed from `prevEntry`
 * - Enforce `entry.uid === uid`
 *
 * @param {Record<string, any>} rawEntry
 * @param {number} uid
 * @param {Record<string, any> | null} [prevEntry]
 * @returns {Record<string, any>}
 */
export function normalizeWorldBookEntry(rawEntry, uid, prevEntry = null) {
    if (!isPlainObject(rawEntry)) {
        throw vfsError('EINVAL', `Worldbook entry ${uid} must be a JSON object`);
    }
    const entry = cloneJson(rawEntry);
    if (Object.prototype.hasOwnProperty.call(entry, 'enabled')) {
        entry.disable = !entry.enabled;
        delete entry.enabled;
    }
    for (const [snakeKey, camelKey] of ENTRY_SNAKE_TO_CAMEL) {
        if (Object.prototype.hasOwnProperty.call(entry, snakeKey)) {
            const camelIndependentlyChanged = prevEntry != null
                && Object.prototype.hasOwnProperty.call(entry, camelKey)
                && !jsonEqual(entry[camelKey], prevEntry[camelKey]);
            if (!camelIndependentlyChanged) {
                entry[camelKey] = entry[snakeKey];
            }
            delete entry[snakeKey];
        }
    }
    entry.uid = uid;
    return entry;
}

function extractBookMeta(book) {
    if (!isPlainObject(book)) return {};
    const meta = {};
    for (const [k, v] of Object.entries(book)) {
        if (k === 'entries') continue;
        meta[k] = cloneJson(v);
    }
    return meta;
}

function normalizeWholeWorldBook(rawBook, vfsPath, prevEntries = null) {
    if (!isPlainObject(rawBook)) {
        throw vfsError('EINVAL', `Worldbook payload must be a JSON object: ${vfsPath}`);
    }
    const rawEntries = rawBook.entries;
    if (!Array.isArray(rawEntries) && !isPlainObject(rawEntries)) {
        throw vfsError('EINVAL', `Worldbook must contain an entries object or array: ${vfsPath}`);
    }
    const normalizedEntries = {};
    if (Array.isArray(rawEntries)) {
        rawEntries.forEach((item, index) => {
            if (!isPlainObject(item)) return;
            const parsedUid = Number(item.uid);
            const uid = Number.isInteger(parsedUid) && parsedUid >= 0 ? parsedUid : index;
            const prevEntry = prevEntries?.[String(uid)] ?? null;
            normalizedEntries[String(uid)] = normalizeWorldBookEntry(item, uid, prevEntry);
        });
    } else {
        for (const [key, item] of Object.entries(rawEntries)) {
            const parsedUid = Number(key);
            if (!Number.isInteger(parsedUid) || parsedUid < 0) {
                throw vfsError('EINVAL', `Invalid worldbook entry uid "${key}" in ${vfsPath}`);
            }
            const prevEntry = prevEntries?.[String(parsedUid)] ?? null;
            normalizedEntries[String(parsedUid)] = normalizeWorldBookEntry(item, parsedUid, prevEntry);
        }
    }
    const meta = extractBookMeta(rawBook);
    return { ...meta, entries: normalizedEntries };
}

function nextEntryUid(entries) {
    let maxUid = -1;
    if (isPlainObject(entries)) {
        for (const key of Object.keys(entries)) {
            const n = Number(key);
            if (Number.isInteger(n) && n > maxUid) {
                maxUid = n;
            }
        }
    }
    return maxUid + 1;
}

async function resolveActivePresetLorebookName(ctx, settings) {
    const ref = ctx.activeTabContext?.presetRef;
    let presetDoc = null;
    try {
        if (ref && typeof ref.name === 'string' && ref.name.trim()) {
            const name = ref.name.trim();
            if (ref.origin?.kind === 'character') {
                const avatar = String(ref.origin.avatar || ctx.activeTabContext?.characterAvatar || '').trim();
                if (avatar) {
                    const snap = await readBoundPresetSnapshot(ctx.owner, avatar, name);
                    if (snap.existed) presetDoc = snap.value;
                }
            } else {
                const apiId = ref.apiId || 'openai';
                const snap = await readGlobalPresetSnapshot(ctx.owner, apiId, name);
                if (snap.existed) presetDoc = snap.value;
            }
        } else {
            const fallbackName = String(settings?.oai_settings?.preset_settings_openai || '').trim();
            if (fallbackName) {
                const snap = await readGlobalPresetSnapshot(ctx.owner, 'openai', fallbackName);
                if (snap.existed) presetDoc = snap.value;
            }
        }
    } catch (err) {
        if (!(err instanceof CharacterNotFoundError
            || err instanceof CharacterValidationError
            || err instanceof PresetNotFoundError
            || err instanceof PresetValidationError)) {
            throw err;
        }
    }
    const rawName = presetDoc?.extensions?.preset_lorebook?.name;
    return typeof rawName === 'string' && rawName.trim() ? rawName.trim() : null;
}

function extractChatWorldBookNames(chatMetadata) {
    const raw = chatMetadata?.world_info;
    const items = Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : []);
    const seen = new Set();
    const result = [];
    for (const item of items) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        result.push(trimmed);
    }
    return result;
}

function listWorldInfoCached(ctx) {
    return cachedVfsRead(ctx, 'wb:list', () => listWorldInfo(ctx.owner));
}

function getWorldInfoCached(ctx, bookName) {
    return cachedVfsRead(ctx, `wb:book:${bookName}`, () => getWorldInfo(ctx.owner, bookName, { syncGate: false }));
}

function resolveBoundWorldBooksCached(ctx) {
    return cachedVfsRead(ctx, 'wb:bound', () => resolveBoundWorldBooks(ctx));
}

/**
 * Resolve ordered bound worldbooks for the active session.
 * @param {object} ctx
 */
export async function resolveBoundWorldBooks(ctx) {
    const existingNames = new Set(await listWorldInfoCached(ctx));
    const settings = (await cachedVfsRead(ctx, 'settings', () => getSettings(ctx.owner))) || {};
    const globalBooks = readGlobalWorldSelectSlice(settings)
        .filter(n => typeof n === 'string' && n.trim());

    let primaryCard = null;
    let auxCard = [];
    let loadedChar = null;
    const avatar = ctx.activeTabContext?.characterAvatar;
    if (avatar && !ctx.activeTabContext?.isGroup) {
        try {
            loadedChar = await getCharacter(ctx.owner, avatar);
            const worldName = String(loadedChar?.data?.extensions?.world || '').trim();
            if (worldName) primaryCard = worldName;
        } catch (err) {
            if (!(err instanceof CharacterNotFoundError || err instanceof CharacterValidationError)) {
                throw err;
            }
        }
        const stem = avatar.replace(/\.png$/i, '');
        const charLore = getCharLoreArray(settings);
        const loreEntry = charLore.find(e => e && e.name === stem);
        if (Array.isArray(loreEntry?.extraBooks)) {
            auxCard = loreEntry.extraBooks.filter(n => typeof n === 'string' && n.trim());
        }
    }

    let chatBooks = [];
    if (ctx.activeTabContext?.chatId) {
        try {
            const target = ctx.activeTabContext.isGroup
                ? {
                    isGroup: true,
                    id: ctx.activeTabContext.chatId,
                    fileName: ctx.activeTabContext.chatId,
                    parentGroupId: ctx.activeTabContext.groupId,
                }
                : { isGroup: false, avatarUrl: ctx.activeTabContext.characterAvatar, fileName: ctx.activeTabContext.chatId };
            const chat = await getChat(ctx.owner, target);
            chatBooks = extractChatWorldBookNames(chat?.header?.chat_metadata);
        } catch (err) {
            if (!(err instanceof ChatValidationError)) {
                throw err;
            }
        }
    }
    const chatBook = chatBooks.length === 0
        ? null
        : (chatBooks.length === 1 ? chatBooks[0] : chatBooks);

    let personaBook = null;
    const pu = settings.power_user || {};
    const userAvatar = String(settings.user_avatar || '').trim();
    const dedicatedPersonas = loadedChar?.data?.extensions?.luker?.dedicated_personas;
    const dedicatedEntry = userAvatar && Array.isArray(dedicatedPersonas)
        ? dedicatedPersonas.find(
            (entry) => entry && typeof entry === 'object' && String(entry.avatar ?? '').trim() === userAvatar,
        )
        : null;
    const entryLorebook = dedicatedEntry
        ? String(dedicatedEntry.lorebook || '').trim()
        : String((userAvatar && pu.persona_descriptions?.[userAvatar]?.lorebook) || '').trim();
    const candidatePersona = String(pu.persona_description_lorebook || entryLorebook || '').trim();
    if (candidatePersona) personaBook = candidatePersona;

    const presetBook = await resolveActivePresetLorebookName(ctx, settings);

    const ordered = [];
    const seen = new Set();
    const pushBook = (name) => {
        if (!name || seen.has(name) || !existingNames.has(name)) return;
        seen.add(name);
        ordered.push(name);
    };

    for (const b of globalBooks) pushBook(b);
    pushBook(primaryCard);
    for (const b of auxCard) pushBook(b);
    for (const b of chatBooks) pushBook(b);
    pushBook(personaBook);
    pushBook(presetBook);

    return {
        global: globalBooks,
        primaryCard,
        auxCard,
        chat: chatBook,
        persona: personaBook,
        preset: presetBook,
        ordered,
    };
}

export async function readWorldBookEntrySnapshot(owner, bookName, uid) {
    const book = await getWorldInfo(owner, bookName, { syncGate: false });
    const entry = book?.entries?.[String(uid)];
    if (!entry) return { existed: false, kind: 'json', value: null };
    return { existed: true, kind: 'json', value: cloneJson(entry) };
}

export async function readWorldBookMetaSnapshot(owner, bookName) {
    const book = await getWorldInfo(owner, bookName, { syncGate: false });
    if (!book) return { existed: false, kind: 'json', value: null };
    return { existed: true, kind: 'json', value: extractBookMeta(book) };
}

export async function writeWorldBookEntryDirect(ctx, bookName, uid, rawEntry, { skipLedger = false, skipGate = false } = {}) {
    const existingBook = await getWorldInfo(ctx.owner, bookName, { syncGate: false });
    const book = existingBook || { entries: {} };
    const prevEntry = book.entries?.[String(uid)] ?? null;
    const beforeSnapshot = prevEntry
        ? { existed: true, kind: 'json', value: cloneJson(prevEntry) }
        : { existed: false, kind: 'json', value: null };

    const normalizedEntry = normalizeWorldBookEntry(rawEntry, uid, prevEntry);
    const nextBook = {
        ...cloneJson(book),
        entries: {
            ...(isPlainObject(book.entries) ? cloneJson(book.entries) : {}),
            [String(uid)]: normalizedEntry,
        },
    };

    await withVfsPersistentWrite(ctx.owner, async () => {
        await saveWorldInfo(ctx.owner, bookName, nextBook, { syncGate: false });
    }, { skipGate });

    if (!existingBook) {
        await recordVfsMutation(ctx, {
            resourceId: `wb_meta:${encodeResourceSeg(bookName)}`,
            path: `/worldbooks/all/${bookName}/meta.json`,
            label: `Worldbook ${bookName} meta`,
            kind: 'json',
            beforeSnapshot: { existed: false, kind: 'json', value: null },
            afterSnapshot: { existed: true, kind: 'json', value: extractBookMeta(nextBook) },
            skipLedger,
        });
    }

    const afterSnapshot = await readWorldBookEntrySnapshot(ctx.owner, bookName, uid);
    await recordVfsMutation(ctx, {
        resourceId: `wb_entry:${encodeResourceSeg(bookName)}#${uid}`,
        path: `/worldbooks/all/${bookName}/entries/${uid}.json`,
        label: `Worldbook ${bookName} #${uid}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'worldbook',
            target: bookName,
            action: beforeSnapshot.existed ? 'write' : 'create',
            meta: { uid },
        },
        skipLedger,
    });
    return uid;
}

export async function deleteWorldBookEntryDirect(ctx, bookName, uid, { skipLedger = false, skipGate = false } = {}) {
    const book = await getWorldInfo(ctx.owner, bookName, { syncGate: false });
    const prevEntry = book?.entries?.[String(uid)];
    if (!prevEntry) {
        throw vfsError('ENOENT', `Worldbook entry not found: /worldbooks/all/${bookName}/entries/${uid}.json`);
    }
    const beforeSnapshot = { existed: true, kind: 'json', value: cloneJson(prevEntry) };
    const nextBook = cloneJson(book);
    delete nextBook.entries[String(uid)];

    await withVfsPersistentWrite(ctx.owner, async () => {
        await saveWorldInfo(ctx.owner, bookName, nextBook, { syncGate: false });
    }, { skipGate });

    await recordVfsMutation(ctx, {
        resourceId: `wb_entry:${encodeResourceSeg(bookName)}#${uid}`,
        path: `/worldbooks/all/${bookName}/entries/${uid}.json`,
        label: `Worldbook ${bookName} #${uid}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: {
            domain: 'worldbook',
            target: bookName,
            action: 'delete',
            meta: { uid },
        },
        skipLedger,
    });
}

export async function writeWorldBookMetaDirect(ctx, bookName, nextMeta, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(nextMeta)) {
        throw vfsError('EINVAL', `Worldbook metadata must be a JSON object: /worldbooks/all/${bookName}/meta.json`);
    }
    const existingBook = await getWorldInfo(ctx.owner, bookName, { syncGate: false });
    const book = existingBook || { entries: {} };
    const beforeSnapshot = existingBook
        ? { existed: true, kind: 'json', value: extractBookMeta(existingBook) }
        : { existed: false, kind: 'json', value: null };

    const cleanMeta = extractBookMeta(nextMeta);
    const nextBook = {
        ...cleanMeta,
        entries: isPlainObject(book.entries) ? cloneJson(book.entries) : {},
    };

    await withVfsPersistentWrite(ctx.owner, async () => {
        await saveWorldInfo(ctx.owner, bookName, nextBook, { syncGate: false });
    }, { skipGate });

    const afterSnapshot = await readWorldBookMetaSnapshot(ctx.owner, bookName);
    await recordVfsMutation(ctx, {
        resourceId: `wb_meta:${encodeResourceSeg(bookName)}`,
        path: `/worldbooks/all/${bookName}/meta.json`,
        label: `Worldbook ${bookName} meta`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'worldbook',
            target: bookName,
            action: existingBook ? 'write' : 'create',
        },
        skipLedger,
    });
}

export async function listWorldBookEntryIds(owner, bookName) {
    const book = await getWorldInfo(owner, bookName, { syncGate: false });
    if (!book || !isPlainObject(book.entries)) return [];
    return Object.keys(book.entries);
}

export async function deleteWorldBookDirect(ctx, bookName, { skipLedger = false, skipGate = false } = {}) {
    const prevBook = await getWorldInfo(ctx.owner, bookName, { syncGate: false });
    if (!prevBook) {
        throw vfsError('ENOENT', `Worldbook not found: /worldbooks/all/${bookName}`);
    }
    await ctx.beforeSettingsWrite?.();
    const prevSettings = (await getSettings(ctx.owner)) || {};
    const prevGlobalSelect = readGlobalWorldSelectSlice(prevSettings);
    const prevCharLore = getCharLoreArray(prevSettings);
    const prevPowerUser = isPlainObject(prevSettings.power_user)
        ? cloneJson(prevSettings.power_user)
        : {};

    let deleteResult = null;
    await withVfsPersistentWrite(ctx.owner, async () => {
        deleteResult = await deleteWorldInfoBatch(ctx.owner, {
            names: [bookName],
            onlyIfUnbound: false,
            undoable: false,
            syncGate: false,
        });
    }, { skipGate });

    const settingsChanged = Array.isArray(deleteResult?.settingsDelta?.operations)
        && deleteResult.settingsDelta.operations.length > 0;

    if (settingsChanged) {
        const nextSettings = (await getSettings(ctx.owner)) || {};
        const nextGlobalSelect = readGlobalWorldSelectSlice(nextSettings);
        const nextCharLore = getCharLoreArray(nextSettings);
        const nextPowerUser = isPlainObject(nextSettings.power_user)
            ? cloneJson(nextSettings.power_user)
            : {};

        // Record settings binding cleanups BEFORE book meta deletion so reverse-order
        // revert recreates the worldbook first, then restores settings bindings cleanly.
        if (!jsonEqual(prevGlobalSelect, nextGlobalSelect)) {
            await recordVfsMutation(ctx, {
                resourceId: 'settings:world_info_global_select',
                path: '/settings/world_info_global_select.json',
                label: 'Global Worldbook Selection',
                kind: 'json',
                beforeSnapshot: { existed: true, kind: 'json', value: prevGlobalSelect },
                afterSnapshot: { existed: true, kind: 'json', value: nextGlobalSelect },
                skipLedger,
            });
        }
        if (!jsonEqual(prevCharLore, nextCharLore)) {
            await recordVfsMutation(ctx, {
                resourceId: 'settings:world_info_char_lore',
                path: '/settings/world_info_char_lore.json',
                label: 'Character Auxiliary Worldbooks',
                kind: 'json',
                beforeSnapshot: { existed: true, kind: 'json', value: prevCharLore },
                afterSnapshot: { existed: true, kind: 'json', value: nextCharLore },
                skipLedger,
            });
        }
        if (!jsonEqual(prevPowerUser, nextPowerUser)) {
            await recordVfsMutation(ctx, {
                resourceId: 'settings:power_user',
                path: '/settings/power_user.json',
                label: 'Power User Settings',
                kind: 'json',
                beforeSnapshot: { existed: true, kind: 'json', value: prevPowerUser },
                afterSnapshot: { existed: true, kind: 'json', value: nextPowerUser },
                skipLedger,
            });
        }
    }

    // Record entries first then meta so reverse-order revert restores meta (creating the book) before entries.
    for (const [uidKey, entryVal] of Object.entries(prevBook.entries || {})) {
        await recordVfsMutation(ctx, {
            resourceId: `wb_entry:${encodeResourceSeg(bookName)}#${uidKey}`,
            path: `/worldbooks/all/${bookName}/entries/${uidKey}.json`,
            label: `Worldbook ${bookName} #${uidKey}`,
            kind: 'json',
            beforeSnapshot: { existed: true, kind: 'json', value: cloneJson(entryVal) },
            afterSnapshot: { existed: false, kind: 'json', value: null },
            skipLedger,
        });
    }
    await recordVfsMutation(ctx, {
        resourceId: `wb_meta:${encodeResourceSeg(bookName)}`,
        path: `/worldbooks/all/${bookName}/meta.json`,
        label: `Worldbook ${bookName} meta`,
        kind: 'json',
        beforeSnapshot: { existed: true, kind: 'json', value: extractBookMeta(prevBook) },
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: { domain: 'worldbook', target: bookName, action: 'delete', ...(settingsChanged ? { settingsChanged: true } : {}) },
        skipLedger,
    });
}

export async function renameWorldBookDirect(ctx, oldName, newName, { skipLedger = false, skipGate = false } = {}) {
    if (oldName === newName) return;
    const prevBook = await getWorldInfo(ctx.owner, oldName, { syncGate: false });
    if (!prevBook) {
        throw vfsError('ENOENT', `Worldbook not found: /worldbooks/all/${oldName}`);
    }
    const existingTarget = await getWorldInfo(ctx.owner, newName, { syncGate: false });
    if (existingTarget) {
        throw vfsError('EEXIST', `Target worldbook already exists: /worldbooks/all/${newName}`);
    }

    await ctx.beforeSettingsWrite?.();
    const prevSettings = (await getSettings(ctx.owner)) || {};
    const prevGlobalSelect = readGlobalWorldSelectSlice(prevSettings);
    const prevCharLore = getCharLoreArray(prevSettings);
    const prevPowerUser = isPlainObject(prevSettings.power_user)
        ? cloneJson(prevSettings.power_user)
        : {};

    // Snapshot potentially bound character cards prior to atomic rename so TurnLedger can revert bindings.
    const oldLower = oldName.toLowerCase();
    const beforeCardsByAvatar = new Map();
    const allChars = await getCharactersSnapshot(ctx.owner, { shallow: false });
    for (const ch of allChars) {
        const av = String(ch?.avatar || '').trim();
        if (!av) continue;
        const primary = String(ch?.data?.extensions?.world || '').trim().toLowerCase();
        const dedicated = Array.isArray(ch?.data?.extensions?.luker?.dedicated_personas)
            ? ch.data.extensions.luker.dedicated_personas
            : [];
        const hasDedicated = dedicated.some(p => String(p?.lorebook || '').trim().toLowerCase() === oldLower);
        if (primary === oldLower || hasDedicated) {
            const snap = await readCharacterCardSnapshot(ctx.owner, av);
            if (snap.existed) beforeCardsByAvatar.set(av, snap);
        }
    }

    let result;
    await withVfsPersistentWrite(ctx.owner, async () => {
        result = await renameWorldInfo(ctx.owner, {
            oldName,
            newName,
            updateBoundCharacters: true,
            syncGate: false,
        });
    }, { skipGate });

    const savedNewBook = (await getWorldInfo(ctx.owner, newName, { syncGate: false })) || prevBook;
    const settingsChanged = Array.isArray(result?.settingsDelta?.operations)
        && result.settingsDelta.operations.length > 0;

    // Record old entries deleted -> old meta deleted -> new meta created -> new entries created -> updated cards & settings.
    for (const [uidKey, entryVal] of Object.entries(prevBook.entries || {})) {
        await recordVfsMutation(ctx, {
            resourceId: `wb_entry:${encodeResourceSeg(oldName)}#${uidKey}`,
            path: `/worldbooks/all/${oldName}/entries/${uidKey}.json`,
            label: `Worldbook ${oldName} #${uidKey}`,
            kind: 'json',
            beforeSnapshot: { existed: true, kind: 'json', value: cloneJson(entryVal) },
            afterSnapshot: { existed: false, kind: 'json', value: null },
            skipLedger,
        });
    }
    await recordVfsMutation(ctx, {
        resourceId: `wb_meta:${encodeResourceSeg(oldName)}`,
        path: `/worldbooks/all/${oldName}/meta.json`,
        label: `Worldbook ${oldName} meta`,
        kind: 'json',
        beforeSnapshot: { existed: true, kind: 'json', value: extractBookMeta(prevBook) },
        afterSnapshot: { existed: false, kind: 'json', value: null },
        skipLedger,
    });
    await recordVfsMutation(ctx, {
        resourceId: `wb_meta:${encodeResourceSeg(newName)}`,
        path: `/worldbooks/all/${newName}/meta.json`,
        label: `Worldbook ${newName} meta`,
        kind: 'json',
        beforeSnapshot: { existed: false, kind: 'json', value: null },
        afterSnapshot: { existed: true, kind: 'json', value: extractBookMeta(savedNewBook) },
        event: {
            domain: 'worldbook',
            target: { name: oldName, newName },
            action: 'rename',
            ...(settingsChanged ? { settingsChanged: true } : {}),
        },
        skipLedger,
    });
    for (const [uidKey, entryVal] of Object.entries(savedNewBook.entries || {})) {
        await recordVfsMutation(ctx, {
            resourceId: `wb_entry:${encodeResourceSeg(newName)}#${uidKey}`,
            path: `/worldbooks/all/${newName}/entries/${uidKey}.json`,
            label: `Worldbook ${newName} #${uidKey}`,
            kind: 'json',
            beforeSnapshot: { existed: false, kind: 'json', value: null },
            afterSnapshot: { existed: true, kind: 'json', value: cloneJson(entryVal) },
            skipLedger,
        });
    }

    const updatedAvatars = Array.isArray(result?.updatedAvatars) ? result.updatedAvatars : [];
    for (const av of updatedAvatars) {
        const beforeSnap = beforeCardsByAvatar.get(av);
        const afterSnap = await readCharacterCardSnapshot(ctx.owner, av);
        if (beforeSnap && afterSnap.existed) {
            await recordVfsMutation(ctx, {
                resourceId: `card:${encodeResourceSeg(av)}`,
                path: `/character/by-avatar/${av}/card.json`,
                label: `Character ${av}`,
                kind: 'json',
                beforeSnapshot: beforeSnap,
                afterSnapshot: afterSnap,
                event: { domain: 'character', target: av, action: 'write' },
                skipLedger,
            });
        } else if (typeof ctx.onMutated === 'function') {
            await ctx.onMutated({ domain: 'character', target: av, action: 'write' });
        }
    }

    if (settingsChanged) {
        const nextSettings = (await getSettings(ctx.owner)) || {};
        const nextGlobalSelect = readGlobalWorldSelectSlice(nextSettings);
        const nextCharLore = getCharLoreArray(nextSettings);
        const nextPowerUser = isPlainObject(nextSettings.power_user)
            ? cloneJson(nextSettings.power_user)
            : {};

        if (!jsonEqual(prevGlobalSelect, nextGlobalSelect)) {
            await recordVfsMutation(ctx, {
                resourceId: 'settings:world_info_global_select',
                path: '/settings/world_info_global_select.json',
                label: 'Global Worldbook Selection',
                kind: 'json',
                beforeSnapshot: { existed: true, kind: 'json', value: prevGlobalSelect },
                afterSnapshot: { existed: true, kind: 'json', value: nextGlobalSelect },
                skipLedger,
            });
        }
        if (!jsonEqual(prevCharLore, nextCharLore)) {
            await recordVfsMutation(ctx, {
                resourceId: 'settings:world_info_char_lore',
                path: '/settings/world_info_char_lore.json',
                label: 'Character Auxiliary Worldbooks',
                kind: 'json',
                beforeSnapshot: { existed: true, kind: 'json', value: prevCharLore },
                afterSnapshot: { existed: true, kind: 'json', value: nextCharLore },
                skipLedger,
            });
        }
        if (!jsonEqual(prevPowerUser, nextPowerUser)) {
            await recordVfsMutation(ctx, {
                resourceId: 'settings:power_user',
                path: '/settings/power_user.json',
                label: 'Power User Settings',
                kind: 'json',
                beforeSnapshot: { existed: true, kind: 'json', value: prevPowerUser },
                afterSnapshot: { existed: true, kind: 'json', value: nextPowerUser },
                skipLedger,
            });
        }
    }
}

async function writeWholeWorldBook(ctx, bookName, rawBook) {
    const fullPath = `/worldbooks/all/${bookName}/book.json`;
    const prevBook = await getWorldInfo(ctx.owner, bookName, { syncGate: false });
    const prevMeta = prevBook ? extractBookMeta(prevBook) : null;
    const prevEntries = isPlainObject(prevBook?.entries) ? prevBook.entries : {};
    const normalizedNext = normalizeWholeWorldBook(rawBook, fullPath, prevEntries);

    await withVfsPersistentWrite(ctx.owner, async () => {
        await saveWorldInfo(ctx.owner, bookName, normalizedNext, { syncGate: false });
    });

    const savedBook = (await getWorldInfo(ctx.owner, bookName, { syncGate: false })) || normalizedNext;
    const nextMeta = extractBookMeta(savedBook);
    const nextEntries = isPlainObject(savedBook.entries) ? savedBook.entries : {};

    // Record wb_meta first so on book creation, reverse-order revert deletes entries first then deletes the whole book.
    if (!prevBook || !jsonEqual(prevMeta, nextMeta)) {
        await recordVfsMutation(ctx, {
            resourceId: `wb_meta:${encodeResourceSeg(bookName)}`,
            path: `/worldbooks/all/${bookName}/meta.json`,
            label: `Worldbook ${bookName} meta`,
            kind: 'json',
            beforeSnapshot: prevBook
                ? { existed: true, kind: 'json', value: prevMeta }
                : { existed: false, kind: 'json', value: null },
            afterSnapshot: { existed: true, kind: 'json', value: nextMeta },
        });
    }

    const allUids = new Set([...Object.keys(prevEntries), ...Object.keys(nextEntries)]);
    for (const uidKey of [...allUids].sort((a, b) => Number(a) - Number(b))) {
        const hadPrev = Object.prototype.hasOwnProperty.call(prevEntries, uidKey);
        const hasNext = Object.prototype.hasOwnProperty.call(nextEntries, uidKey);
        const beforeVal = hadPrev ? cloneJson(prevEntries[uidKey]) : null;
        const afterVal = hasNext ? cloneJson(nextEntries[uidKey]) : null;
        if (hadPrev && hasNext && jsonEqual(beforeVal, afterVal)) {
            continue;
        }
        await recordVfsMutation(ctx, {
            resourceId: `wb_entry:${encodeResourceSeg(bookName)}#${uidKey}`,
            path: `/worldbooks/all/${bookName}/entries/${uidKey}.json`,
            label: `Worldbook ${bookName} #${uidKey}`,
            kind: 'json',
            beforeSnapshot: hadPrev
                ? { existed: true, kind: 'json', value: beforeVal }
                : { existed: false, kind: 'json', value: null },
            afterSnapshot: hasNext
                ? { existed: true, kind: 'json', value: afterVal }
                : { existed: false, kind: 'json', value: null },
        });
    }

    if (typeof ctx.onMutated === 'function') {
        await ctx.onMutated({
            domain: 'worldbook',
            target: bookName,
            action: prevBook ? 'write' : 'create',
        });
    }
}

export function createWorldbookMount(ctx) {
    return {
        async lstat(segs) {
            if (segs.length === 0) return makeDirStat();
            if (segs.length === 1 && segs[0] === 'bound.json') {
                const bound = await resolveBoundWorldBooksCached(ctx);
                return makeFileStat(Buffer.byteLength(formatJson(bound), 'utf8'));
            }
            if (segs[0] === 'bound') {
                if (segs.length === 1) return makeDirStat();
                if (segs.length === 2) {
                    const bound = await resolveBoundWorldBooksCached(ctx);
                    if (!bound.ordered.includes(segs[1])) {
                        throw vfsError('ENOENT', `Bound worldbook not found: /worldbooks/bound/${segs[1]}`);
                    }
                    return makeSymlinkStat(`../all/${segs[1]}`);
                }
                throw vfsError('ENOENT', `Not found: /worldbooks/${segs.join('/')}`);
            }
            if (segs[0] === 'all') {
                if (segs.length === 1) return makeDirStat();
                const bookName = segs[1];
                const book = await getWorldInfoCached(ctx, bookName);
                if (!book) throw vfsError('ENOENT', `Worldbook not found: /worldbooks/all/${bookName}`);
                if (segs.length === 2) return makeDirStat();
                if (segs.length === 3 && segs[2] === 'book.json') {
                    return makeFileStat(Buffer.byteLength(formatJson(book), 'utf8'));
                }
                if (segs.length === 3 && segs[2] === 'meta.json') {
                    return makeFileStat(Buffer.byteLength(formatJson(extractBookMeta(book)), 'utf8'));
                }
                if (segs.length === 3 && segs[2] === 'entries') {
                    return makeDirStat();
                }
                if (segs.length === 4 && segs[2] === 'entries') {
                    const stem = stripJsonSuffix(segs[3]);
                    if (!stem || !Object.prototype.hasOwnProperty.call(book.entries || {}, stem)) {
                        throw vfsError('ENOENT', `Not found: /worldbooks/${segs.join('/')}`);
                    }
                    return makeFileStat(Buffer.byteLength(formatJson(book.entries[stem]), 'utf8'));
                }
            }
            throw vfsError('ENOENT', `Not found: /worldbooks/${segs.join('/')}`);
        },

        async readlink(segs) {
            if (segs.length === 2 && segs[0] === 'bound') {
                const bound = await resolveBoundWorldBooksCached(ctx);
                if (!bound.ordered.includes(segs[1])) {
                    throw vfsError('ENOENT', `Bound worldbook not found: /worldbooks/bound/${segs[1]}`);
                }
                return `../all/${segs[1]}`;
            }
            throw vfsError('EINVAL', `Not a symlink: /worldbooks/${segs.join('/')}`);
        },

        async readdir(segs) {
            if (segs.length === 0) {
                return [
                    makeDirent('bound.json', 'file'),
                    makeDirent('bound', 'directory'),
                    makeDirent('all', 'directory'),
                ];
            }
            if (segs.length === 1 && segs[0] === 'bound') {
                const bound = await resolveBoundWorldBooksCached(ctx);
                return bound.ordered.map(name => makeDirent(name, 'symlink'));
            }
            if (segs[0] === 'all') {
                if (segs.length === 1) {
                    const names = await listWorldInfoCached(ctx);
                    return [...names].sort((a, b) => a.localeCompare(b)).map(name => makeDirent(name, 'directory'));
                }
                const bookName = segs[1];
                const book = await getWorldInfoCached(ctx, bookName);
                if (!book) throw vfsError('ENOENT', `Worldbook not found: /worldbooks/all/${bookName}`);
                if (segs.length === 2) {
                    return [
                        makeDirent('book.json', 'file'),
                        makeDirent('meta.json', 'file'),
                        makeDirent('entries', 'directory'),
                    ];
                }
                if (segs.length === 3 && segs[2] === 'entries') {
                    const keys = Object.keys(book.entries || {}).sort((a, b) => Number(a) - Number(b));
                    return keys.map(uid => makeDirent(`${uid}.json`, 'file'));
                }
            }
            throw vfsError('ENOTDIR', `Not a directory: /worldbooks/${segs.join('/')}`);
        },

        async readFile(segs) {
            if (segs.length === 1 && segs[0] === 'bound.json') {
                const bound = await resolveBoundWorldBooksCached(ctx);
                return formatJson(bound);
            }
            if (segs[0] === 'all' && segs.length >= 3) {
                const bookName = segs[1];
                const book = await getWorldInfoCached(ctx, bookName);
                if (!book) throw vfsError('ENOENT', `Worldbook not found: /worldbooks/all/${bookName}`);
                if (segs.length === 3 && segs[2] === 'book.json') {
                    return formatJson(book);
                }
                if (segs.length === 3 && segs[2] === 'meta.json') {
                    return formatJson(extractBookMeta(book));
                }
                if (segs.length === 4 && segs[2] === 'entries') {
                    const stem = stripJsonSuffix(segs[3]);
                    if (!stem || !Object.prototype.hasOwnProperty.call(book.entries || {}, stem)) {
                        throw vfsError('ENOENT', `Entry not found: /worldbooks/${segs.join('/')}`);
                    }
                    return formatJson(book.entries[stem]);
                }
            }
            throw vfsError('ENOENT', `File not found: /worldbooks/${segs.join('/')}`);
        },

        async writeFile(segs, content) {
            const fullPath = `/worldbooks/${segs.join('/')}`;
            if (segs[0] === 'bound.json' || segs[0] === 'bound') {
                throw vfsError('EROFS', `Read-only worldbook view: ${fullPath}`);
            }
            if (segs[0] === 'all' && segs.length === 3 && segs[2] === 'book.json') {
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writeWholeWorldBook(ctx, segs[1], parsed);
                return;
            }
            if (segs[0] === 'all' && segs.length === 3 && segs[2] === 'meta.json') {
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writeWorldBookMetaDirect(ctx, segs[1], parsed);
                return;
            }
            if (segs[0] === 'all' && segs.length === 4 && segs[2] === 'entries') {
                const bookName = segs[1];
                const stem = stripJsonSuffix(segs[3]);
                if (!stem) throw vfsError('EINVAL', `Worldbook entry filename must end in .json: ${fullPath}`);
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                let uid;
                const isNew = stem === 'new';
                if (isNew) {
                    const existing = await getWorldInfo(ctx.owner, bookName, { syncGate: false });
                    uid = nextEntryUid(existing?.entries);
                } else {
                    const parsedUid = Number(stem);
                    if (!Number.isInteger(parsedUid) || parsedUid < 0 || String(parsedUid) !== stem) {
                        throw vfsError('EINVAL', `Invalid worldbook entry uid "${stem}": expected non-negative integer or "new"`);
                    }
                    uid = parsedUid;
                }
                await writeWorldBookEntryDirect(ctx, bookName, uid, parsed);
                if (isNew) {
                    return {
                        canonicalPath: `/worldbooks/all/${bookName}/entries/${uid}.json`,
                        uid,
                    };
                }
                return;
            }
            throw vfsError('EROFS', `Cannot write to ${fullPath}`);
        },

        assertCanRemoveFile(segs) {
            const fullPath = `/worldbooks/${segs.join('/')}`;
            if (segs[0] === 'all' && segs.length === 4 && segs[2] === 'entries') {
                const stem = stripJsonSuffix(segs[3]);
                const uid = Number(stem);
                if (stem && Number.isInteger(uid) && uid >= 0) return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async rm(segs, options = {}) {
            const fullPath = `/worldbooks/${segs.join('/')}`;
            if (segs[0] === 'all' && segs.length === 4 && segs[2] === 'entries') {
                const stem = stripJsonSuffix(segs[3]);
                if (!stem) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                const uid = Number(stem);
                if (!Number.isInteger(uid) || uid < 0) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                await deleteWorldBookEntryDirect(ctx, segs[1], uid);
                return;
            }
            if (segs[0] === 'all' && segs.length === 2) {
                if (!options.recursive) {
                    throw vfsError('EISDIR', `Cannot remove worldbook directory without recursive flag: ${fullPath}`);
                }
                try {
                    await deleteWorldBookDirect(ctx, segs[1]);
                } catch (err) {
                    if (options.force && err?.code === 'ENOENT') return;
                    throw err;
                }
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async mv(srcSegs, dstSegs) {
            if (srcSegs.length === 2 && dstSegs.length === 2
                && srcSegs[0] === 'all' && dstSegs[0] === 'all') {
                await renameWorldBookDirect(ctx, srcSegs[1], dstSegs[1]);
                return true;
            }
            return false;
        },
    };
}
