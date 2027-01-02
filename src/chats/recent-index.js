import path from 'node:path';

import { UnreadableResourceError } from '../storage/errors.js';
import { getChatRepo, getGroupRepo } from '../storage/index.js';
import { stripJsonlExt } from '../storage/name-validation.js';
import { registerSyncHooks } from '../sync/pipeline/sync-hooks.js';
import { formatBytes } from '../util.js';
import { normalizeChatTimestampMs, normalizeRecentChatSortTime } from './transforms.js';

/**
 * @typedef {{ chats: string, groupChats: string }} ChatOwnerDirectories
 */

/**
 * @typedef {{ handle: string, directories: ChatOwnerDirectories }} ChatOwner
 */

/**
 * @typedef {{ filePath: string, avatar?: string, group?: string }} RecentChatDescriptor
 */

/**
 * @typedef {{ entries: Map<string, object>|null, buildPromise: Promise<Map<string, object>>|null }} RecentChatIndexState
 */

/** @type {Map<string, RecentChatIndexState>} */
const recentChatIndexCache = new Map();

function getRecentChatIndexKey(owner) {
    const handle = String(owner?.handle || '').trim();
    const chatsDirectory = String(owner?.directories?.chats || '');
    const groupChatsDirectory = String(owner?.directories?.groupChats || '');
    return `${handle}::${chatsDirectory}::${groupChatsDirectory}`;
}

function getOrCreateRecentChatIndexState(owner) {
    const key = getRecentChatIndexKey(owner);
    let state = recentChatIndexCache.get(key);
    if (!state) {
        state = { entries: null, buildPromise: null };
        recentChatIndexCache.set(key, state);
    }
    return state;
}

async function getReadyRecentChatIndexState(owner) {
    const key = getRecentChatIndexKey(owner);
    const state = recentChatIndexCache.get(key);
    if (!state) {
        return null;
    }

    if (state.buildPromise) {
        await state.buildPromise;
    }

    return state.entries ? state : null;
}

function buildRecentChatIndexRecord(name, info, descriptor, groupTag) {
    const lastMessage = info.lastMessage;
    const updatedAtMs = normalizeChatTimestampMs(info.updatedAt);
    const last_mes = lastMessage?.send_date || new Date(updatedAtMs).toISOString();
    return {
        file_id: name,
        file_name: `${name}.jsonl`,
        file_size: formatBytes(info.byteSize),
        chat_items: info.messageCount,
        is_empty: info.messageCount === 0,
        mes: lastMessage?.mes || '[The chat is empty]',
        last_mes,
        sort_time: normalizeRecentChatSortTime(last_mes, updatedAtMs),
        ...(descriptor.avatar ? { avatar: descriptor.avatar } : {}),
        ...(groupTag ? { group: groupTag } : {}),
    };
}

/**
 * Builds the list of chat descriptors eligible for the recent-chat index.
 * @param {ChatOwnerDirectories} directories
 * @param {string} handle
 * @returns {Promise<RecentChatDescriptor[]>}
 */
async function listRecentChatDescriptors(directories, handle) {
    /** @type {RecentChatDescriptor[]} */
    const allChatFiles = [];

    const repo = getChatRepo();
    const entries = await repo.listAll(handle, { orderBy: 'updatedAt' });
    for (const entry of entries) {
        if (entry.key.isGroup) {
            allChatFiles.push({
                group: String(entry.key.groupId || entry.key.name),
                filePath: path.join(String(directories?.groupChats || ''), `${entry.key.name}.jsonl`),
            });
        } else if (entry.key.charDir) {
            allChatFiles.push({
                avatar: `${entry.key.charDir}.png`,
                filePath: path.join(String(directories?.chats || ''), entry.key.charDir, `${entry.key.name}.jsonl`),
            });
        }
    }

    return allChatFiles;
}

