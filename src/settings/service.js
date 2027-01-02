import { Buffer } from 'node:buffer';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import bytes from 'bytes';
import _ from 'lodash';
import writeFileAtomic from 'write-file-atomic';

import { getDefaultPresetFile } from '../content-seeding/index.js';
import { NotFoundError, UnreadableResourceError } from '../storage/errors.js';
import { getNamedDocRepo, getPresetRepo, getSettingsRepo, getWorldInfoRepo, isReadOnly } from '../storage/index.js';
import { isPlainRecord } from '../storage/json-utils.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { applyJsonPatch } from '../storage/repositories/json-patch.js';
import { withOptionalSyncGate } from '../trash/service.js';
import { loadThemesForSettings } from '../themes/service.js';
import { ensureLegacyThemesMigrated, invalidateLegacyThemeMigration } from '../themes/theme-migration.js';
import { getAllUserHandles, getUserDirectories } from '../users.js';
import { createDrainingThrottle, generateTimestamp, getConfigValue, getTimestampedBackupPattern, removeOldBackups } from '../util.js';
import { SettingsNotFoundError, SettingsValidationError } from './errors.js';

const ENABLE_ACCOUNTS = !!getConfigValue('enableUserAccounts', false, 'boolean');

// 10 minutes
const AUTOSAVE_INTERVAL = 10 * 60 * 1000;

/**
 * Autosave work belonging to a user data root and its storage repository.
 * @type {Map<string, {run: () => void, flush: () => void, finish: () => Promise<void>}>}
 */
const AUTOSAVE_FUNCTIONS = new Map();

/**
 * Active flush promises keyed by user data root so concurrent flush callers
 * still wait for retiring backups without re-exposing the retiring throttle.
 * @type {Map<string, Promise<void>>}
 */
const ACTIVE_FLUSHES = new Map();

function resolveOwner(owner) {
    const handle = String(owner?.handle || '').trim();
    if (!handle) {
        throw new SettingsValidationError('Invalid settings owner: missing handle.');
    }
    return {
        handle,
        directories: owner?.directories ?? null,
    };
}

/**
 * Resolves the client-side gzip request compression policy from config.yaml.
 * Read dynamically so config overrides in tests and restarts stay consistent.
 * @returns {{ enabled: boolean, minPayloadSize: number, maxPayloadSize: number, timeout: number }}
 */
export function getRequestCompressionConfig() {
    const enabled = !!getConfigValue('performance.requestCompression.enabled', false, 'boolean');
    const rawMin = getConfigValue('performance.requestCompression.minPayloadSize', '256kb');
    const rawMax = getConfigValue('performance.requestCompression.maxPayloadSize', '8mb');
    const parsedMin = typeof rawMin === 'number' ? rawMin : bytes.parse(String(rawMin));
    const parsedMax = typeof rawMax === 'number' ? rawMax : bytes.parse(String(rawMax));
    const parsedTimeout = Number(getConfigValue('performance.requestCompression.timeout', 4000, 'number'));
    return {
        enabled,
        minPayloadSize: Number.isFinite(parsedMin) && parsedMin >= 0 ? parsedMin : 262144,
        maxPayloadSize: Number.isFinite(parsedMax) && parsedMax >= 0 ? parsedMax : 8388608,
        timeout: Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 4000,
    };
}

/**
 * Gets backup file prefix for user settings.
 * @param {string} handle User handle
 * @returns {string} File prefix
 */
export function getSettingsBackupFilePrefix(handle) {
    return `settings_${handle}_`;
}

function assertSafeSnapshotName(handle, name) {
    const prefix = getSettingsBackupFilePrefix(handle);
    if (typeof name !== 'string'
        || !name
        || name === '.'
        || name === '..'
        || /[/\\\x00]/.test(name)
        || !name.startsWith(prefix)) {
        throw new SettingsValidationError('Invalid snapshot name');
    }
    return name;
}

function resolveSnapshotPath(directories, handle, name) {
    if (!directories?.backups) {
        throw new SettingsValidationError('Invalid settings owner: missing backups directory.');
    }
    const safeName = assertSafeSnapshotName(handle, name);
    const baseDir = path.resolve(directories.backups);
    const targetPath = path.resolve(baseDir, safeName);
    if (path.dirname(targetPath) !== baseDir) {
        throw new SettingsValidationError('Invalid snapshot name');
    }
    return targetPath;
}

