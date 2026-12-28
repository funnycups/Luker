import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

import sanitize from 'sanitize-filename';
import _ from 'lodash';

import { applyPatch as applyJsonPatch } from '../../public/scripts/util/fast-json-patch.js';
import {
    EPOCH_SECONDS_LOWER_BOUND,
    EPOCH_SECONDS_UPPER_BOUND,
    normalizeChatTimestampMs,
} from '../storage/engines/chat-record.js';
import { ConflictError } from '../storage/errors.js';
import { formatBytes, tryParse } from '../util.js';
import { ChatValidationError } from './errors.js';

export { EPOCH_SECONDS_LOWER_BOUND, EPOCH_SECONDS_UPPER_BOUND, normalizeChatTimestampMs };

const MONTH_NAMES = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
];

const HUMANIZED_TIME_PATTERNS = [
    /(\d{4})-(\d{1,2})-(\d{1,2})@(\d{1,2})h(\d{1,2})m(\d{1,2})s(\d{1,3})ms/,
    /(\d{4})-(\d{1,2})-(\d{1,2})@(\d{1,2})h(\d{1,2})m(\d{1,2})s/,
    /(\d{4})-(\d{1,2})-(\d{1,2}) @(\d{1,2})h (\d{1,2})m (\d{1,2})s (\d{1,3})ms/,
];

/**
 * Creates a chat header object.
 * @param {object} [metadata] Chat metadata.
 * @returns {object} Chat header.
 */
export function createChatHeader(metadata = {}) {
    return {
        chat_metadata: metadata,
        user_name: 'unused',
        character_name: 'unused',
    };
}

/**
 * Returns a shallow clone of `metadata` carrying `integrity` when non-empty.
 * @param {unknown} metadata
 * @param {string} [integrity]
 * @returns {object}
 */
export function applyIntegrityToMetadata(metadata, integrity) {
    const base = _.isObjectLike(metadata) && !Array.isArray(metadata) ? { ...metadata } : {};
    if (integrity) {
        base.integrity = integrity;
    }
    return base;
}

/**
 * Serializes a `{ header, body, integrity }` chat record into the legacy
 * `[headerWithIntegrity, ...body]` wire shape without mutating the source object.
 * @param {{ header?: object, body?: object[], integrity?: string }} chat
 * @returns {object[]}
 */
export function withEmbeddedIntegrity(chat) {
    const header = _.isObjectLike(chat?.header) ? chat.header : {};
    const metadata = _.isObjectLike(header.chat_metadata) ? { ...header.chat_metadata } : {};
    if (chat?.integrity !== undefined) {
        metadata.integrity = chat.integrity;
    }
    const headerWithIntegrity = {
        ...header,
        chat_metadata: metadata,
    };
    return [headerWithIntegrity, ...(Array.isArray(chat?.body) ? chat.body : [])];
}

/**
 * Ensures a chat filename has the `.jsonl` extension and passes filename sanitization.
 * @param {string} fileName Raw file name.
 * @returns {string} Sanitized file name with `.jsonl` extension, or empty string.
 */
export function normalizeJsonlFileName(fileName) {
    const raw = String(fileName || '').trim();
    if (!raw) {
        return '';
    }
    const withExt = path.extname(raw) ? raw : `${raw}.jsonl`;
    return sanitize(withExt);
}

/**
 * Resolves the character directory name from an avatar filename or URL.
 * @param {string} avatarUrl Avatar url.
 * @returns {string} Sanitized avatar directory name.
 */
export function resolveAvatarDirectoryName(avatarUrl) {
    return path.basename(String(avatarUrl || '').replace(/\.png$/i, ''));
}

/**
 * Gets a truncated preview string from the tail of a chat message.
 * @param {string} [lastMessage] The message to truncate.
 * @returns {string} Truncated preview or empty string when absent.
 */
export function getPreviewMessage(lastMessage) {
    const strlen = 400;

    if (!lastMessage) {
        return '';
    }

    return lastMessage.length > strlen
        ? '...' + lastMessage.substring(lastMessage.length - strlen)
        : lastMessage;
}

/**
 * Cuts out the part of a message around the first search term found in it.
 * @param {string} message - The message text
 * @param {string[]} fragments - The lowercase search terms
 * @returns {string} The excerpt
 */
export function getMatchPreview(message, fragments) {
    const strlen = 400;
    const lowered = message.toLowerCase();
    const positions = fragments.map(fragment => lowered.indexOf(fragment)).filter(index => index >= 0);
    const start = Math.max(0, Math.min(...positions, message.length) - strlen / 4);
    const end = start + strlen;
    return (start > 0 ? '...' : '') + message.substring(start, end) + (end < message.length ? '...' : '');
}