// A single build visits chats sequentially. Resume the group scan on a miss so
// we retain the first matching owner without reading unrelated later groups.
function createGroupIdResolver(handle) {
    const owners = new Map();
    let refs;
    let next = 0;

    return async function resolveGroupId(chatId) {
        const name = stripJsonlExt(String(chatId ?? '').trim());
        if (!name) return '';

        const groupRepo = getGroupRepo();
        refs ??= await groupRepo.list(handle);
        while (!owners.has(name) && next < refs.length) {
            const id = refs[next++]?.key?.id;
            if (!id) continue;
            const group = await groupRepo.get(handle, id);
            if (!group) continue;

            const owner = String(group.id || id);
            const chats = Array.isArray(group.chats) ? group.chats : [];
            for (const chat of [...chats, group.chat_id]) {
                const key = stripJsonlExt(String(chat ?? '').trim());
                if (key && !owners.has(key)) owners.set(key, owner);
            }
        }
        return owners.get(name) || '';
    };
}

async function buildRecentChatIndexEntries(owner) {
    const handle = String(owner?.handle || '').trim();
    const directories = owner?.directories || {};
    const descriptors = await listRecentChatDescriptors(directories, handle);
    const resolveGroupId = createGroupIdResolver(handle);
    const entries = new Map();

    const repo = getChatRepo();
    for (const descriptor of descriptors) {
        const parsed = path.parse(descriptor.filePath);
        const isGroup = !!descriptor.group;
        const charDir = isGroup ? '' : path.basename(parsed.dir);
        const name = parsed.name;
        let info;
        try {
            info = await repo.getInfo(handle, charDir, name, {
                isGroup,
                groupId: isGroup ? (descriptor.group || name) : undefined,
            });
        } catch (error) {
            if (!(error instanceof UnreadableResourceError)) {
                throw error;
            }
            console.warn(`buildRecentChatIndexEntries: skipping unreadable chat ${charDir || ''}/${name}`, error.message);
            continue;
        }
        if (!info) continue;
        const groupTag = isGroup
            ? (await resolveGroupId(name)) || descriptor.group
            : '';
        entries.set(
            path.resolve(descriptor.filePath),
            buildRecentChatIndexRecord(name, info, descriptor, groupTag),
        );
    }

    return entries;
}

/**
 * Returns the cached recent-chat index for `owner`, building it on first access
 * and deduplicating concurrent builds.
 * @param {ChatOwner} owner
 * @returns {Promise<Map<string, object>>}
 */
export async function ensureRecentChatIndex(owner) {
    const state = getOrCreateRecentChatIndexState(owner);
    if (state.entries) {
        return state.entries;
    }

    if (!state.buildPromise) {
        state.buildPromise = buildRecentChatIndexEntries(owner)
            .then((entries) => {
                state.entries = entries;
                return entries;
            })
            .finally(() => {
                state.buildPromise = null;
            });
    }

    return await state.buildPromise;
}

/**
 * Looks up a single entry in an already-ready recent-chat index without
 * triggering a cold build.
 * @param {ChatOwner} owner
 * @param {string} filePath
 * @returns {Promise<object | null>}
 */
export async function getReadyRecentChatIndexEntry(owner, filePath) {
    const state = await getReadyRecentChatIndexState(owner);
    return state?.entries?.get(path.resolve(String(filePath || ''))) || null;
}

function inferRecentChatDescriptor(directories, filePath, overrides = {}) {
    const resolvedFilePath = path.resolve(String(filePath || ''));
    if (!resolvedFilePath) {
        return null;
    }

    if (overrides.avatar) {
        return { filePath: resolvedFilePath, avatar: String(overrides.avatar) };
    }

    if (overrides.group) {
        return { filePath: resolvedFilePath, group: String(overrides.group) };
    }

    const chatsDirectory = path.resolve(String(directories?.chats || ''));
    const relativeChatPath = path.relative(chatsDirectory, resolvedFilePath);
    if (relativeChatPath && !relativeChatPath.startsWith('..') && !path.isAbsolute(relativeChatPath)) {
        const segments = relativeChatPath.split(path.sep).filter(Boolean);
        if (segments.length >= 2) {
            return { filePath: resolvedFilePath, avatar: `${segments[0]}.png` };
        }
        return { filePath: resolvedFilePath };
    }

    return { filePath: resolvedFilePath };
}