/**
 * Triggers autosave for a user every 10 minutes.
 * @param {string} handle User handle
 * @param {object} userDirectories Per-user directory map
 * @returns {void}
 */
function triggerAutoSave(handle, userDirectories) {
    if (!userDirectories?.root || !userDirectories?.backups) {
        return;
    }
    let entry = AUTOSAVE_FUNCTIONS.get(userDirectories.root);
    if (!entry) {
        const directories = { root: userDirectories.root, backups: userDirectories.backups };
        const failures = [];
        let pendingWork = Promise.resolve();
        const throttle = createDrainingThrottle(() => {
            pendingWork = pendingWork.then(() => backupUserSettings(handle, directories, true)).catch(error => {
                failures.push(error);
                console.error(`Settings autosave failed at ${directories.root}:`, error);
            });
        }, AUTOSAVE_INTERVAL);
        entry = {
            ...throttle,
            finish: async () => {
                await pendingWork;
                if (failures.length === 1) throw failures[0];
                if (failures.length > 1) throw new globalThis.AggregateError(failures, `Settings autosaves failed at ${directories.root}`);
            },
        };
        AUTOSAVE_FUNCTIONS.set(directories.root, entry);
    }
    entry.run();
}

/**
 * Cancels the root's autosave timer and joins its admitted and pending writes.
 * @param {string} userRoot User data root being closed
 * @returns {Promise<void>}
 */
export async function flushSettingsBackups(userRoot) {
    const entry = AUTOSAVE_FUNCTIONS.get(userRoot);
    if (!entry) {
        const activeFlush = ACTIVE_FLUSHES.get(userRoot);
        if (activeFlush) {
            await activeFlush;
        }
        return;
    }
    // Detach before flushing so a concurrent triggerAutoSave creates a fresh
    // tracked entry rather than re-arming a timer on this retiring instance.
    AUTOSAVE_FUNCTIONS.delete(userRoot);
    entry.flush();
    const previousFlush = ACTIVE_FLUSHES.get(userRoot);
    const finishPromise = entry.finish();
    const combined = previousFlush
        ? Promise.allSettled([previousFlush, finishPromise]).then(() => finishPromise)
        : finishPromise;
    ACTIVE_FLUSHES.set(userRoot, combined);
    try {
        await combined;
    } finally {
        if (ACTIVE_FLUSHES.get(userRoot) === combined) {
            ACTIVE_FLUSHES.delete(userRoot);
        }
    }
}

/**
 * Cancels the root's pending autosave timer without triggering a new flush,
 * and waits for any already-running flush to settle.
 * @param {string} userRoot
 * @returns {Promise<void>}
 */
export async function cancelSettingsBackups(userRoot) {
    const entry = AUTOSAVE_FUNCTIONS.get(userRoot);
    if (entry) {
        AUTOSAVE_FUNCTIONS.delete(userRoot);
        entry.cancel();
        try {
            await entry.finish();
        } catch {
            // Discarding retiring autosave state during destructive reset/delete/overwrite
        }
    }
    const activeFlush = ACTIVE_FLUSHES.get(userRoot);
    if (activeFlush) {
        await activeFlush.catch(() => {});
    }
}

async function getLatestBackup(userDirectories, handle) {
    let entries;
    try {
        entries = await fsPromises.readdir(userDirectories.backups);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return null;
        }
        throw err;
    }
    const prefix = getSettingsBackupFilePrefix(handle);
    // Backup filenames embed a sortable timestamp: `${prefix}YYYYMMDD-HHmmss.json`.
    // Picking the lexicographically greatest name avoids a stat per backup file.
    const pattern = getTimestampedBackupPattern(prefix, '.json');
    let latestBackup = null;
    for (const name of entries) {
        if (pattern.test(name) && (latestBackup === null || name > latestBackup)) {
            latestBackup = name;
        }
    }
    return latestBackup ? path.join(userDirectories.backups, latestBackup) : null;
}