/**
 * Parses a chat timestamp (Date, unix ms, ISO, meridiem, or humanized format)
 * into epoch milliseconds for sorting.
 * @param {unknown} timestamp
 * @param {number} [fallback=0]
 * @returns {number}
 */
export function normalizeRecentChatSortTime(timestamp, fallback = 0) {
    const normalizedFallback = normalizeChatTimestampMs(fallback);
    if (!timestamp) {
        return normalizedFallback;
    }

    if (timestamp instanceof Date) {
        return Number.isFinite(timestamp.getTime())
            ? normalizeChatTimestampMs(timestamp.getTime())
            : normalizedFallback;
    }

    if (typeof timestamp === 'number' || /^\d+$/.test(String(timestamp))) {
        const unixTime = Number(timestamp);
        return Number.isFinite(unixTime) && !Number.isNaN(unixTime) && unixTime >= 0
            ? normalizeChatTimestampMs(unixTime)
            : normalizedFallback;
    }

    const normalizedTimestamp = String(timestamp).trim();
    const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
    if (isoPattern.test(normalizedTimestamp)) {
        const parsedIsoTime = new Date(normalizedTimestamp).getTime();
        return Number.isFinite(parsedIsoTime) ? normalizeChatTimestampMs(parsedIsoTime) : normalizedFallback;
    }

    const meridiemMatch = normalizedTimestamp.match(/(\w+)\s(\d{1,2}),\s(\d{4})\s(\d{1,2}):(\d{1,2})(am|pm)/i);
    if (meridiemMatch) {
        const [, month, day, year, hour, minute, meridiem] = meridiemMatch;
        const monthNum = MONTH_NAMES.indexOf(month) + 1;
        if (monthNum > 0) {
            const hour24 = meridiem.toLowerCase() === 'pm' ? (parseInt(hour, 10) % 12) + 12 : parseInt(hour, 10) % 12;
            const isoTimestamp = `${year}-${monthNum.toString().padStart(2, '0')}-${day.padStart(2, '0')}T${hour24.toString().padStart(2, '0')}:${minute.padStart(2, '0')}:00`;
            const parsedMeridiemTime = new Date(isoTimestamp).getTime();
            if (Number.isFinite(parsedMeridiemTime)) {
                return normalizeChatTimestampMs(parsedMeridiemTime);
            }
        }
    }

    for (const format of HUMANIZED_TIME_PATTERNS) {
        const match = normalizedTimestamp.match(format);
        if (!match) {
            continue;
        }

        const [, year, month, day, hour, minute, second, millisecond = ''] = match;
        const fractional = millisecond ? `.${millisecond.padStart(3, '0')}` : '';
        const isoTimestamp = `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}T${hour.padStart(2, '0')}:${minute.padStart(2, '0')}:${second.padStart(2, '0')}${fractional}Z`;
        const parsedHumanizedTime = new Date(isoTimestamp).getTime();
        if (Number.isFinite(parsedHumanizedTime)) {
            return normalizeChatTimestampMs(parsedHumanizedTime);
        }
    }

    const parsedTime = new Date(normalizedTimestamp).getTime();
    return Number.isFinite(parsedTime) ? normalizeChatTimestampMs(parsedTime) : normalizedFallback;
}

/**
 * Computes the numeric sort key for a recent-chat descriptor.
 * @param {object} chatInfo
 * @returns {number}
 */
export function getRecentChatSortTime(chatInfo) {
    return normalizeRecentChatSortTime(chatInfo?.sort_time ?? chatInfo?.last_mes, 0);
}

/**
 * Returns true when a value looks like a chat message object.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isChatMessageLike(value) {
    return _.isObjectLike(value)
        && typeof value.mes === 'string'
        && typeof value.is_user === 'boolean'
        && typeof value.is_system === 'boolean';
}

/**
 * Removes the protocol-layer `luker_generation_id` from a message's `extra` in place.
 * @param {object} message
 * @returns {object}
 */
export function stripLukerGenerationIdFromMessage(message) {
    if (_.isObjectLike(message) && _.isObjectLike(message.extra) && 'luker_generation_id' in message.extra) {
        delete message.extra.luker_generation_id;
    }
    return message;
}

/**
 * Drops or sanitizes any patch operation that touches `extra.luker_generation_id`.
 * @param {object[]} operations
 * @returns {object[]}
 */
