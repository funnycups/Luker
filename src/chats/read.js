import path from 'node:path';

import { getChatRepo, getGroupRepo } from '../storage/index.js';
import { stripJsonlExt } from '../storage/name-validation.js';
import { formatBytes, isPathUnderParent } from '../util.js';
import { hasUnsafePathToken, resolveCharDirectory, resolveChatTarget, resolveHandle } from './common.js';
import { ChatValidationError } from './errors.js';
import { formatChatExport } from './importers.js';
import { ensureRecentChatIndex } from './recent-index.js';
import {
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
        mes: lastMessage?.mes || '[The chat is empty]',
        last_mes,
        sort_time: normalizeRecentChatSortTime(last_mes, updatedAtMs),
    };
}

/**
 * Searches chats scoped to a character directory or a parent group id.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ query?: string, charDir?: string, groupId?: string }} options
 * @returns {Promise<Array<{ file_name: string, file_size: string, message_count: number, last_mes: string, preview_message: string }>>}
 */
export async function searchChats(owner, { query, charDir, groupId } = {}) {
    const handle = resolveHandle(owner);
    const repo = getChatRepo();

    let candidates = [];
    if (groupId) {
        const safeGroupId = String(groupId).trim();
        if (!safeGroupId || hasUnsafePathToken(safeGroupId)) {
            throw new ChatValidationError('invalid_target', 400);
        }
        const group = await getGroupRepo().get(handle, safeGroupId);
        const groupChatIds = new Set(Array.isArray(group?.chats) ? group.chats.map(String) : []);
        if (groupChatIds.size > 0) {
            const allGroupChats = await repo.listAllGroupChats(handle, { orderBy: 'updatedAt' });
            candidates = allGroupChats.filter(entry => groupChatIds.has(String(entry.key.name)));
        }
    } else if (charDir !== undefined && charDir !== null && String(charDir).trim() !== '') {
        const safeCharDir = resolveCharDirectory(charDir, null);
        if (owner?.directories?.chats && !isPathUnderParent(owner.directories.chats, path.join(owner.directories.chats, safeCharDir))) {
            throw new ChatValidationError('invalid_target', 400);
        }
        candidates = await repo.listForCharacter(handle, safeCharDir, { orderBy: 'updatedAt' });
    } else {
        return [];
    }

    const fragments = query ? String(query).trim().toLowerCase().split(/\s+/).filter(Boolean) : [];
    const hasTextMatch = (textArray) => {
        if (fragments.length === 0) {
            return true;
        }
        return fragments.every(fragment =>
            textArray.some(text => String(text ?? '').toLowerCase().includes(fragment)));
    };

    const results = [];
    for (const entry of candidates) {
        const chat = await repo.get(handle, entry.key.charDir, entry.key.name, {
            isGroup: entry.key.isGroup,
            groupId: entry.key.groupId,
        });
        if (chat == null) {
            continue;
        }

        const body = Array.isArray(chat.body) ? chat.body : [];
        const messageCount = body.length;
        const last = body.length > 0 ? body[body.length - 1] : null;
        const allText = body.map(m => m?.mes ?? '');

        const matchedByText = hasTextMatch(allText);
        const matchedByName = hasTextMatch([entry.key.name]);
        const matched = matchedByText || matchedByName;

        if (!matched) {
            continue;
        }
        if (query && messageCount === 0 && !matchedByName) {
            continue;
        }

        const serializedSize = Buffer.byteLength(
            (chat.header ? JSON.stringify(chat.header) : '') +
            (body.length ? '\n' + body.map(m => JSON.stringify(m)).join('\n') : ''),
            'utf8',
        );

        const updatedAtMs = normalizeChatTimestampMs(entry.updatedAt);
        results.push({
            file_name: `${entry.key.name}.jsonl`,
            file_size: formatBytes(serializedSize),
            message_count: messageCount,
            last_mes: last?.send_date || new Date(updatedAtMs).toISOString(),
            preview_message: getPreviewMessage(last?.mes || ''),
        });
    }

    return results;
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
        const info = await chatRepo.getInfo(handle, '', chatId, { isGroup: true, groupId: chatId });
        if (!info) {
            continue;
        }
        summaries.push(buildChatInfoItem(chatId, info));
    }

    return summaries;
}