// Reuse two bounded buffers instead of materializing both the existing backup
// and the new settings as full UTF-8 buffers alongside the pretty-printed JSON.
// Compare bytes, not decoded text: malformed UTF-8 must never hide a new backup.
const BACKUP_COMPARE_CHARS = 64 * 1024;
async function matchesLargeBackup(filePath, text, size) {
    const expected = Buffer.allocUnsafe(BACKUP_COMPARE_CHARS * 3);
    const actual = Buffer.allocUnsafe(expected.length);
    const file = await fsPromises.open(filePath, 'r');
    try {
        let start = 0;
        while (start < text.length) {
            let end = Math.min(start + BACKUP_COMPARE_CHARS, text.length);
            // Encode a complete surrogate pair in the same chunk.
            const last = text.charCodeAt(end - 1);
            if (end < text.length && last >= 0xD800 && last <= 0xDBFF) end--;
            const length = expected.write(text.slice(start, end), 'utf8');
            let offset = 0;
            while (offset < length) {
                const { bytesRead } = await file.read(actual, offset, length - offset, null);
                if (!bytesRead) return false;
                offset += bytesRead;
            }
            if (expected.compare(actual, 0, length, 0, length) !== 0) return false;
            start = end;
        }
        return (await file.stat()).size === size;
    } finally {
        await file.close();
    }
}

async function isDuplicateBackup(userDirectories, handle, currentSerialized) {
    const latestBackup = await getLatestBackup(userDirectories, handle);
    if (!latestBackup) {
        return false;
    }
    try {
        const stat = await fsPromises.stat(latestBackup);
        if (stat.size !== Buffer.byteLength(currentSerialized, 'utf8')) {
            return false;
        }
        if (stat.size > BACKUP_COMPARE_CHARS * 3) {
            return await matchesLargeBackup(latestBackup, currentSerialized, stat.size);
        }
        const existingBuffer = await fsPromises.readFile(latestBackup);
        return existingBuffer.equals(Buffer.from(currentSerialized, 'utf8'));
    } catch {
        return false;
    }
}

async function backupUserSettings(handle, userDirectories, preventDuplicates, repo = getSettingsRepo()) {
    if (isReadOnly()) {
        return;
    }
    await withOptionalSyncGate({ handle, directories: userDirectories }, true, async () => {
        if (isReadOnly()) {
            return;
        }
        try {
            await fsPromises.stat(userDirectories.root);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                return;
            }
            throw err;
        }
        await fsPromises.mkdir(userDirectories.backups, { recursive: true });

        const settingsDoc = await repo.get(handle);
        if (settingsDoc == null) return;
        const serialized = JSON.stringify(settingsDoc, null, 4);

        if (preventDuplicates && await isDuplicateBackup(userDirectories, handle, serialized)) {
            return;
        }

        const backupFile = path.join(userDirectories.backups, `${getSettingsBackupFilePrefix(handle)}${generateTimestamp()}.json`);
        await writeFileAtomic(backupFile, serialized, { encoding: 'utf8' });
        removeOldBackups(userDirectories.backups, getSettingsBackupFilePrefix(handle), null, '.json');
    }, { dirty: false });
}

/**
 * Triggers an initial deduplicated settings backup across all registered users.
 * @returns {Promise<void>}
 */
export async function initSettingsBackups() {
    try {
        const userHandles = await getAllUserHandles();
        for (const handle of userHandles) {
            const userDirectories = getUserDirectories(handle);
            await backupUserSettings(handle, userDirectories, true);
        }
    } catch (err) {
        console.error('Could not backup settings file', err);
    }
}

function retainSelectedPresetContents(fileContents, fileNames, selectedName) {
    if (!Array.isArray(fileContents) || !Array.isArray(fileNames)) {
        return [];
    }
    return fileNames.map((name, index) => name === selectedName ? fileContents[index] : null);
}

async function presetsFromRepo(handle, apiId, { includeContents = true, selectedName = '' } = {}) {
    const repo = getPresetRepo();
    if (includeContents) {
        const docs = await repo.listWithDocs(handle, apiId);
        return {
            fileContents: docs.map((entry) => JSON.stringify(entry.doc)),
            fileNames: docs.map((entry) => entry.name),
        };
    }

    const entries = await repo.list(handle, apiId);
    const fileNames = entries
        .map((entry) => entry?.key?.name)
        .filter((name) => typeof name === 'string' && name.length > 0)
        .sort((a, b) => a.localeCompare(b));

    const fileContents = await Promise.all(fileNames.map(async (name) => {
        if (name !== selectedName) {
            return null;
        }
        try {
            const doc = await repo.get(handle, apiId, name);
            return doc == null ? null : JSON.stringify(doc);
        } catch (err) {
            if (err?.code === 'PRESET_DOCUMENT_INVALID' || err instanceof UnreadableResourceError) {
                console.warn(`[settings] skipping unreadable selected preset ${apiId}/${name}:`, err.message);
                return null;
            }
            throw err;
        }
    }));
    return { fileContents, fileNames };
}