export function sanitizeOperationsAgainstLukerGenerationId(operations) {
    if (!Array.isArray(operations)) {
        return [];
    }

    /** @type {object[]} */
    const result = [];
    for (const op of operations) {
        if (!_.isObjectLike(op) || typeof op.path !== 'string') {
            result.push(op);
            continue;
        }
        if (op.path.endsWith('/extra/luker_generation_id')) {
            continue;
        }
        const opName = String(op.op || '').trim().toLowerCase();
        if ((opName === 'add' || opName === 'replace') && _.isObjectLike(op.value)) {
            const cloned = _.cloneDeep(op);
            if (cloned.value && _.isObjectLike(cloned.value.extra) && 'luker_generation_id' in cloned.value.extra) {
                delete cloned.value.extra.luker_generation_id;
            }
            if (op.path.endsWith('/extra') && _.isObjectLike(cloned.value) && 'luker_generation_id' in cloned.value) {
                delete cloned.value.luker_generation_id;
            }
            result.push(cloned);
        } else {
            result.push(op);
        }
    }
    return result;
}

const METADATA_ONLY_PATCH_PATH_RE = /^\/(?:(?:body\/)?\d+\/(?:extra|swipe_info\/\d+\/extra)(?:\/|$)|(?:header\/)?chat_metadata(?:\/|$)|extra(?:\/|$))/;

/**
 * Returns true when any mutating RFC 6902 patch operation targets message
 * content rather than pure metadata (`extra`, `swipe_info/<n>/extra`, or
 * `chat_metadata`). Read-only `test` guards are ignored; `move` checks both
 * `path` and `from` because moving out of message content mutates the source.
 * @param {object[]} operations
 * @returns {boolean}
 */
export function patchOperationsTouchMessageContent(operations) {
    if (!Array.isArray(operations)) {
        return false;
    }

    for (const op of operations) {
        if (!op || typeof op !== 'object') {
            continue;
        }
        const opName = String(op.op || '').trim().toLowerCase();
        if (opName === 'test') {
            continue;
        }
        const opPath = String(op.path || '').trim();
        if (!opPath || !METADATA_ONLY_PATCH_PATH_RE.test(opPath)) {
            return true;
        }
        if (opName === 'move') {
            const fromPath = String(op.from || '').trim();
            if (!fromPath || !METADATA_ONLY_PATCH_PATH_RE.test(fromPath)) {
                return true;
            }
        }
    }

    return false;
}

function decodeJsonPointerSegment(segment) {
    return String(segment || '').replace(/~1/g, '/').replace(/~0/g, '~');
}

function getTopLevelMessageIndex(pointerPath) {
    if (typeof pointerPath !== 'string' || !pointerPath.startsWith('/')) {
        return null;
    }

    const rawSegments = pointerPath.split('/');
    if (rawSegments.length !== 2) {
        return null;
    }

    const decoded = decodeJsonPointerSegment(rawSegments[1]);
    if (!decoded || decoded === '-') {
        return null;
    }

    const index = Number(decoded);
    if (!Number.isInteger(index) || index < 0) {
        return null;
    }

    return index;
}

/**
 * Rewrites duplicate top-level `add` message operations to idempotent `test` operations
 * so retry writes do not insert duplicate messages.
 * @param {object[]} currentMessages
 * @param {object[]} operations
 * @returns {object[]}
 */
