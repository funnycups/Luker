import fs from 'node:fs';
import path from 'node:path';

import { getChatRepo, getGroupRepo, getStorageEngine } from '../storage/index.js';
import { UnreadableResourceError } from '../storage/errors.js';
import { stripJsonlExt } from '../storage/name-validation.js';
import { formatBytes, isPathUnderParent } from '../util.js';
import { hasUnsafePathToken, resolveCharDirectory, resolveChatTarget, resolveHandle } from './common.js';
import { ChatValidationError } from './errors.js';
import { formatChatExport } from './importers.js';
import { canRetryJsonlInJs, getNativeJsonEngine, isNativeJsonlFormatErrorCode } from './jsonl-native.js';
import { ensureRecentChatIndex } from './recent-index.js';
import {
    getMatchPreview,
    getPreviewMessage,
    getRecentChatSortTime,
    normalizeChatTimestampMs,
    normalizeRecentChatSortTime,
} from './transforms.js';

/**
 * Reads a full chat document from the repository. Propagates UnreadableResourceError untouched.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @returns {Promise<{ header: object, body: object[], integrity: string, updatedAt: number, createdAt: number } | null>}
 */
export async function getChat(owner, target) {
    const resolved = resolveChatTarget(owner, target);
    const chat = await getChatRepo().get(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
    if (!chat) {
        return null;
    }
    return {
        header: chat.header,
        body: chat.body,
        integrity: chat.integrity,
        updatedAt: normalizeChatTimestampMs(chat.updatedAt),
        createdAt: normalizeChatTimestampMs(chat.createdAt),
    };
}

/**
 * Reads lightweight summary metadata for a character or group chat.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @returns {Promise<import('./transforms.js').ChatInfo | null>}
 */
export async function getChatSummary(owner, target) {
    const resolved = resolveChatTarget(owner, target);
    const info = await getChatRepo().getInfo(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
    if (info == null) {
        return null;
    }
    const lastMessage = info.lastMessage;
    const updatedAtMs = normalizeChatTimestampMs(info.updatedAt);
    const last_mes = lastMessage?.send_date || new Date(updatedAtMs).toISOString();
    return {
        file_id: resolved.name,
        file_name: `${resolved.name}.jsonl`,
        file_size: formatBytes(info.byteSize),
        chat_items: info.messageCount,
        is_empty: info.messageCount === 0,
        mes: lastMessage?.mes || '[The chat is empty]',
        last_mes,
        sort_time: normalizeRecentChatSortTime(last_mes, updatedAtMs),
    };
}

/**
 * Searches chats scoped to a character directory, a parent group id, or all chats for the user.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ query?: string, charDir?: string, groupId?: string, all?: boolean, max?: number }} options
 * @returns {Promise<Array<{ file_name: string, file_size: string, message_count: number, is_empty: boolean, last_mes: string, preview_message: string, match_message?: string, avatar?: string, group?: string }>>}
 */
export async function searchChats(owner, { query, charDir, groupId, all = false, max } = {}) {
    const handle = resolveHandle(owner);
    const repo = getChatRepo();
    const searchAll = Boolean(all);

    /** @type {Array<{ entry: object, avatar?: string, group?: string }>} */
    let candidates = [];
    if (searchAll) {
        const groupRepo = getGroupRepo();
        const [allEntries, groupRefs] = await Promise.all([
            repo.listAll(handle, { orderBy: 'updatedAt' }),
            groupRepo.list(handle),
        ]);

        const groupIdByChatName = new Map();
        for (const ref of groupRefs) {
            const gid = ref?.key?.id;
            if (!gid) {
                continue;
            }
            const groupDoc = await groupRepo.get(handle, gid);
            if (!groupDoc || !Array.isArray(groupDoc.chats)) {
                continue;
            }
            const resolvedGroupId = String(groupDoc.id || gid);
            for (const chatId of groupDoc.chats) {
                const normalizedChat = stripJsonlExt(String(chatId ?? '').trim());
                if (normalizedChat && !groupIdByChatName.has(normalizedChat)) {
                    groupIdByChatName.set(normalizedChat, resolvedGroupId);
                }
            }
        }

        const sortedEntries = [...allEntries].sort(
            (a, b) => normalizeChatTimestampMs(b.updatedAt) - normalizeChatTimestampMs(a.updatedAt),
        );
        for (const entry of sortedEntries) {
            if (entry.key.isGroup) {
                const ownerGroupId = groupIdByChatName.get(String(entry.key.name));
                if (!ownerGroupId) {
                    continue;
                }
                candidates.push({ entry, group: ownerGroupId });
            } else if (entry.key.charDir) {
                candidates.push({ entry, avatar: `${entry.key.charDir}.png` });
            } else {
                candidates.push({ entry });
            }
        }
    } else if (groupId) {
        const safeGroupId = String(groupId).trim();
        if (!safeGroupId || hasUnsafePathToken(safeGroupId)) {
            throw new ChatValidationError('invalid_target', 400);
        }
        const group = await getGroupRepo().get(handle, safeGroupId);
        const groupChatIds = new Set(Array.isArray(group?.chats) ? group.chats.map(stripJsonlExt).filter(Boolean) : []);
        if (groupChatIds.size > 0) {
            const allGroupChats = await repo.listAllGroupChats(handle, { orderBy: 'updatedAt' });
            candidates = allGroupChats
                .filter(entry => groupChatIds.has(String(entry.key.name)))
                .map(entry => ({ entry }));
        }
    } else if (charDir !== undefined && charDir !== null && String(charDir).trim() !== '') {
        const safeCharDir = resolveCharDirectory(charDir, null);
        if (owner?.directories?.chats && !isPathUnderParent(owner.directories.chats, path.join(owner.directories.chats, safeCharDir))) {
            throw new ChatValidationError('invalid_target', 400);
        }
        const entries = await repo.listForCharacter(handle, safeCharDir, { orderBy: 'updatedAt' });
        candidates = entries.map(entry => ({ entry }));
    } else {
        return [];
    }

    const fragments = query ? String(query).trim().toLowerCase().split(/\s+/).filter(Boolean) : [];
    const limit = Number(max) > 0 ? Number(max) : Number.MAX_SAFE_INTEGER;

    const nativeJson = getNativeJsonEngine();
    const storageEngine = nativeJson ? getStorageEngine() : null;
    const fsDirs = storageEngine?.kind === 'fs'
        ? (typeof storageEngine._directoriesByHandle === 'function'
            ? storageEngine._directoriesByHandle(handle)
            : owner?.directories)
        : null;

    if (nativeJson && fsDirs?.chats && fsDirs?.groupChats && candidates.length > 0) {
        const candidatePaths = candidates.map(({ entry }) => (
            entry.key.isGroup
                ? path.join(fsDirs.groupChats, `${entry.key.groupId ?? entry.key.name}.jsonl`)
                : path.join(fsDirs.chats, entry.key.charDir, `${entry.key.name}.jsonl`)
        ));
        const allConfined = !fsDirs.root || candidatePaths.every((fp) => isPathUnderParent(fsDirs.root, fp));
        if (allConfined) {
            const batch = await nativeJson.searchJsonlFilesAsync(
                candidatePaths,
                query ? String(query) : '',
                { matchAllFragments: true, fragments },
            );
            const results = [];
            for (let i = 0; i < batch.length; i++) {
                if (results.length >= limit) {
                    break;
                }
                const { entry, avatar, group } = candidates[i];
                const scan = batch[i];
                if (!scan.ok) {
                    if (scan.code === 'LUKER_JSONL_ENOENT') {
                        continue;
                    }
                    // The chat can be deleted while the native search runs.
                    const readBytes = () => fs.existsSync(candidatePaths[i]) ? fs.readFileSync(candidatePaths[i]) : undefined;
                    if (canRetryJsonlInJs(scan.code, readBytes)) {
                        const item = await searchChatDocument(repo, handle, candidates[i], query, fragments);
                        if (item) {
                            results.push(item);
                        }
                        continue;
                    }
                    if (isNativeJsonlFormatErrorCode(scan.code)) {
                        console.warn(`searchChats: skipping unreadable chat ${entry.key.charDir || ''}/${entry.key.name}`, scan.error);
                        continue;
                    }
                    throw new Error(scan.error || `Native JSONL search failed for ${scan.filePath}`);
                }

                const res = scan.result;
                const messageCount = res.messageCount;
                const isEmpty = messageCount === 0;
                const matchedByText = Boolean(res.allFragmentsMatched);
                const matchedMessage = res.completingMessage || '';
                const loweredName = String(entry.key.name ?? '').toLowerCase();
                const matchedByName = fragments.length === 0 || fragments.every(fragment => loweredName.includes(fragment));
                const matched = matchedByText || matchedByName;

                if (!matched) {
                    continue;
                }
                if (query && isEmpty && !matchedByName) {
                    continue;
                }

                const updatedAtMs = normalizeChatTimestampMs(entry.updatedAt);
                const item = {
                    file_name: `${entry.key.name}.jsonl`,
                    file_size: formatBytes(res.serializedBytes),
                    message_count: messageCount,
                    is_empty: isEmpty,
                    last_mes: res.lastMessageSendDate || new Date(updatedAtMs).toISOString(),
                    preview_message: getPreviewMessage(res.lastMessageMes || ''),
                };
                if (matchedMessage) {
                    item.match_message = getMatchPreview(matchedMessage, fragments);
                }
                if (avatar !== undefined) {
                    item.avatar = avatar;
                }
                if (group !== undefined) {
                    item.group = group;
                }
                results.push(item);
            }
            return results;
        }
    }

    const results = [];
    for (const candidate of candidates) {
        if (results.length >= limit) {
            break;
        }
        const item = await searchChatDocument(repo, handle, candidate, query, fragments);
        if (item) {
            results.push(item);
        }
    }

    return results;
}

/**
 * Searches one chat with the JS parser.
 * @param {import('../storage/repositories/chat-repo.js').ChatRepo} repo
 * @param {string} handle
 * @param {{ entry: object, avatar?: string, group?: string }} candidate
 * @param {string | undefined} query
 * @param {string[]} fragments Lowercase words of the query
 * @returns {Promise<object | null>} The search result, or null when the chat does not match or is unreadable
 */
async function searchChatDocument(repo, handle, { entry, avatar, group }, query, fragments) {
    let chat;
    try {
        chat = await repo.get(handle, entry.key.charDir, entry.key.name, {
            isGroup: entry.key.isGroup,
            groupId: entry.key.groupId,
        });
    } catch (error) {
        if (!(error instanceof UnreadableResourceError)) {
            throw error;
        }
        console.warn(`searchChats: skipping unreadable chat ${entry.key.charDir || ''}/${entry.key.name}`, error.message);
        return null;
    }
    if (chat == null) {
        return null;
    }

    const body = Array.isArray(chat.body) ? chat.body : [];
    const messageCount = body.length;
    const isEmpty = messageCount === 0;
    const last = messageCount > 0 ? body[messageCount - 1] : null;

    let matchedByText = false;
    let matchedMessage = '';
    if (fragments.length === 0) {
        matchedByText = true;
    } else {
        let missing = fragments;
        for (const message of body) {
            const text = String(message?.mes ?? '');
            const lowered = text.toLowerCase();
            missing = missing.filter(fragment => !lowered.includes(fragment));
            if (missing.length === 0) {
                matchedByText = true;
                matchedMessage = text;
                break;
            }
        }
    }

    const loweredName = String(entry.key.name ?? '').toLowerCase();
    const matchedByName = fragments.length === 0 || fragments.every(fragment => loweredName.includes(fragment));
    const matched = matchedByText || matchedByName;

    if (!matched) {
        return null;
    }
    if (query && isEmpty && !matchedByName) {
        return null;
    }

    const serializedSize = Buffer.byteLength(
        (chat.header ? JSON.stringify(chat.header) : '') +
        (body.length ? '\n' + body.map(m => JSON.stringify(m)).join('\n') : ''),
        'utf8',
    );

    const updatedAtMs = normalizeChatTimestampMs(entry.updatedAt);
    const item = {
        file_name: `${entry.key.name}.jsonl`,
        file_size: formatBytes(serializedSize),
        message_count: messageCount,
        is_empty: isEmpty,
        last_mes: last?.send_date || new Date(updatedAtMs).toISOString(),
        preview_message: getPreviewMessage(last?.mes || ''),
    };
    if (matchedMessage) {
        item.match_message = getMatchPreview(matchedMessage, fragments);
    }
    if (avatar !== undefined) {
        item.avatar = avatar;
    }
    if (group !== undefined) {
        item.group = group;
    }
    return item;
}

/**
 * Returns sorted recent chat entries, elevating pinned items first.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ pinned?: Array<object>, max?: number }} [options]
 * @returns {Promise<Array<object>>}
 */
export async function getRecentChats(owner, { pinned = [], max } = {}) {
    resolveHandle(owner);
    const pinnedChats = Array.isArray(pinned) ? pinned : [];
    const requestedMax = Number.parseInt(String(max ?? ''), 10);
    const requested = Number.isFinite(requestedMax) && requestedMax > 0 ? requestedMax : Number.MAX_SAFE_INTEGER;
    const limit = requested + pinnedChats.length;

    const entries = await ensureRecentChatIndex(owner);
    const recentChats = Array.from(entries.values());
    const isPinned = (chatFile) => pinnedChats.some(p => p?.file_name === chatFile.file_name
        && ((Boolean(p?.avatar) && p.avatar === chatFile.avatar)
            || (Boolean(p?.group) && p.group === chatFile.group)));

    const sortedChats = recentChats.sort((a, b) => {
        const isAPinned = isPinned(a);
        const isBPinned = isPinned(b);

        if (isAPinned && !isBPinned) return -1;
        if (!isAPinned && isBPinned) return 1;

        return getRecentChatSortTime(b) - getRecentChatSortTime(a);
    }).slice(0, limit);

    return sortedChats.filter(chatFile => chatFile.file_name);
}

/**
 * Exports a chat document formatted as JSONL or plain text.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {string} format
 * @returns {Promise<{ contentType: string, content: string } | null>}
 */
export async function exportChat(owner, target, format) {
    const resolved = resolveChatTarget(owner, target);
    const chat = await getChatRepo().get(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
    if (chat == null) {
        return null;
    }
    return formatChatExport(chat, format);
}

function buildChatInfoItem(chatId, info) {
    const lastMessage = info.lastMessage;
    const updatedAtMs = normalizeChatTimestampMs(info.updatedAt);
    const last_mes = lastMessage?.send_date || new Date(updatedAtMs).toISOString();
    return {
        file_id: chatId,
        file_name: `${chatId}.jsonl`,
        file_size: formatBytes(info.byteSize),
        chat_items: info.messageCount,
        is_empty: info.messageCount === 0,
        mes: lastMessage?.mes || '[The chat is empty]',
        last_mes,
        sort_time: normalizeRecentChatSortTime(last_mes, updatedAtMs),
    };
}

/**
 * Returns lightweight summary metadata for every existing chat listed in `group.chats`
 * in a single server-side call.
 *
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ groupId: string }} options
 * @returns {Promise<Array<import('./transforms.js').ChatInfo>>}
 */
export async function listGroupChats(owner, { groupId } = {}) {
    const handle = resolveHandle(owner);
    const safeGroupId = String(groupId ?? '').trim();
    if (!safeGroupId || hasUnsafePathToken(safeGroupId)) {
        throw new ChatValidationError('invalid_target', 400);
    }

    const group = await getGroupRepo().get(handle, safeGroupId);
    if (!group) {
        throw new ChatValidationError('group_not_found', 404);
    }

    const rawChatIds = Array.isArray(group.chats) ? group.chats : [];
    const seen = new Set();
    const chatRepo = getChatRepo();
    const summaries = [];

    for (const rawId of rawChatIds) {
        const chatId = stripJsonlExt(String(rawId ?? '').trim());
        if (!chatId || hasUnsafePathToken(chatId) || seen.has(chatId)) {
            continue;
        }
        seen.add(chatId);
        let info;
        try {
            info = await chatRepo.getInfo(handle, '', chatId, { isGroup: true, groupId: chatId });
        } catch (error) {
            if (!(error instanceof UnreadableResourceError)) {
                throw error;
            }
            console.warn(`listGroupChats: skipping unreadable group chat ${chatId}`, error.message);
            continue;
        }
        if (!info) {
            continue;
        }
        summaries.push(buildChatInfoItem(chatId, info));
    }

    return summaries;
}
