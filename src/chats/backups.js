import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import sanitize from 'sanitize-filename';

import {
    createDrainingThrottle,
    generateTimestamp,
    getConfigValue,
    getTimestampedBackupPattern,
    removeOldBackups,
    tryWriteFileSync,
} from '../util.js';
import { applyIntegrityToMetadata } from './transforms.js';

export const CHAT_BACKUPS_PREFIX = 'chat_';
export const CHAT_PRE_OVERWRITE_BACKUP_PREFIX = 'chat_pre_overwrite_';
export const DEFAULT_CHAT_BACKUP_THROTTLE_INTERVAL_MS = 600_000;

function isChatBackupEnabled() {
    return !!getConfigValue('backups.chat.enabled', true, 'boolean');
}

function getMaxTotalChatBackups() {
    return Number(getConfigValue('backups.chat.maxTotalBackups', -1, 'number'));
}

function getChatBackupThrottleInterval() {
    const value = Number(getConfigValue('backups.chat.throttleInterval', DEFAULT_CHAT_BACKUP_THROTTLE_INTERVAL_MS, 'number'));
    return Number.isFinite(value) && value >= 0 ? value : DEFAULT_CHAT_BACKUP_THROTTLE_INTERVAL_MS;
}

/**
 * Reads `backups.chat.checkIntegrity` dynamically on each check.
 * @returns {boolean}
 */
export function isChatIntegrityCheckEnabled() {
    return !!getConfigValue('backups.chat.checkIntegrity', true, 'boolean');
}

/**
 * Builds a stable filename key for a chat's backups.
 * Non-ASCII names include a short SHA-256 hash suffix so distinct CJK names do
 * not collapse onto the same sanitized underscore key and share one quota.
 * @param {string} name The name of the chat.
 * @returns {string} Sanitized filename key for backup files.
 */
export function getBackupKey(name) {
    const sanitized = sanitize(name).replace(/[^a-z0-9]/gi, '_').toLowerCase();
    if (/[^\x20-\x7E]/.test(name)) {
        const hash = crypto.createHash('sha256').update(name).digest('hex').slice(0, 8);
        return `${sanitized}_${hash}`;
    }
    return sanitized;
}

function getLatestChatBackupPath(directory, prefix) {
    let entries;
    try {
        entries = fs.readdirSync(directory);
    } catch (err) {
        if (err?.code === 'ENOENT') return null;
        throw err;
    }
    const pattern = getTimestampedBackupPattern(prefix, '.jsonl');
    let latest = null;
    for (const name of entries) {
        if (pattern.test(name) && (latest === null || name > latest)) {
            latest = name;
        }
    }
    return latest ? path.join(directory, latest) : null;
}

function isDuplicateChatBackup(directory, prefix, currentSerialized) {
    const latestPath = getLatestChatBackupPath(directory, prefix);
    if (!latestPath) return false;
    try {
        const stat = fs.statSync(latestPath);
        const currentBuffer = Buffer.from(currentSerialized, 'utf8');
        if (stat.size !== currentBuffer.length) return false;
        const existingBuffer = fs.readFileSync(latestPath);
        return existingBuffer.equals(currentBuffer);
    } catch {
        return false;
    }
}

function serializeChatBackup({ header, body, integrity }) {
    const headerWithIntegrity = {
        ...(header ?? {}),
        chat_metadata: applyIntegrityToMetadata(header?.chat_metadata, integrity),
    };
    return [headerWithIntegrity, ...(Array.isArray(body) ? body : [])]
        .map(m => JSON.stringify(m))
        .join('\n');
}

function writeChatBackupPayload(directory, name, data, backupPrefix = CHAT_BACKUPS_PREFIX, { deduplicate = false } = {}) {
    try {
        if (!isChatBackupEnabled()) {
            return;
        }
        if (!fs.existsSync(directory)) {
            console.error(`The chat couldn't be backed up because no directory exists at ${directory}!`);
        }
        const key = getBackupKey(name);
        const filePrefix = `${backupPrefix}${key}_`;

        if (deduplicate && isDuplicateChatBackup(directory, filePrefix, data)) {
            return;
        }

        const backupFile = path.join(directory, `${filePrefix}${generateTimestamp()}.jsonl`);

        tryWriteFileSync(backupFile, data);
        removeOldBackups(directory, filePrefix, null, '.jsonl');
        const maxTotalChatBackups = getMaxTotalChatBackups();
        if (isNaN(maxTotalChatBackups) || maxTotalChatBackups < 0) {
            return;
        }
        removeOldBackups(directory, CHAT_BACKUPS_PREFIX, maxTotalChatBackups, '.jsonl', { matchSubkeys: true });
    } catch (err) {
        console.error(`Could not backup chat for ${name}`, err);
    }
}

