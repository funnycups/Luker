import fs from 'node:fs';
import crypto from 'node:crypto';

import { getCharacterStatsKey, normalizeStats } from '../../public/scripts/lib/character-stats.js';
import { getAllUserHandles, getUserDirectories } from '../users.js';
import { runGatedWrite } from '../sync/in-progress-gate.js';
import { registerSyncHooks } from '../sync/pipeline/sync-hooks.js';
import { mergeStatsDocuments } from '../sync/pipeline/stats-merge.js';
import { UnreadableResourceError } from '../storage/errors.js';
import { getStatsRepo, getChatRepo } from '../storage/index.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { normalizeChatTimestampMs } from '../chats/transforms.js';

const readdir = fs.promises.readdir;

// Algorithmic pipeline concurrency parameter limiting how many character chat
// histories are hydrated in memory simultaneously to prevent peak RSS blowup.
// Every character PNG is processed without skipping or truncating data.
const STATS_RECREATION_CONCURRENCY = 4;

/**
 * @type {Map<string, Object>} The stats object for each user.
 */
const STATS = new Map();
/**
 * @type {Set<string>} Handles with pending updates, independent of clock skew and timestamp precision.
 */
const DIRTY = new Set();
/**
 * @type {Map<string, number>} Revision of each user's in-memory stats. Numbers come from
 * one counter and are never reused, so a save can tell whether the stats changed meanwhile.
 */
const REVISIONS = new Map();
let lastRevision = 0;
/**
 * @type {Map<string, Promise<void>>} The last queued save of each user.
 */
const SAVE_QUEUES = new Map();

/**
 * @type {Map<string, Object>} The stats each user last saved or loaded, the
 * base of a merge with a synced `stats.json`.
 */
const SAVED = new Map();

/**
 * Caches stats that match storage, dropping any pending update. Entries in an older format
 * are normalized in memory; the stored document follows with the next save.
 *
 * @param {string} handle
 * @param {Object} stats
 */
function setSavedStats(handle, stats) {
    const normalized = normalizeStats(stats);
    STATS.set(handle, normalized);
    REVISIONS.set(handle, ++lastRevision);
    DIRTY.delete(handle);
    SAVED.set(handle, structuredClone(normalized));
}

/**
 * Runs the saves of one user one after another. Call it inside `runGatedWrite`, never
 * around it: a queued save that waits for the gate would deadlock with a storage
 * migration, which flushes stats while it holds the writer locks.
 *
 * @param {string} handle
 * @param {() => Promise<void>} task
 * @returns {Promise<void>}
 */
function serializeSave(handle, task) {
    const run = (SAVE_QUEUES.get(handle) ?? Promise.resolve()).then(task);
    const tail = run.catch(() => undefined);
    SAVE_QUEUES.set(handle, tail);
    tail.then(() => { if (SAVE_QUEUES.get(handle) === tail) SAVE_QUEUES.delete(handle); });
    return run;
}

/**
 * Computes UTF-8 byte length of a chat record's header and body payloads.
 *
 * @param {{ header?: unknown, body: unknown[] }} chat
 * @returns {number}
 */
function calculateChatByteSize(chat) {
    let bytes = 0;
    if (chat.header != null) {
        bytes += Buffer.byteLength(JSON.stringify(chat.header), 'utf8');
    }
    bytes += Buffer.byteLength(JSON.stringify(chat.body), 'utf8');
    return bytes;
}

/**
 * Collects and aggregates stats for all characters under a handle.
 *
 * @param {string} handle - User handle (storage scope).
 * @param {string} charactersPath - The path to the directory containing the character files.
 * @returns {Promise<Object>} The aggregated stats object.
 */