async function namedDocsFromRepo(handle, bucket) {
    const entries = await getNamedDocRepo().listWithDocs(handle, bucket);
    return entries.map((e) => {
        if (isPlainRecord(e.doc)) {
            if (typeof e.doc.name !== 'string' || !e.doc.name) {
                return { ...e.doc, name: e.name };
            }
            return e.doc;
        }
        return { name: e.name };
    });
}

/**
 * Reads the current settings document for `owner` without seeding or migrating.
 * @param {{ handle: string, directories?: object }} owner
 * @returns {Promise<Record<string, any> | null>}
 */
export async function getSettings(owner) {
    const { handle } = resolveOwner(owner);
    return getSettingsRepo().get(handle);
}

/**
 * Loads settings for `owner`, seeding from legacy `settings.json` or `{}` under
 * the sync write gate when absent, and ensuring legacy theme migration has run.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<Record<string, any>>}
 */
export async function loadOrInitializeSettings(owner, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const { handle, directories } = resolvedOwner;
    let parsedSettings = await getSettingsRepo().get(handle);

    if (parsedSettings == null) {
        const readLegacySeed = async () => {
            let seeded = {};
            if (directories?.root) {
                const pathToSettings = path.join(directories.root, 'settings.json');
                try {
                    const raw = await fsPromises.readFile(pathToSettings, 'utf8');
                    seeded = JSON.parse(raw);
                } catch (err) {
                    if (err?.code !== 'ENOENT') {
                        throw err;
                    }
                }
            }
            return seeded;
        };
        if (isReadOnly()) {
            return await readLegacySeed();
        }
        parsedSettings = await withOptionalSyncGate(resolvedOwner, syncGate, async () => {
            const current = await getSettingsRepo().get(handle);
            if (current != null) {
                return current;
            }
            const seeded = await readLegacySeed();
            if (isReadOnly()) {
                return seeded;
            }
            await getSettingsRepo().save(handle, seeded);
            return seeded;
        });
    }

    await ensureLegacyThemesMigrated(handle, directories?.root);
    const migrated = await getSettingsRepo().get(handle);
    return migrated ?? parsedSettings;
}

/**
 * Reads settings together with its cache entry for conditional HTTP reads,
 * initializing a missing settings document under the sync write gate.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ document: Record<string, any>, cacheEntry: any }>}
 */
export async function loadOrInitializeSettingsReadEntry(owner, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const { handle, directories } = resolvedOwner;
    await ensureLegacyThemesMigrated(handle, directories?.root);
    const existing = await getSettingsRepo().read(handle);
    if (existing.exists) {
        if (existing.valid === false) {
            throw new SyntaxError(existing.detail || 'Settings document is not valid JSON.');
        }
        return { document: existing.value, cacheEntry: existing.cacheEntry ?? null };
    }
    const document = await loadOrInitializeSettings(resolvedOwner, { syncGate });
    return { document, cacheEntry: null };
}

/**
 * Persists a complete settings document and schedules a debounced disk backup.
 * @param {{ handle: string, directories?: object }} owner
 * @param {Record<string, any>} doc
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ result: 'ok' }>}
 */
export async function saveSettings(owner, doc, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    assertWritable();
    await withOptionalSyncGate(resolvedOwner, syncGate, () =>
        getSettingsRepo().save(resolvedOwner.handle, doc));
    triggerAutoSave(resolvedOwner.handle, resolvedOwner.directories);
    return { result: 'ok' };
}

/**
 * Applies RFC 6902 patch operations to settings, auto-seeding `{}` for fresh
 * users before applying the patch and scheduling a debounced disk backup.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object[] | object} operations
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ result: 'ok', applied: number }>}
 */
export async function patchSettings(owner, operations, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const normalizedOps = Array.isArray(operations)
        ? operations
        : (_.isObjectLike(operations) ? [operations] : []);
    if (normalizedOps.length === 0) {
        throw new SettingsValidationError('No settings patch operations found. Expected body.operations or body.operation.');
    }
    assertWritable();
    const repo = getSettingsRepo();
    await withOptionalSyncGate(resolvedOwner, syncGate, async () => {
        try {
            await repo.patch(resolvedOwner.handle, normalizedOps, { returnDoc: false });
        } catch (err) {
            if (err instanceof NotFoundError) {
                const seeded = applyJsonPatch({}, normalizedOps);
                await repo.save(resolvedOwner.handle, seeded);
            } else {
                throw err;
            }
        }
    });
    triggerAutoSave(resolvedOwner.handle, resolvedOwner.directories);
    return { result: 'ok', applied: normalizedOps.length };
}

