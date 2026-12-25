import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

const CHAT_BACKUP_REGEX = /^chat_(?:pre_overwrite_)?(.+)_(\d{8}-\d{6})\.jsonl$/;
const SETTINGS_TIMESTAMP_REGEX = /^(\d{8}-\d{6})\.json$/;

/**
 * @typedef {object} ParsedBackupName
 * @property {string} groupKey Logical group identifier (character/group key or 'settings')
 * @property {string} timestamp Timestamp suffix (`YYYYMMDD-HHMMSS`)
 */

/**
 * @typedef {object} BackupEntry
 * @property {string} name File basename
 * @property {string} groupKey Logical group identifier
 * @property {string} timestamp Timestamp suffix (`YYYYMMDD-HHMMSS`)
 * @property {number} mtimeMs File modification timestamp in milliseconds
 * @property {number} size File size in bytes
 * @property {string} [path] Full path on disk
 */

/**
 * Parses a native SillyTavern chat backup filename (`chat_<key>_<YYYYMMDD-HHMMSS>.jsonl`
 * or `chat_pre_overwrite_<key>_<YYYYMMDD-HHMMSS>.jsonl`).
 * Returns `null` for non-native or manually renamed files so pruning never touches them.
 *
 * @param {string} fileName File basename
 * @returns {ParsedBackupName | null} Parsed group key and timestamp, or null
 */
export function parseChatBackupFileName(fileName) {
    if (typeof fileName !== 'string' || !fileName) {
        return null;
    }
    const match = CHAT_BACKUP_REGEX.exec(fileName);
    if (!match) {
        return null;
    }
    return {
        groupKey: match[1],
        timestamp: match[2],
    };
}

/**
 * Parses a native SillyTavern settings backup filename (`settings_<handle>_<YYYYMMDD-HHMMSS>.json`).
 * Only files belonging to `handle` match; all other files return `null`.
 *
 * @param {string} fileName File basename
 * @param {string} handle User handle
 * @returns {ParsedBackupName | null} Parsed group key and timestamp, or null
 */
export function parseSettingsBackupFileName(fileName, handle) {
    if (typeof fileName !== 'string' || typeof handle !== 'string' || !fileName || !handle) {
        return null;
    }
    const prefix = `settings_${handle}_`;
    if (!fileName.startsWith(prefix)) {
        return null;
    }
    const suffix = fileName.slice(prefix.length);
    const match = SETTINGS_TIMESTAMP_REGEX.exec(suffix);
    if (!match) {
        return null;
    }
    return {
        groupKey: 'settings',
        timestamp: match[1],
    };
}

/**
 * Orders backup entries newest-first: `mtimeMs` descending, tie-breaking by
 * filename timestamp descending and then filename descending.
 *
 * @param {{ mtimeMs: number, timestamp?: string, name: string }} a First entry
 * @param {{ mtimeMs: number, timestamp?: string, name: string }} b Second entry
 * @returns {number} Comparator result
 */
export function compareBackupEntriesNewestFirst(a, b) {
    const mtimeDiff = (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0);
    if (mtimeDiff !== 0) {
        return mtimeDiff;
    }
    const tsA = typeof a.timestamp === 'string' ? a.timestamp : '';
    const tsB = typeof b.timestamp === 'string' ? b.timestamp : '';
    if (tsA !== tsB) {
        return tsB.localeCompare(tsA);
    }
    return String(b.name || '').localeCompare(String(a.name || ''));
}

/**
 * Validates pruning retention parameters strictly.
 * @param {number} keepPerGroup Retention limit per group
 * @param {number} maxTotal Optional overall cap (-1 for unlimited)
 */
function assertPruneLimits(keepPerGroup, maxTotal) {
    if (typeof keepPerGroup !== 'number' || !Number.isInteger(keepPerGroup) || keepPerGroup < 0) {
        throw new RangeError(`keepPerGroup must be a non-negative integer, received: ${keepPerGroup}`);
    }
    if (typeof maxTotal !== 'number' || !Number.isInteger(maxTotal) || maxTotal < -1) {
        throw new RangeError(`maxTotal must be -1 or a non-negative integer, received: ${maxTotal}`);
    }
}

/**
 * Plans which backup entries to keep and which to remove according to
 * per-group retention and an optional global cap across all groups.
 *
 * @template {BackupEntry} T
 * @param {T[]} entries Matched backup entries
 * @param {{ keepPerGroup: number, maxTotal?: number }} options Retention options
 * @returns {{ keep: T[], remove: T[], freedBytes: number }} Planned keep/remove lists and bytes to free
 */