async function buildRecentChatDescriptor(owner, filePath, overrides = {}) {
    const resolvedFilePath = path.resolve(String(filePath || ''));
    const directories = owner?.directories || {};
    const descriptor = inferRecentChatDescriptor(directories, resolvedFilePath, overrides);
    if (!descriptor) {
        return null;
    }

    const groupChatsDirectory = path.resolve(String(directories.groupChats || ''));
    const relativeGroupPath = path.relative(groupChatsDirectory, resolvedFilePath);
    const isGroupChatFile = relativeGroupPath && !relativeGroupPath.startsWith('..') && !path.isAbsolute(relativeGroupPath);

    if (!isGroupChatFile || descriptor.group) {
        return descriptor;
    }

    const state = await getReadyRecentChatIndexState(owner);
    const cachedEntry = state?.entries?.get(resolvedFilePath);
    if (cachedEntry?.group) {
        return { ...descriptor, group: String(cachedEntry.group) };
    }

    const chatId = path.parse(path.basename(resolvedFilePath)).name;
    const resolveGroupId = createGroupIdResolver(String(owner?.handle || '').trim());
    const groupId = await resolveGroupId(chatId);
    return groupId ? { ...descriptor, group: groupId } : descriptor;
}

/**
 * Incrementally updates or removes a single entry in a warm recent-chat index.
 * @param {ChatOwner} owner
 * @param {string} filePath
 * @param {{ avatar?: string, group?: string }} [overrides]
 * @returns {Promise<void>}
 */
export async function refreshRecentChatIndexEntry(owner, filePath, overrides = {}) {
    const state = await getReadyRecentChatIndexState(owner);
    if (!state?.entries) {
        return;
    }

    const descriptor = await buildRecentChatDescriptor(owner, filePath, overrides);
    if (!descriptor?.filePath) {
        state.entries.delete(path.resolve(String(filePath || '')));
        return;
    }

    const handle = String(owner?.handle || '').trim();
    const parsed = path.parse(descriptor.filePath);
    const isGroup = !!descriptor.group;
    const charDir = isGroup ? '' : path.basename(parsed.dir);
    const name = parsed.name;
    let info;
    try {
        info = await getChatRepo().getInfo(handle, charDir, name, {
            isGroup,
            groupId: isGroup ? name : undefined,
        });
    } catch (error) {
        if (!(error instanceof UnreadableResourceError)) {
            throw error;
        }
        console.warn(`refreshRecentChatIndexEntry: skipping unreadable chat ${charDir || ''}/${name}`, error.message);
        state.entries.delete(path.resolve(descriptor.filePath));
        return;
    }

    if (!info) {
        state.entries.delete(path.resolve(descriptor.filePath));
        return;
    }

    const entry = buildRecentChatIndexRecord(name, info, descriptor, descriptor.group || '');
    state.entries.set(path.resolve(descriptor.filePath), entry);
}

/**
 * Removes a single entry from a warm recent-chat index.
 * @param {ChatOwner} owner
 * @param {string} filePath
 * @returns {Promise<void>}
 */
export async function deleteRecentChatIndexEntry(owner, filePath) {
    const state = await getReadyRecentChatIndexState(owner);
    if (!state?.entries) {
        return;
    }

    state.entries.delete(path.resolve(String(filePath || '')));
}

/**
 * Forces the next `ensureRecentChatIndex(owner)` call to rebuild from storage.
 * @param {ChatOwner} owner
 * @returns {Promise<void>}
 */
export async function invalidateRecentChatIndex(owner) {
    const state = await getReadyRecentChatIndexState(owner);
    if (state) {
        state.entries = null;
    }
}