function executeLazyBackup(directory, name, payloadOrLoader, contextLabel) {
    if (!isChatBackupEnabled()) {
        return;
    }
    try {
        if (typeof payloadOrLoader === 'function') {
            const loaded = payloadOrLoader();
            if (loaded && typeof loaded.then === 'function') {
                return loaded.then((resolved) => {
                    if (!resolved) return;
                    const jsonlData = serializeChatBackup(resolved);
                    writeChatBackupPayload(directory, name, jsonlData, CHAT_BACKUPS_PREFIX, { deduplicate: true });
                }).catch((backupErr) => {
                    console.error(`Chat backup after ${contextLabel} failed`, backupErr);
                });
            }
            if (!resolvedOrEmpty(loaded)) return;
            const jsonlData = serializeChatBackup(loaded);
            writeChatBackupPayload(directory, name, jsonlData, CHAT_BACKUPS_PREFIX, { deduplicate: true });
            return;
        }
        if (!payloadOrLoader) return;
        const jsonlData = serializeChatBackup(payloadOrLoader);
        writeChatBackupPayload(directory, name, jsonlData, CHAT_BACKUPS_PREFIX, { deduplicate: true });
    } catch (backupErr) {
        console.error(`Chat backup after ${contextLabel} failed`, backupErr);
    }
}

function resolvedOrEmpty(val) {
    return val != null && typeof val === 'object';
}

/**
 * @type {Map<string, Map<string, { run: Function, flush: () => unknown, cancel: () => void, interval: number, inFlight: Set<Promise<unknown>> }>>}
 */
const backupFunctions = new Map();

function getBackupEntry(handle, name, directory) {
    let functions = backupFunctions.get(directory);
    if (!functions) {
        functions = new Map();
        backupFunctions.set(directory, functions);
    }
    const key = JSON.stringify([handle, name]);
    const existing = functions.get(key);
    if (!isChatBackupEnabled()) {
        existing?.cancel();
        functions.delete(key);
        return null;
    }
    const currentInterval = getChatBackupThrottleInterval();
    if (!existing || existing.interval !== currentInterval) {
        existing?.cancel();
        const inFlight = new Set();
        const trackInvocation = (dir, backupName, payloadOrLoader, contextLabel) => {
            const maybePromise = executeLazyBackup(dir, backupName, payloadOrLoader, contextLabel);
            if (maybePromise && typeof maybePromise.then === 'function') {
                inFlight.add(maybePromise);
                maybePromise.finally(() => inFlight.delete(maybePromise));
            }
            return maybePromise;
        };
        if (currentInterval === 0) {
            const entry = {
                run: trackInvocation,
                flush: () => (inFlight.size > 0 ? Promise.allSettled([...inFlight]) : undefined),
                cancel: () => { },
                interval: 0,
                inFlight,
            };
            functions.set(key, entry);
            return entry;
        }
        let invocationSeq = 0;
        const throttle = createDrainingThrottle((dir, backupName, payloadOrLoader, contextLabel) => {
            invocationSeq += 1;
            return { seq: invocationSeq, promise: trackInvocation(dir, backupName, payloadOrLoader, contextLabel) };
        }, currentInterval);
        const entry = {
            run: (dir, backupName, payloadOrLoader, contextLabel) => {
                const beforeSeq = invocationSeq;
                const result = throttle.run(dir, backupName, payloadOrLoader, contextLabel);
                // Only await when this call actually fired immediately (leading edge);
                // throttled cooldown calls return immediately without waiting on stale promises.
                if (result && result.seq !== beforeSeq) {
                    return result.promise;
                }
                return undefined;
            },
            flush: () => {
                const flushed = throttle.flush();
                const promises = [...inFlight];
                if (flushed?.promise && typeof flushed.promise.then === 'function' && !inFlight.has(flushed.promise)) {
                    promises.push(flushed.promise);
                }
                return promises.length > 0 ? Promise.allSettled(promises) : undefined;
            },
            cancel: () => throttle.cancel(),
            interval: currentInterval,
            inFlight,
        };
        functions.set(key, entry);
        return entry;
    }
    return existing;
}