export function buildIdempotentMessagePatchOperations(currentMessages, operations) {
    const normalizedOperations = Array.isArray(operations) ? operations : [];
    if (normalizedOperations.length === 0) {
        return [];
    }

    let workingMessages = Array.isArray(currentMessages) ? currentMessages.slice() : [];
    const clonedMessages = new WeakSet();
    const ensureMessageCloned = (idx) => {
        if (!Number.isInteger(idx) || idx < 0 || idx >= workingMessages.length) {
            return;
        }
        const entry = workingMessages[idx];
        if (entry && typeof entry === 'object' && !clonedMessages.has(entry)) {
            const cloned = _.cloneDeep(entry);
            workingMessages[idx] = cloned;
            if (cloned && typeof cloned === 'object') {
                clonedMessages.add(cloned);
            }
        }
    };

    /** @type {object[]} */
    const rewritten = [];

    for (const operation of normalizedOperations) {
        let nextOperation = operation;
        let opName = '';
        let topIndex = null;
        if (_.isObjectLike(operation)) {
            opName = String(operation.op || '').trim().toLowerCase();
            topIndex = getTopLevelMessageIndex(operation.path);

            if (opName === 'add'
                && Number.isInteger(topIndex)
                && topIndex >= 0
                && topIndex < workingMessages.length
                && isChatMessageLike(operation.value)
                && isChatMessageLike(workingMessages[topIndex])
                && _.isEqual(workingMessages[topIndex], operation.value)) {
                nextOperation = {
                    op: 'test',
                    path: `/${topIndex}`,
                    value: _.cloneDeep(workingMessages[topIndex]),
                };
                opName = 'test';
            }
        }

        rewritten.push(nextOperation);

        if (opName !== 'test') {
            if (Number.isInteger(topIndex)) {
                ensureMessageCloned(topIndex);
            } else if (opName !== 'add' || nextOperation?.path !== '/-') {
                for (let i = 0; i < workingMessages.length; i++) {
                    ensureMessageCloned(i);
                }
            }
        }

        try {
            const patchResult = applyJsonPatch(workingMessages, [nextOperation], true, true);
            if (Array.isArray(patchResult?.newDocument)) {
                workingMessages = patchResult.newDocument;
            }
        } catch {
            // Keep operation list intact; downstream applyJsonPatch handles validation/conflict errors.
        }
    }

    return rewritten;
}

/**
 * Normalizes a chat state namespace key.
 * @param {unknown} namespace
 * @returns {string}
 */
export function normalizeChatStateNamespace(namespace) {
    const raw = String(namespace || '').trim().toLowerCase();
    if (!raw) {
        return '';
    }
    const normalized = raw.replace(/[^a-z0-9._-]/g, '_');
    // downstream-limit(storage): SQL chat_states.namespace VARCHAR(128) column and POSIX 255-byte filename budget
    if (normalized.length > 96) {
        throw new ChatValidationError('invalid_namespace_length', 400);
    }
    return normalized;
}

/**
 * Applies RFC6902 patch operations to a chat state object.
 * @param {object} state Current state object.
 * @param {object[]} operations Patch operations.
 * @returns {{ applied: number, state: object }}
 */
export function applyChatStatePatch(state, operations) {
    const root = _.isObjectLike(state) && !Array.isArray(state) ? state : {};
    const patchResult = applyJsonPatch(root, operations, true, false);
    return { applied: operations.length, state: patchResult.newDocument };
}

function buildDerivedChatHeader(sourceHeader, nowIso) {
    const baseHeader = structuredClone(sourceHeader || {});
    const meta = baseHeader.chat_metadata && typeof baseHeader.chat_metadata === 'object'
        ? baseHeader.chat_metadata
        : {};
    delete meta.main_chat;
    delete meta.integrity;
    meta.branches = [];
    baseHeader.chat_metadata = meta;
    baseHeader.create_date = nowIso;
    return baseHeader;
}

/**
 * Builds the merged body and header for a chat-merge operation.
 * @param {Map<string, { header: object, body: object[] }>} sourcesMap Map of source name to chat document.
 * @param {Array<{ source: string, range?: [number, number] }>} segments Ordered segment specs.
 * @param {string} nowIso ISO timestamp for the merged header's `create_date`.
 * @returns {{ header: object, body: object[] }}
 */
export function buildMergedBodyAndHeader(sourcesMap, segments, nowIso) {
    if (!Array.isArray(segments) || segments.length === 0) {
        throw new ChatValidationError('segments_required', 400);
    }

    const body = [];
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i] || {};
        const srcName = String(seg.source || '');
        const src = sourcesMap.get(srcName);
        if (!src) {
            throw new ChatValidationError(`source_not_found:${srcName}`, 404);
        }

        const srcBody = Array.isArray(src.body) ? src.body : [];
        let from = 0;
        let to = srcBody.length;
        if (Object.prototype.hasOwnProperty.call(seg, 'range')) {
            if (!Array.isArray(seg.range) || seg.range.length !== 2) {
                throw new ChatValidationError('range_shape', 400);
            }
            from = Number(seg.range[0]);
            to = Number(seg.range[1]);
            if (!Number.isInteger(from) || !Number.isInteger(to)
                || from < 0 || to > srcBody.length || from >= to) {
                throw new ChatValidationError(`range_invalid:${srcName}`, 400);
            }
        }

        for (let j = from; j < to; j++) {
            body.push(structuredClone(srcBody[j]));
        }
    }

    if (body.length === 0) {
        throw new ChatValidationError('empty_result', 400);
    }

    const firstSrc = sourcesMap.get(String(segments[0].source));
    return {
        header: buildDerivedChatHeader(firstSrc.header, nowIso),
        body,
    };
}