/**
 * Removes every cached recent-chat index entry belonging to `handle`.
 * @param {string} handle
 */
export function deleteRecentChatIndexForHandle(handle) {
    const normalized = String(handle || '').trim();
    if (!normalized) {
        return;
    }
    const prefix = `${normalized}::`;
    for (const key of recentChatIndexCache.keys()) {
        if (key.startsWith(prefix)) {
            recentChatIndexCache.delete(key);
        }
    }
}

/**
 * Drops every recent-chat index entry whose file lives under `directoryPath`.
 * @param {ChatOwner} owner
 * @param {string} directoryPath Absolute path of the removed chats directory.
 * @returns {Promise<void>}
 */
export async function deleteRecentChatIndexEntriesUnderDirectory(owner, directoryPath) {
    const state = await getReadyRecentChatIndexState(owner);
    if (!state?.entries) {
        return;
    }

    const normalized = path.resolve(String(directoryPath || ''));
    if (!normalized) {
        return;
    }

    for (const key of state.entries.keys()) {
        if (isPathUnderDirectory(key, normalized)) {
            state.entries.delete(key);
        }
    }
}

/**
 * Returns true if `candidatePath` is the directory itself or any descendant of it.
 * Uses `path.sep` boundary so `/chats/Alice` does not match `/chats/Alice1/...`.
 * Both inputs are expected to be already normalized via `path.resolve`.
 * @param {string} candidatePath
 * @param {string} directoryPath
 * @returns {boolean}
 */
export function isPathUnderDirectory(candidatePath, directoryPath) {
    if (!candidatePath || !directoryPath) {
        return false;
    }
    if (candidatePath === directoryPath) {
        return true;
    }
    const prefix = directoryPath.endsWith(path.sep) ? directoryPath : directoryPath + path.sep;
    return candidatePath.startsWith(prefix);
}

function directoryRelativePrefix(root, targetDir, fallback) {
    if (typeof root === 'string' && typeof targetDir === 'string') {
        const rel = path.relative(root, targetDir).split(path.sep).join('/');
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
            return rel.endsWith('/') ? rel : `${rel}/`;
        }
    }
    return fallback;
}

function isRecentChatSyncPath(relPath, owner) {
    if (typeof relPath !== 'string' || !relPath) {
        return false;
    }
    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const root = owner?.directories?.root ?? owner?.userRoot;
    const dirs = owner?.directories;
    const prefixes = [
        directoryRelativePrefix(root, dirs?.chats, 'chats/'),
        directoryRelativePrefix(root, dirs?.groupChats, 'group chats/'),
        directoryRelativePrefix(root, dirs?.groups, 'groups/'),
        directoryRelativePrefix(root, dirs?.characters, 'characters/'),
    ];
    return prefixes.some((prefix) => normalized.startsWith(prefix));
}

/** @type {(() => void) | null} */
let registeredRecentChatSyncHookUnregister = null;

/**
 * Registers an idempotent `afterReconcile` sync hook that invalidates the
 * in-memory recent-chat index whenever sync modifies chats, groups, or
 * characters for a user.
 * @returns {() => void} Unregister function
 */
function registerRecentChatIndexSyncHooks() {
    if (registeredRecentChatSyncHookUnregister) {
        return registeredRecentChatSyncHookUnregister;
    }
    const unregister = registerSyncHooks({
        afterReconcile: (owner, report) => {
            if (!owner?.handle || !report) {
                return;
            }
            const touched = [
                ...(Array.isArray(report.written) ? report.written : []),
                ...(Array.isArray(report.deleted) ? report.deleted : []),
            ];
            if (touched.some((relPath) => isRecentChatSyncPath(relPath, owner))) {
                return invalidateRecentChatIndex(owner);
            }
        },
    });
    registeredRecentChatSyncHookUnregister = () => {
        unregister();
        registeredRecentChatSyncHookUnregister = null;
    };
    return registeredRecentChatSyncHookUnregister;
}

registerRecentChatIndexSyncHooks();