/**
 * Flushes pending throttled chat backups and releases timers for `directory`.
 * Returns a Promise when any flushed lazy backup is asynchronous.
 * @param {string} directory The backup directory being closed.
 */
export function flushChatBackups(directory) {
    const functions = backupFunctions.get(directory);
    if (!functions) {
        return;
    }
    const pending = [];
    for (const [key, entry] of functions) {
        const res = entry.flush();
        if (res && typeof res.then === 'function') {
            pending.push(res);
        }
        functions.delete(key);
    }
    backupFunctions.delete(directory);
    if (pending.length > 0) {
        return Promise.allSettled(pending).then(() => undefined);
    }
}

/**
 * Schedules a throttled, lazy chat backup into `backupDirectory`.
 * Neither `loadChat` nor JSONL serialization executes during throttle cooldown;
 * they run only when a backup window actually fires.
 *
 * @param {object} params
 * @param {string} params.handle User handle.
 * @param {string} params.backupName Character directory name or group chat id.
 * @param {string} params.backupDirectory Target backups directory.
 * @param {() => (Promise<{ header: object, body: object[], integrity?: string } | null> | { header: object, body: object[], integrity?: string } | null)} [params.loadChat]
 * @param {object} [params.header] Optional pre-loaded chat header (serialized lazily on fire).
 * @param {object[]} [params.body] Optional pre-loaded chat body (serialized lazily on fire).
 * @param {string} [params.integrity] Optional chat integrity slug.
 * @param {string} [params.contextLabel] Context label for error logging.
 */
export function scheduleChatBackup({
    handle,
    backupName,
    backupDirectory,
    loadChat,
    header,
    body,
    integrity,
    contextLabel = 'write',
} = {}) {
    if (!handle || !backupName || !backupDirectory) {
        return;
    }
    try {
        const entry = getBackupEntry(handle, backupName, backupDirectory);
        if (!entry || !isChatBackupEnabled()) {
            return;
        }
        const payloadOrLoader = typeof loadChat === 'function'
            ? loadChat
            : { header, body, integrity };
        return entry.run(backupDirectory, backupName, payloadOrLoader, contextLabel);
    } catch (backupErr) {
        console.error(`Chat backup after ${contextLabel} failed`, backupErr);
    }
}

/**
 * Writes a chat backup synchronously without going through the per-chat throttle.
 * @param {string} directory Target backups directory.
 * @param {string} name Character directory name or group chat id.
 * @param {string} data Serialized JSONL chat payload.
 * @param {string} [backupPrefix] Filename prefix for the backup file.
 */
export function backupChatSync(directory, name, data, backupPrefix = CHAT_BACKUPS_PREFIX) {
    writeChatBackupPayload(directory, name, data, backupPrefix, { deduplicate: false });
}

/**
 * Synchronously writes a pre-overwrite snapshot of an existing chat before a
 * forced save replaces it, bypassing backup throttling so the snapshot is
 * guaranteed to be on disk before the overwrite.
 * @param {object} params
 * @param {string} params.backupName Character directory name or group chat id.
 * @param {string} params.backupDirectory Target backups directory.
 * @param {object} params.header Existing chat header object.
 * @param {object[]} params.body Existing chat message array.
 * @param {string} [params.integrity] Existing chat integrity slug.
 * @param {string} [params.contextLabel] Context label for error logging.
 */
export function snapshotChatBeforeOverwrite({
    backupName,
    backupDirectory,
    header,
    body,
    integrity,
    contextLabel = 'overwrite',
} = {}) {
    if (!backupName || !backupDirectory || !isChatBackupEnabled()) {
        return;
    }
    try {
        const jsonlData = serializeChatBackup({ header, body, integrity });
        writeChatBackupPayload(backupDirectory, backupName, jsonlData, CHAT_PRE_OVERWRITE_BACKUP_PREFIX, { deduplicate: false });
    } catch (backupErr) {
        console.error(`Pre-overwrite chat snapshot before ${contextLabel} failed`, backupErr);
    }
}

process.on('exit', () => {
    for (const directory of backupFunctions.keys()) {
        flushChatBackups(directory);
    }
});