/**
 * Resets a user's settings document to the canonical default settings through
 * `SettingsRepo` so filesystem and database storage engines reset identically.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true }>}
 */
export async function resetSettings(owner, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const defaultSettings = getDefaultPresetFile('settings.json');
    if (!isPlainRecord(defaultSettings)) {
        throw new Error('Default settings.json could not be loaded.');
    }
    assertWritable();
    await withOptionalSyncGate(resolvedOwner, syncGate, () =>
        getSettingsRepo().save(resolvedOwner.handle, defaultSettings));
    invalidateLegacyThemeMigration(resolvedOwner.handle);
    return { ok: true };
}

/**
 * Assembles the full or bootstrap settings response payload for `owner`.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ includePresetContents?: boolean, includeQuickReplyPresets?: boolean, includeThemeContents?: boolean, syncGate?: boolean }} [options]
 */
export async function buildSettingsResponse(owner, {
    includePresetContents = true,
    includeQuickReplyPresets = true,
    includeThemeContents = true,
    syncGate = true,
} = {}) {
    const resolvedOwner = resolveOwner(owner);
    const { handle } = resolvedOwner;
    const parsedSettings = await loadOrInitializeSettings(resolvedOwner, { syncGate });
    const settings = JSON.stringify(parsedSettings);
    const selectedKoboldPreset = parsedSettings?.kai_settings?.preset_settings ?? parsedSettings?.preset_settings;
    const selectedNovelPreset = parsedSettings?.preset_settings_novel;
    const selectedOpenAIPreset = parsedSettings?.oai_settings?.global_preset_settings_openai
        || parsedSettings?.oai_settings?.preset_settings_openai
        || parsedSettings?.preset_settings_openai;
    const selectedTextGenPreset = parsedSettings?.textgenerationwebui_settings?.preset;

    const { fileContents: novelai_settings, fileNames: novelai_setting_names }
        = await presetsFromRepo(handle, 'novel', { includeContents: includePresetContents, selectedName: selectedNovelPreset });
    const { fileContents: openai_settings, fileNames: openai_setting_names }
        = await presetsFromRepo(handle, 'openai', { includeContents: includePresetContents, selectedName: selectedOpenAIPreset });
    const { fileContents: textgenerationwebui_presets, fileNames: textgenerationwebui_preset_names }
        = await presetsFromRepo(handle, 'textgenerationwebui', { includeContents: includePresetContents, selectedName: selectedTextGenPreset });
    const { fileContents: koboldai_settings, fileNames: koboldai_setting_names }
        = await presetsFromRepo(handle, 'kobold', { includeContents: includePresetContents, selectedName: selectedKoboldPreset });

    const world_names = await getWorldInfoRepo().listNames(handle);

    const selectedThemeName = parsedSettings?.power_user?.theme;
    const selectedThemeSource = parsedSettings?.power_user?.theme_source;
    const { themes, theme_directory } = await loadThemesForSettings(resolvedOwner, {
        includeContents: includeThemeContents,
        selectedThemeName,
        selectedThemeSource,
    });
    const movingUIPresets = await namedDocsFromRepo(handle, 'movingUI');
    const quickReplyPresets = includeQuickReplyPresets
        ? await namedDocsFromRepo(handle, 'quickReplies')
        : [];

    const instructEntries = await getPresetRepo().listWithDocs(handle, 'instruct');
    const contextEntries = await getPresetRepo().listWithDocs(handle, 'context');
    const syspromptEntries = await getPresetRepo().listWithDocs(handle, 'sysprompt');
    const reasoningEntries = await getPresetRepo().listWithDocs(handle, 'reasoning');
    const stampedName = (e) => {
        if (isPlainRecord(e.doc)) {
            if (typeof e.doc.name !== 'string' || !e.doc.name) {
                return { ...e.doc, name: e.name };
            }
            return e.doc;
        }
        return { name: e.name };
    };

    return {
        settings,
        koboldai_settings: includePresetContents
            ? koboldai_settings
            : retainSelectedPresetContents(koboldai_settings, koboldai_setting_names, selectedKoboldPreset),
        koboldai_setting_names,
        world_names,
        novelai_settings: includePresetContents
            ? novelai_settings
            : retainSelectedPresetContents(novelai_settings, novelai_setting_names, selectedNovelPreset),
        novelai_setting_names,
        openai_settings: includePresetContents
            ? openai_settings
            : retainSelectedPresetContents(openai_settings, openai_setting_names, selectedOpenAIPreset),
        openai_setting_names,
        textgenerationwebui_presets: includePresetContents
            ? textgenerationwebui_presets
            : retainSelectedPresetContents(textgenerationwebui_presets, textgenerationwebui_preset_names, selectedTextGenPreset),
        textgenerationwebui_preset_names,
        themes,
        theme_directory,
        movingUIPresets,
        quickReplyPresets,
        instruct: instructEntries.map(stampedName),
        context: contextEntries.map(stampedName),
        sysprompt: syspromptEntries.map(stampedName),
        reasoning: reasoningEntries.map(stampedName),
        enable_extensions: !!getConfigValue('extensions.enabled', true, 'boolean'),
        enable_extensions_auto_update: !!getConfigValue('extensions.autoUpdate', true, 'boolean'),
        enable_accounts: ENABLE_ACCOUNTS,
        request_compression: getRequestCompressionConfig(),
    };
}