async function collectAndCreateStats(handle, charactersPath) {
    let files = [];
    try {
        files = await readdir(charactersPath);
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        // No characters directory yet: produce a timestamp-only stats record.
        return { timestamp: Date.now() };
    }

    const pngFiles = files.filter((file) => /\.png$/i.test(file));
    const statsArr = new Array(pngFiles.length);
    let nextIndex = 0;
    const workerCount = Math.min(STATS_RECREATION_CONCURRENCY, pngFiles.length);

    async function worker() {
        while (nextIndex < pngFiles.length) {
            const index = nextIndex++;
            statsArr[index] = await calculateStats(handle, pngFiles[index]);
        }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    let finalStats = {};
    for (const stat of statsArr) {
        finalStats = { ...finalStats, ...stat };
    }
    // Tag with timestamp on when stats were generated.
    finalStats.timestamp = Date.now();
    return finalStats;
}

/**
 * Recreates the stats object for a user.
 *
 * @param {string} handle User handle
 * @param {string} _chatsPath Legacy path (ignored — stats now come from ChatRepo).
 * @param {string} charactersPath Path to the directory containing the character files.
 */
export async function recreateStats(handle, _chatsPath, charactersPath) {
    assertWritable();
    console.info('Collecting and creating stats for user:', handle);
    const stats = await collectAndCreateStats(handle, charactersPath);
    // Persist directly through StatsRepo so a single user can recreate
    // without iterating every user's saved stats.
    await serializeSave(handle, async () => {
        await getStatsRepo().save(handle, stats);
        setSavedStats(handle, stats);
    });
}

/**
 * Loads the stats record into memory. If it doesn't exist,
 * initializes stats by collecting and creating them for each character.
 */
export async function init() {
    try {
        const userHandles = await getAllUserHandles();
        for (const handle of userHandles) {
            const directories = getUserDirectories(handle);
            try {
                const stats = await getStatsRepo().get(handle);
                if (stats == null) {
                    await recreateStats(handle, directories.chats, directories.characters);
                } else {
                    setSavedStats(handle, stats);
                }
            } catch (err) {
                console.error(`Failed to initialize stats for user ${handle}:`, err);
            }
        }
    } catch (err) {
        console.error('Failed to initialize stats:', err);
    }
    registerStatsSyncHooks();

    // Save stats every 5 minutes
    setInterval(saveStatsToFile, 5 * 60 * 1000).unref?.();
}

/**
 * Returns the cached stats object for a handle, or `{}` when absent.
 *
 * @param {string} handle
 * @returns {Object}
 */
export function getStatsForHandle(handle) {
    return STATS.get(handle) || {};
}

/**
 * Updates the in-memory stats object for a handle. Rejects writes when
 * storage is in read-only mode so in-memory mutations cannot survive a
 * migration and overwrite the destination engine.
 *
 * @param {string} handle
 * @param {Object} body
 */
export function updateCharStatsForHandle(handle, body) {
    assertWritable();
    const stats = normalizeStats(body);
    stats.timestamp = Date.now();
    STATS.set(handle, stats);
    REVISIONS.set(handle, ++lastRevision);
    DIRTY.add(handle);
}

/**
 * Unconditionally removes a handle from all in-memory stats caches without
 * reading or writing storage.
 *
 * @param {string} handle
 */
export function evictStatsForHandle(handle) {
    STATS.delete(handle);
    REVISIONS.delete(handle);
    DIRTY.delete(handle);
    SAVED.delete(handle);
}

/**
 * Authoritatively replaces a handle's in-memory stats from storage, dropping
 * any unsaved pre-restore state. Evicts the handle when storage returns `null`.
 *
 * @param {string} handle
 */
export async function replaceStatsFromStorage(handle) {
    const stats = await getStatsRepo().get(handle);
    if (stats == null) {
        evictStatsForHandle(handle);
        return;
    }
    setSavedStats(handle, stats);
}

/**
 * Save the in-memory stats of one user when they changed since the last
 * save. The check is repeated inside the gate, because a sync that held
 * the gate meanwhile may have reloaded the stats from its `stats.json`.
 *
 * @param {{ handle: string, userRoot: string }} owner
 * @param {{ dirty?: boolean }} [options] `dirty: false` when the save is part of a sync
 */
export async function flushStatsForHandle({ handle, userRoot }, { dirty = true } = {}) {
    if (!DIRTY.has(handle)) return;
    await runGatedWrite({ handle, userRoot }, () => serializeSave(handle, async () => {
        if (!DIRTY.has(handle)) return;
        const revision = REVISIONS.get(handle);
        // Callers hold references to the cached object and can change it during the save.
        const snapshot = structuredClone(STATS.get(handle));
        await getStatsRepo().save(handle, snapshot);
        if (REVISIONS.get(handle) === revision) DIRTY.delete(handle);
        SAVED.set(handle, snapshot);
    }), { dirty });
}

/**
 * Flushes unsaved stats for every active user handle and rethrows any failure
 * so migration callers cannot proceed with silently dropped stats.
 */
export async function flushAllStats() {
    const userHandles = await getAllUserHandles();
    const failures = [];
    for (const handle of userHandles) {
        try {
            await flushStatsForHandle({ handle, userRoot: getUserDirectories(handle).root });
        } catch (error) {
            failures.push(error);
        }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new globalThis.AggregateError(failures, 'Failed to flush stats for multiple users');
}

/**
 * Authoritatively reloads stats from storage for every active user handle and
 * evicts any cached handle no longer returned by `getAllUserHandles()`.
 */
export async function replaceAllStatsFromStorage() {
    const userHandles = await getAllUserHandles();
    const activeHandles = new Set(userHandles);
    for (const handle of new Set([...STATS.keys(), ...REVISIONS.keys(), ...DIRTY, ...SAVED.keys()])) {
        if (!activeHandles.has(handle)) {
            evictStatsForHandle(handle);
        }
    }
    const failures = [];
    for (const handle of userHandles) {
        try {
            await replaceStatsFromStorage(handle);
        } catch (error) {
            failures.push(error);
        }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new globalThis.AggregateError(failures, 'Failed to reload stats for multiple users');
}

/**
 * Replace the in-memory stats of one user with the saved ones, so a
 * pending save does not overwrite what a sync wrote. Stats updated since
 * the last save are merged over the saved ones and stay unsaved, so the
 * next flush saves the merge. When storage returns `null` with no unsaved
 * local changes, all in-memory maps for the handle are evicted.
 *
 * @param {string} handle
 */
export async function reloadStatsForHandle(handle) {
    const stats = await getStatsRepo().get(handle);
    if (stats == null) {
        if (!DIRTY.has(handle)) {
            evictStatsForHandle(handle);
        }
        return;
    }
    if (DIRTY.has(handle)) {
        STATS.set(handle, mergeStatsDocuments(SAVED.get(handle), STATS.get(handle), stats));
        REVISIONS.set(handle, ++lastRevision);
        SAVED.set(handle, structuredClone(normalizeStats(stats)));
    } else {
        setSavedStats(handle, stats);
    }
}

/**
 * Save the in-memory stats before a sync snapshots them, and reload them
 * after a sync changed `stats.json`.
 *
 * @returns {() => void} unregisters the hooks
 */
export function registerStatsSyncHooks() {
    return registerSyncHooks({
        beforeSnapshot: owner => flushStatsForHandle(owner, { dirty: false }),
        afterReconcile: (owner, report) => (report.written.includes('stats.json') || report.deleted.includes('stats.json'))
            ? reloadStatsForHandle(owner.handle)
            : undefined,
    });
}

/**
 * Saves the current state of charStats to storage, only if the data has changed since the last save.
 */
async function saveStatsToFile() {
    const userHandles = await getAllUserHandles();
    for (const handle of userHandles) {
        try {
            await flushStatsForHandle({ handle, userRoot: getUserDirectories(handle).root });
        } catch (error) {
            console.error('Failed to save stats to file.', error);
        }
    }
}

/**
 * Attempts to save charStats to storage on process exit.
 * If an error occurs during the write, it logs the error before exiting.
 */
export async function onExit() {
    try {
        await saveStatsToFile();
    } catch (err) {
        console.error('Failed to write stats to file:', err);
    }
}

/**
 * Calculates the time difference between two dates.
 *
 * @param {string} gen_started - The start time in ISO 8601 format.
 * @param {string} gen_finished - The finish time in ISO 8601 format.
 * @returns {number} - The difference in time in milliseconds.
 */
function calculateGenTime(gen_started, gen_finished) {
    const startDate = new Date(gen_started);
    const endDate = new Date(gen_finished);
    return Number(endDate) - Number(startDate);
}

/**
 * Counts the number of words in a string.
 *
 * @param {string} str - The string to count words in.
 * @returns {number} - The number of words in the string.
 */
function countWordsInString(str) {
    const match = str.match(/\b\w+\b/g);
    return match ? match.length : 0;
}

/**
 * Calculates statistics for a given character chat directory via ChatRepo so
 * every storage engine returns identical aggregates.
 *
 * @param {string} handle User handle (storage scope).
 * @param {string} item Avatar file name with `.png` suffix.
 * @returns {Promise<object>} Stats object keyed by character.
 */
const calculateStats = async (handle, item) => {
    const charDir = item.replace(/\.png$/i, '');
    const stats = {
        total_gen_time: 0,
        user_word_count: 0,
        non_user_word_count: 0,
        user_msg_count: 0,
        non_user_msg_count: 0,
        total_swipe_count: 0,
        chat_size: 0,
        date_last_chat: 0,
        date_first_chat: new Date('9999-12-31T23:59:59.999Z').getTime(),
    };
    const uniqueGenStartTimes = new Set();

    const entries = await getChatRepo().listForCharacter(handle, charDir);

    for (const entry of entries) {
        const chatName = entry.key.name;
        let chat;
        try {
            chat = await getChatRepo().get(handle, charDir, chatName);
        } catch (err) {
            if (err instanceof UnreadableResourceError) {
                console.warn(`calculateStats: skipping unreadable chat ${charDir}/${chatName}`, err?.message || err);
                continue;
            }
            throw err;
        }
        if (chat == null || !Array.isArray(chat.body)) continue;
        stats.chat_size += calculateChatByteSize(chat);
        const result = calculateTotalGenTimeAndWordCountFromBody(
            chat.body,
            uniqueGenStartTimes,
        );
        stats.total_gen_time += result.totalGenTime || 0;
        stats.user_word_count += result.userWordCount || 0;
        stats.non_user_word_count += result.nonUserWordCount || 0;
        stats.user_msg_count += result.userMsgCount || 0;
        stats.non_user_msg_count += result.nonUserMsgCount || 0;
        stats.total_swipe_count += result.totalSwipeCount || 0;
        const updatedAtMs = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
            ? normalizeChatTimestampMs(entry.updatedAt)
            : 0;
        const createdAtMs = typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
            ? normalizeChatTimestampMs(entry.createdAt)
            : 0;
        if (updatedAtMs > stats.date_last_chat) stats.date_last_chat = updatedAtMs;
        if (createdAtMs > 0 && createdAtMs < stats.date_first_chat) stats.date_first_chat = createdAtMs;
    }
    if (stats.date_first_chat > Date.now()) stats.date_first_chat = 0;
    return { [getCharacterStatsKey(item)]: stats };
};

/**
 * In-memory equivalent of the legacy jsonl-streaming calculation that accepts
 * the full body array directly. Every stored reply of a message counts once,
 * whichever swipe is selected. A message that repeats an earlier text is skipped.
 *
 * @param {object[]} body Chat messages
 * @param {Set<string>} uniqueGenStartTimes Hashes of the message texts counted so far, updated in place
 * @returns {{ totalGenTime: number, userWordCount: number, nonUserWordCount: number, userMsgCount: number, nonUserMsgCount: number, totalSwipeCount: number }}
 */
export function calculateTotalGenTimeAndWordCountFromBody(body, uniqueGenStartTimes) {
    let totalGenTime = 0;
    let userWordCount = 0;
    let nonUserWordCount = 0;
    let nonUserMsgCount = 0;
    let userMsgCount = 0;
    let totalSwipeCount = 0;
    for (const json of body) {
        if (!json || typeof json !== 'object') continue;
        if (json.mes && typeof json.mes === 'string') {
            const hash = crypto.createHash('sha256').update(json.mes).digest('hex');
            if (uniqueGenStartTimes.has(hash)) continue;
            uniqueGenStartTimes.add(hash);
        }

        // `mes` and the timings of the message itself belong to the selected swipe.
        const swipes = Array.isArray(json.swipes) ? json.swipes : [];
        const swipeInfo = Array.isArray(json.swipe_info) ? json.swipe_info : [];
        const selected = Number.isInteger(json.swipe_id) && json.swipe_id >= 0 && json.swipe_id < swipes.length
            ? json.swipe_id
            : Math.max(0, swipes.indexOf(json.mes));
        const isOtherReply = (_, index) => index !== selected;

        const replies = [json.mes, ...swipes.filter(isOtherReply)].filter(text => typeof text === 'string');
        const wordCount = replies.reduce((total, text) => total + countWordsInString(text), 0);
        const extraSwipes = Math.max(0, replies.length - 1);
        if (json.is_user) {
            userWordCount += wordCount;
            userMsgCount += replies.length;
        } else {
            nonUserWordCount += wordCount;
            nonUserMsgCount += replies.length;
            totalSwipeCount += extraSwipes;
        }

        // Take both times from one place: a start and a finish of different replies do not belong together.
        const timings = json.gen_started && json.gen_finished ? json : swipeInfo[selected];
        if (timings?.gen_started && timings.gen_finished) {
            const genTime = calculateGenTime(timings.gen_started, timings.gen_finished);
            // Without `swipe_info`, assume that the other swipes took as long as this one.
            totalGenTime += json.swipe_info ? genTime : genTime * (1 + extraSwipes);
        }
        for (const info of swipeInfo.filter(isOtherReply)) {
            if (info?.gen_started && info.gen_finished) {
                totalGenTime += calculateGenTime(info.gen_started, info.gen_finished);
            }
        }
    }
    return { totalGenTime, userWordCount, nonUserWordCount, userMsgCount, nonUserMsgCount, totalSwipeCount };
}