/**
 * Builds the per-segment headers, bodies, and requested names for a chat-split operation.
 * @param {{ header: object, body: object[] }} source Source chat to slice.
 * @param {number[]} splitPoints Strictly ascending cut indexes, each `0 < p < body.length`.
 * @param {string[]|null|undefined} targetNames Optional per-segment requested names.
 * @param {string} nowIso ISO timestamp for the new headers' `create_date`.
 * @param {string} sourceName Source chat name used to build default segment names.
 * @returns {Array<{ header: object, body: object[], requestedName: string }>}
 */
export function buildSplitSegments(source, splitPoints, targetNames, nowIso, sourceName) {
    if (!Array.isArray(splitPoints) || splitPoints.length === 0) {
        throw new ChatValidationError('split_points_required', 400);
    }

    const body = Array.isArray(source.body) ? source.body : [];
    if (body.length === 0) {
        throw new ChatValidationError('source_empty', 400);
    }

    for (let i = 0; i < splitPoints.length; i++) {
        const p = splitPoints[i];
        if (!Number.isInteger(p) || p <= 0 || p >= body.length) {
            throw new ChatValidationError('split_point_out_of_range', 400);
        }
        if (i > 0 && p <= splitPoints[i - 1]) {
            throw new ChatValidationError('split_points_not_ascending', 400);
        }
    }

    const expectedCount = splitPoints.length + 1;
    let names;
    if (targetNames === undefined || targetNames === null) {
        names = Array.from({ length: expectedCount }, (_, i) => `${sourceName} part ${i + 1}`);
    } else {
        if (!Array.isArray(targetNames) || targetNames.length !== expectedCount) {
            throw new ChatValidationError('target_names_length_mismatch', 400);
        }
        names = targetNames.map(n => String(n));
    }

    const cutPoints = [0, ...splitPoints, body.length];
    const out = [];
    for (let i = 0; i < expectedCount; i++) {
        const slice = body.slice(cutPoints[i], cutPoints[i + 1]).map(m => structuredClone(m));
        out.push({
            header: buildDerivedChatHeader(source.header, nowIso),
            body: slice,
            requestedName: names[i],
        });
    }
    return out;
}

// downstream-limit(storage): POSIX NAME_MAX (255 bytes) minus `.jsonl` suffix (6 bytes) and atomic temp suffix (11 bytes)
const MAX_CHAT_NAME_BYTES = 238;

/**
 * Finds the first available chat name by probing `desiredName`, then
 * `desiredName (2)`, `desiredName (3)`, ... until an unused slot is found or
 * the candidate exceeds the filesystem filename byte budget. In group mode,
 * binds `{ isGroup: true, groupId: candidate }` per candidate probe so each
 * lookup inspects the candidate's storage key.
 * @param {object} repo ChatRepo instance with `.exists()` and `.listStateNamespaces()`.
 * @param {string} handle User handle.
 * @param {string} charDir Character directory (empty string for group chats).
 * @param {string} desiredName Base name without `.jsonl`.
 * @param {{ isGroup?: boolean }} [options]
 * @returns {Promise<string>}
 */
export async function resolveAvailableTargetName(repo, handle, charDir, desiredName, options = {}) {
    const isGroup = Boolean(options?.isGroup);
    const base = String(desiredName);
    for (let attempt = 1; ; attempt++) {
        const candidate = attempt === 1 ? base : `${base} (${attempt})`;
        if (Buffer.byteLength(candidate, 'utf8') > MAX_CHAT_NAME_BYTES) {
            throw new ConflictError('target_name_exhausted');
        }
        const repoOptions = isGroup ? { isGroup: true, groupId: candidate } : {};
        const exists = await repo.exists(handle, charDir, candidate, repoOptions);
        if (exists) {
            continue;
        }
        const stateNamespaces = typeof repo.listStateNamespaces === 'function'
            ? await repo.listStateNamespaces(handle, charDir, candidate, repoOptions)
            : [];
        if (!Array.isArray(stateNamespaces) || stateNamespaces.length === 0) {
            return candidate;
        }
    }
}