export function planBackupPrune(entries, options) {
    const keepPerGroup = options?.keepPerGroup;
    const maxTotal = options?.maxTotal ?? -1;
    assertPruneLimits(keepPerGroup, maxTotal);

    /** @type {Map<string, T[]>} */
    const byGroup = new Map();
    for (const entry of entries) {
        let list = byGroup.get(entry.groupKey);
        if (!list) {
            list = [];
            byGroup.set(entry.groupKey, list);
        }
        list.push(entry);
    }

    /** @type {T[]} */
    let keep = [];
    /** @type {T[]} */
    const remove = [];

    for (const groupEntries of byGroup.values()) {
        groupEntries.sort(compareBackupEntriesNewestFirst);
        keep.push(...groupEntries.slice(0, keepPerGroup));
        remove.push(...groupEntries.slice(keepPerGroup));
    }

    if (maxTotal >= 0 && keep.length > maxTotal) {
        keep.sort(compareBackupEntriesNewestFirst);
        remove.push(...keep.slice(maxTotal));
        keep = keep.slice(0, maxTotal);
    }

    keep.sort(compareBackupEntriesNewestFirst);
    remove.sort(compareBackupEntriesNewestFirst);

    const freedBytes = remove.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0);
    return { keep, remove, freedBytes };
}

/**
 * Scans `backupsDir` for regular files matching `parseFn`.
 * Missing directories (`ENOENT`) yield an empty array; all other errors propagate.
 *
 * @param {string} backupsDir Path to backups directory
 * @param {(fileName: string) => ParsedBackupName | null} parseFn Filename parser
 * @returns {Promise<BackupEntry[]>} Matched entries with file metadata
 */
async function scanBackupEntries(backupsDir, parseFn) {
    let dirEntries;
    try {
        dirEntries = await fsPromises.readdir(backupsDir, { withFileTypes: true });
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return [];
        }
        throw error;
    }

    /** @type {BackupEntry[]} */
    const matched = [];
    for (const dirent of dirEntries) {
        if (!dirent.isFile()) {
            continue;
        }
        const parsed = parseFn(dirent.name);
        if (!parsed) {
            continue;
        }
        const fullPath = path.join(backupsDir, dirent.name);
        let stats;
        try {
            stats = await fsPromises.stat(fullPath);
        } catch (error) {
            if (error?.code === 'ENOENT') {
                continue;
            }
            throw error;
        }
        matched.push({
            name: dirent.name,
            groupKey: parsed.groupKey,
            timestamp: parsed.timestamp,
            mtimeMs: stats.mtimeMs,
            size: stats.size,
            path: fullPath,
        });
    }

    return matched;
}

/**
 * Deletes planned backup files (unless `dryRun` is true).
 * Ignores `ENOENT` if a file disappeared concurrently; propagates all other errors.
 *
 * @param {BackupEntry[]} toRemove Planned removals
 * @param {boolean} dryRun Preview only when true
 * @returns {Promise<{ deletedCount: number, freedBytes: number }>} Actually deleted (or previewed) totals
 */
async function executeRemovals(toRemove, dryRun) {
    if (dryRun) {
        return {
            deletedCount: toRemove.length,
            freedBytes: toRemove.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0),
        };
    }

    let deletedCount = 0;
    let freedBytes = 0;
    for (const entry of toRemove) {
        try {
            await fsPromises.unlink(entry.path);
            deletedCount += 1;
            freedBytes += Number(entry.size) || 0;
        } catch (error) {
            if (error?.code === 'ENOENT') {
                continue;
            }
            throw error;
        }
    }
    return { deletedCount, freedBytes };
}

/**
 * Prunes native chat backup files in a single user's backups directory.
 *
 * @param {string} backupsDir Path to user's backups directory
 * @param {{ keepPerGroup: number, maxTotal?: number, dryRun?: boolean }} options Pruning options
 * @returns {Promise<{ dryRun: boolean, deletedCount: number, freedBytes: number, keptCount: number }>} Prune result
 */