/**
 * Lists disk-persisted settings snapshot files belonging to `owner`.
 * @param {{ handle: string, directories?: object }} owner
 * @returns {Promise<Array<{ date: number, name: string, size: number }>>}
 */
export async function listSettingsSnapshots(owner) {
    const { handle, directories } = resolveOwner(owner);
    if (!directories?.backups) {
        throw new SettingsValidationError('Invalid settings owner: missing backups directory.');
    }
    const snapshots = await fsPromises.readdir(directories.backups);
    const prefix = getSettingsBackupFilePrefix(handle);
    const userSnapshots = snapshots.filter(x => x.startsWith(prefix) && x.endsWith('.json'));
    return Promise.all(userSnapshots.map(async (name) => {
        const stat = await fsPromises.stat(path.join(directories.backups, name));
        return { date: stat.ctimeMs, name, size: stat.size };
    }));
}

/**
 * Forces creation of a settings snapshot from the live `SettingsRepo` state.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<void>}
 */
export async function makeSettingsSnapshot(owner, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const { handle, directories } = resolvedOwner;
    if (!directories?.root || !directories?.backups) {
        throw new SettingsValidationError('Invalid settings owner: missing directories.');
    }
    assertWritable();
    await withOptionalSyncGate(resolvedOwner, syncGate, async () => {
        await backupUserSettings(handle, directories, false);
    });
}

/**
 * Reads the raw JSON text of a named settings snapshot belonging to `owner`.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} name
 * @returns {Promise<string>}
 */
export async function loadSettingsSnapshot(owner, name) {
    const { handle, directories } = resolveOwner(owner);
    const snapshotPath = resolveSnapshotPath(directories, handle, name);
    try {
        return await fsPromises.readFile(snapshotPath, 'utf8');
    } catch (err) {
        if (err?.code === 'ENOENT') {
            throw new SettingsNotFoundError('Snapshot not found.', { details: { name } });
        }
        throw err;
    }
}

/**
 * Restores a named settings snapshot from disk through `SettingsRepo`.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} name
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true }>}
 */
export async function restoreSettingsSnapshot(owner, name, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const { handle, directories } = resolvedOwner;
    const snapshotPath = resolveSnapshotPath(directories, handle, name);
    assertWritable();
    await withOptionalSyncGate(resolvedOwner, syncGate, async () => {
        let raw;
        try {
            raw = await fsPromises.readFile(snapshotPath, 'utf8');
        } catch (err) {
            if (err?.code === 'ENOENT') {
                throw new SettingsNotFoundError('Snapshot not found.', { details: { name } });
            }
            throw err;
        }
        const content = raw.replace(/^\uFEFF/, '');
        let parsed;
        try {
            parsed = JSON.parse(content);
        } catch {
            parsed = null;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new SettingsValidationError('The snapshot is not a valid settings file.', { code: 'corrupt_snapshot' });
        }
        await getSettingsRepo().save(handle, parsed);
        invalidateLegacyThemeMigration(handle);
    });
    return { ok: true };
}