/**
 * @typedef {Object} ChatInfo
 * @property {string} [file_id] - The name of the chat file (without extension)
 * @property {string} [file_name] - The name of the chat file (with extension)
 * @property {string} [file_size] - The size of the chat file in a human-readable format
 * @property {number} [chat_items] - The number of chat items in the file
 * @property {boolean} [is_empty] - Whether the file has no messages, at most the header with the chat details
 * @property {string} [mes] - The last message in the chat
 * @property {number|string} [last_mes] - The timestamp of the last message
 * @property {number} [sort_time] - Normalized numeric timestamp used for sorting
 * @property {object} [chat_metadata] - Additional chat metadata
 * @property {boolean} [match] - Whether the chat matches the search criteria
 * @property {string} [match_message] - The message that completed the match, if a matcher found one
 */

/**
 * @typedef {(textArray: string[]) => boolean} ChatMatchFunction
 */

/**
 * Streams summary information from a JSONL chat file on disk.
 * @param {string} pathToFile - Path to the chat file
 * @param {object} [additionalData] - Additional data to include in the result
 * @param {boolean} [withMetadata] - Whether to read chat metadata
 * @param {ChatMatchFunction|null} [matcher] - Optional function to match messages
 * @returns {Promise<ChatInfo>}
 */
export async function getChatInfo(pathToFile, additionalData = {}, withMetadata = false, matcher = null) {
    const parsedPath = path.parse(pathToFile);
    const hasMatcher = (typeof matcher === 'function');

    const chatVanished = () => {
        console.warn('Chat file was deleted while it was being scanned:', pathToFile);
        return { match: false };
    };

    let stats;
    try {
        stats = await fs.promises.stat(pathToFile);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return chatVanished();
        }
        throw error;
    }

    const chatData = {
        match: false,
        file_id: parsedPath.name,
        file_name: parsedPath.base,
        file_size: formatBytes(stats.size),
        chat_items: 0,
        is_empty: true,
        mes: '[The chat is empty]',
        last_mes: stats.mtimeMs,
        sort_time: stats.mtimeMs,
        ...additionalData,
    };

    if (stats.size === 0) {
        return chatData;
    }

    return new Promise((resolve, reject) => {
        const fileStream = fs.createReadStream(pathToFile);

        fileStream.on('error', (error) => {
            if (error.code === 'ENOENT') {
                resolve(chatVanished());
                return;
            }
            reject(error);
        });

        const rl = readline.createInterface({
            input: fileStream,
            crlfDelay: Infinity,
        });

        rl.on('error', (error) => {
            if (error.code === 'ENOENT') {
                resolve(chatVanished());
                return;
            }
            reject(error);
        });

        let lastLine;
        let itemCounter = 0;
        let hasAnyMatch = false;
        let matchBuffer = [];
        rl.on('line', (line) => {
            if (withMetadata && itemCounter === 0) {
                const jsonData = tryParse(line);
                if (jsonData && _.isObjectLike(jsonData.chat_metadata)) {
                    chatData.chat_metadata = jsonData.chat_metadata;
                }
            }
            if (hasMatcher && !hasAnyMatch && itemCounter > 0) {
                const jsonData = tryParse(line);
                if (jsonData) {
                    matchBuffer.push(jsonData.mes || '');
                    if (matcher(matchBuffer)) {
                        hasAnyMatch = true;
                        chatData.match_message = String(jsonData.mes || '');
                        matchBuffer = [];
                    }
                }
            }
            itemCounter++;
            lastLine = line;
        });
        rl.on('close', () => {
            if (lastLine) {
                const jsonData = tryParse(lastLine);
                if (jsonData && (jsonData.name || jsonData.character_name || jsonData.chat_metadata)) {
                    chatData.chat_items = (itemCounter - 1);
                    // A single line is the header, unless it is a message from a file without one
                    chatData.is_empty = itemCounter === 1 && jsonData.mes === undefined;
                    chatData.mes = chatData.is_empty ? chatData.mes : (jsonData.mes || '[The message is empty]');
                    chatData.last_mes = jsonData.send_date || new Date(Math.round(stats.mtimeMs)).toISOString();
                    chatData.sort_time = normalizeRecentChatSortTime(chatData.last_mes, stats.mtimeMs);
                    chatData.match = hasMatcher ? hasAnyMatch : true;

                    resolve(chatData);
                } else {
                    console.warn('Found an invalid or corrupted last line in a chat file:', pathToFile);
                    chatData.chat_items = Math.max(itemCounter - 2, 0);
                    chatData.is_empty = false;
                    chatData.mes = '[The message is empty]';
                    chatData.match = hasMatcher ? hasAnyMatch : true;
                    resolve(chatData);
                }
            } else {
                resolve(chatData);
            }
        });
    });
}