export async function pruneChatBackupsDirectory(backupsDir, options) {
    const keepPerGroup = options?.keepPerGroup;
    const maxTotal = options?.maxTotal ?? -1;
    const dryRun = Boolean(options?.dryRun);
    assertPruneLimits(keepPerGroup, maxTotal);

    const entries = await scanBackupEntries(backupsDir, parseChatBackupFileName);
    const plan = planBackupPrune(entries, { keepPerGroup, maxTotal });
    const removed = await executeRemovals(plan.remove, dryRun);

    return {
        dryRun,
        deletedCount: removed.deletedCount,
        freedBytes: removed.freedBytes,
        keptCount: plan.keep.length,
    };
}

/**
 * Prunes both native chat backups and native settings backups in a single user's backups directory.
 *
 * @param {string} backupsDir Path to user's backups directory
 * @param {string} handle User handle
 * @param {{ keepPerGroup: number, maxTotalChatBackups?: number, dryRun?: boolean }} options Pruning options
 * @returns {Promise<{
 *   dryRun: boolean,
 *   deletedCount: number,
 *   freedBytes: number,
 *   chatDeletedCount: number,
 *   settingsDeletedCount: number,
 *   keptChatCount: number,
 *   keptSettingsCount: number,
 * }>} Prune result
 */
export async function pruneUserBackupsDirectory(backupsDir, handle, options) {
    const keepPerGroup = options?.keepPerGroup;
    const maxTotalChatBackups = options?.maxTotalChatBackups ?? -1;
    const dryRun = Boolean(options?.dryRun);
    assertPruneLimits(keepPerGroup, maxTotalChatBackups);

    const chatEntries = await scanBackupEntries(backupsDir, parseChatBackupFileName);
    const settingsEntries = await scanBackupEntries(backupsDir, name => parseSettingsBackupFileName(name, handle));

    const chatPlan = planBackupPrune(chatEntries, { keepPerGroup, maxTotal: maxTotalChatBackups });
    const settingsPlan = planBackupPrune(settingsEntries, { keepPerGroup, maxTotal: -1 });

    const chatRemoved = await executeRemovals(chatPlan.remove, dryRun);
    const settingsRemoved = await executeRemovals(settingsPlan.remove, dryRun);

    return {
        dryRun,
        deletedCount: chatRemoved.deletedCount + settingsRemoved.deletedCount,
        freedBytes: chatRemoved.freedBytes + settingsRemoved.freedBytes,
        chatDeletedCount: chatRemoved.deletedCount,
        settingsDeletedCount: settingsRemoved.deletedCount,
        keptChatCount: chatPlan.keep.length,
        keptSettingsCount: settingsPlan.keep.length,
    };
}

/**
 * Prunes native chat and settings backups across all provided user handles.
 *
 * @param {{
 *   handles: string[],
 *   getBackupsDir: (handle: string) => string,
 *   keepPerGroup: number,
 *   maxTotalChatBackups?: number,
 *   dryRun?: boolean,
 * }} options Multi-user pruning options
 * @returns {Promise<{
 *   dryRun: boolean,
 *   deletedCount: number,
 *   freedBytes: number,
 *   chatDeletedCount: number,
 *   settingsDeletedCount: number,
 *   usersProcessed: number,
 * }>} Aggregated prune summary
 */
export async function pruneAllUsersBackups(options) {
    const handles = Array.isArray(options?.handles) ? options.handles : [];
    const getBackupsDir = options?.getBackupsDir;
    if (typeof getBackupsDir !== 'function') {
        throw new TypeError('getBackupsDir must be a function');
    }
    const keepPerGroup = options?.keepPerGroup;
    const maxTotalChatBackups = options?.maxTotalChatBackups ?? -1;
    const dryRun = Boolean(options?.dryRun);
    assertPruneLimits(keepPerGroup, maxTotalChatBackups);

    let deletedCount = 0;
    let freedBytes = 0;
    let chatDeletedCount = 0;
    let settingsDeletedCount = 0;

    for (const handle of handles) {
        const backupsDir = getBackupsDir(handle);
        const result = await pruneUserBackupsDirectory(backupsDir, handle, {
            keepPerGroup,
            maxTotalChatBackups,
            dryRun,
        });
        deletedCount += result.deletedCount;
        freedBytes += result.freedBytes;
        chatDeletedCount += result.chatDeletedCount;
        settingsDeletedCount += result.settingsDeletedCount;
    }

    return {
        dryRun,
        deletedCount,
        freedBytes,
        chatDeletedCount,
        settingsDeletedCount,
        usersProcessed: handles.length,
    };
}
