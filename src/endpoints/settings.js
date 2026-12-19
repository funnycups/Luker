import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import _ from 'lodash';
import bytes from 'bytes';

import { createDrainingThrottle, getConfigValue, generateTimestamp, removeOldBackups } from '../util.js';
import { getAllUserHandles, getUserDirectories } from '../users.js';
import { getFileNameValidationFunction } from '../middleware/validateFileName.js';
import { getSettingsRepo, getPresetRepo, getNamedDocRepo, getWorldInfoRepo } from '../storage/index.js';
import { applyJsonPatch } from '../storage/repositories/json-patch.js';
import { ConflictError, NotFoundError, PatchTestFailedError, PatchMissingParentError, StorageReadOnlyError, UnsupportedPatchOpError } from '../storage/errors.js';
import {
    SETTINGS_GROUP_IDS,
    buildGroupedSettingsStructure,
    buildSettingsFieldStructure,
    decodeResourcePointer,
    extractSettingsGroupPayload,
} from '../../public/scripts/util/resource-fields.js';
import { createPrivateRepresentation, resolveJsonResourceValidator, sendJsonResource, sendPrivateRepresentation, sendResourceReadError } from '../http-resource-cache.js';
import { getBuiltinTheme, isBuiltinThemeName, listBuiltinThemeNames, listBuiltinThemes, stripInternalThemeFields } from '../themes/builtin-themes.js';
import { ensureLegacyThemesMigrated, invalidateLegacyThemeMigration } from '../themes/theme-migration.js';

const ENABLE_EXTENSIONS = !!getConfigValue('extensions.enabled', true, 'boolean');
const ENABLE_EXTENSIONS_AUTO_UPDATE = !!getConfigValue('extensions.autoUpdate', true, 'boolean');
const ENABLE_ACCOUNTS = !!getConfigValue('enableUserAccounts', false, 'boolean');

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

/**
 * Triggers autosave for a user every 10 minutes.
 * @param {string} handle User handle
 * @param {object} userDirectories Per-user directory map
 * @returns {void}
 */
function triggerAutoSave(handle, userDirectories) {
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
 * Gets backup file prefix for user settings.
 * @param {string} handle User handle
 * @returns {string} File prefix
 */
export function getSettingsBackupFilePrefix(handle) {
    return `settings_${handle}_`;
}

function retainSelectedPresetContents(fileContents, fileNames, selectedName) {
    if (!Array.isArray(fileContents) || !Array.isArray(fileNames)) {
        return [];
    }

    return fileNames.map((name, index) => name === selectedName ? fileContents[index] : null);
}

// Engine-agnostic adapter for the legacy `{fileContents: string[], fileNames:
// string[]}` payload. Selected-only mode reads the directory and the selected
// body instead of every body.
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
        const doc = await repo.get(handle, apiId, name);
        return doc == null ? null : JSON.stringify(doc);
    }));
    return { fileContents, fileNames };
}

// Engine-agnostic adapter: matches the legacy directory reader's
// "parsed JSON objects only" shape, but also stamps each entry's `name`
// field from the Repo key so the frontend can resolve themes / movingUI
// presets back. The legacy fs reader trusted each file's internal `.name`
// property — which is what the existing serializers write — but we keep
// the same shape regardless of where the data came from.
async function namedDocsFromRepo(handle, bucket) {
    const entries = await getNamedDocRepo().listWithDocs(handle, bucket);
    return entries.map((e) => {
        // Most named docs are written by save-with-name endpoints, so their
        // body already has `name`. Preserve the body's existing field if it
        // matches, otherwise stamp from the Repo key.
        if (e.doc && typeof e.doc === 'object' && !Array.isArray(e.doc)) {
            if (typeof e.doc.name !== 'string' || !e.doc.name) {
                return { ...e.doc, name: e.name };
            }
            return e.doc;
        }
        return { name: e.name };
    });
}

async function loadThemesForSettings(handle, { includeContents = true, selectedThemeName = '', selectedThemeSource = undefined } = {}) {
    const builtinNames = listBuiltinThemeNames();
    const builtinSet = new Set(builtinNames);
    const normalizedSource = selectedThemeSource === 'builtin' || selectedThemeSource === 'user'
        ? selectedThemeSource
        : undefined;

    if (includeContents) {
        const builtinThemes = listBuiltinThemes();
        const userThemes = await namedDocsFromRepo(handle, 'themes');
        const userNameSet = new Set();
        const combined = [];
        for (const userTheme of userThemes) {
            if (userTheme?.name) {
                const cleanUserTheme = stripInternalThemeFields(userTheme);
                userNameSet.add(userTheme.name);
                // Preserve exact user doc shape when non-colliding (legacy callers
                // expect unmodified user docs), while tagging colliding entries so
                // consumers can distinguish user vs built-in explicitly.
                if (builtinSet.has(userTheme.name)) {
                    combined.push({ ...cleanUserTheme, source: 'user', builtin: false });
                } else {
                    combined.push(cleanUserTheme);
                }
            }
        }
        for (const builtinTheme of builtinThemes) {
            combined.push({ ...builtinTheme, source: 'builtin', builtin: true });
        }
        combined.sort((a, b) => {
            const cmp = a.name.localeCompare(b.name);
            if (cmp !== 0) return cmp;
            return (a.builtin ? 1 : 0) - (b.builtin ? 1 : 0);
        });
        const userNames = [...userNameSet].sort((a, b) => a.localeCompare(b));
        const allNames = [...new Set([...builtinNames, ...userNames])].sort((a, b) => a.localeCompare(b));
        return {
            themes: combined,
            theme_directory: { names: allNames, builtin: builtinNames, user: userNames },
        };
    }

    const userEntries = await getNamedDocRepo().list(handle, 'themes');
    const userNameSet = new Set();
    for (const entry of userEntries) {
        const name = entry?.key?.name;
        if (typeof name === 'string' && name.length > 0) {
            userNameSet.add(name);
        }
    }
    const userNames = [...userNameSet].sort((a, b) => a.localeCompare(b));
    const allNames = [...new Set([...builtinNames, ...userNames])].sort((a, b) => a.localeCompare(b));

    let selectedDoc = null;
    let resolvedSelectedSource = null;
    if (typeof selectedThemeName === 'string' && selectedThemeName) {
        // Honor explicit theme_source first, and fall back to the remaining
        // source when a formerly colliding copy no longer exists.
        const candidateSources = normalizedSource === 'builtin'
            ? ['builtin', 'user']
            : ['user', 'builtin'];

        for (const candidateSource of candidateSources) {
            if (candidateSource === 'user' && userNameSet.has(selectedThemeName)) {
                const readResult = await getNamedDocRepo().read(handle, 'themes', selectedThemeName);
                if (readResult.exists && !readResult.valid) {
                    // Do not silently hide a corrupt user theme behind a built-in one.
                    break;
                }
                const raw = readResult.exists && readResult.valid ? readResult.value : null;
                if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                    const clean = stripInternalThemeFields(raw);
                    const stamped = typeof clean.name === 'string' && clean.name ? clean : { ...clean, name: selectedThemeName };
                    selectedDoc = { ...stamped, source: 'user', builtin: false };
                    resolvedSelectedSource = 'user';
                    break;
                }
            } else if (candidateSource === 'builtin' && isBuiltinThemeName(selectedThemeName)) {
                const builtin = getBuiltinTheme(selectedThemeName);
                if (builtin) {
                    selectedDoc = { ...builtin, source: 'builtin', builtin: true };
                    resolvedSelectedSource = 'builtin';
                    break;
                }
            }
        }
    }

    const themes = [];
    for (const name of allNames) {
        if (userNameSet.has(name)) {
            if (selectedDoc && name === selectedThemeName && resolvedSelectedSource === 'user') {
                themes.push(selectedDoc);
            } else {
                themes.push({ name, source: 'user', builtin: false, _summary: true });
            }
        }
        if (builtinSet.has(name)) {
            if (selectedDoc && name === selectedThemeName && resolvedSelectedSource === 'builtin') {
                themes.push(selectedDoc);
            } else {
                themes.push({ name, source: 'builtin', builtin: true, _summary: true });
            }
        }
    }
    return {
        themes,
        theme_directory: { names: allNames, builtin: builtinNames, user: userNames },
    };
}

async function loadOrInitializeSettings(request) {
    const handle = request.user.profile.handle;
    let parsedSettings = await getSettingsRepo().get(handle);

    if (parsedSettings == null) {
        // Fresh user (or fresh-db user whose data hasn't been migrated yet)
        // — seed the empty doc through the Repo so future /get + /patch
        // calls work. A present but unparseable legacy file is not a fresh
        // user; it must surface instead of being replaced with {}.
        const pathToSettings = path.join(request.user.directories.root, 'settings.json');
        if (fs.existsSync(pathToSettings)) {
            parsedSettings = JSON.parse(fs.readFileSync(pathToSettings, 'utf8'));
            await getSettingsRepo().save(handle, parsedSettings);
        } else {
            parsedSettings = {};
            await getSettingsRepo().save(handle, parsedSettings);
        }
    }
    await ensureLegacyThemesMigrated(handle);
    const migrated = await getSettingsRepo().get(handle);
    return migrated ?? parsedSettings;
}

async function loadOrInitializeSettingsReadEntry(request) {
    const handle = request.user.profile.handle;
    await ensureLegacyThemesMigrated(handle);
    const existing = await getSettingsRepo().read(handle);
    if (existing.exists) {
        return { document: existing.value, cacheEntry: existing.cacheEntry ?? null };
    }
    const document = await loadOrInitializeSettings(request);
    return { document, cacheEntry: null };
}

function buildSettingsDirectoryRepresentation({ account, document, cacheEntry, grouped = false }) {
    const derivedKey = grouped ? `settings-fields-grouped-dir:${account}` : `settings-fields-dir:${account}`;
    if (cacheEntry?.derived instanceof Map) {
        const cached = cacheEntry.derived.get(derivedKey);
        if (cached) {
            return cached;
        }
    }
    let directoryRepresentation;
    if (grouped) {
        const { containers, groups, fields: fieldValues } = buildGroupedSettingsStructure(document);
        const groupEntries = SETTINGS_GROUP_IDS
            .filter(id => groups.has(id))
            .map((id) => ({
                id,
                etag: resolveJsonResourceValidator({
                    account,
                    resource: `settings:group:${id}`,
                    value: { group: id, fields: groups.get(id) },
                    cacheEntry,
                }),
            }));
        const fields = [...fieldValues.keys()]
            .sort((a, b) => a.localeCompare(b))
            .map((fieldPath) => ({
                path: fieldPath,
                etag: resolveJsonResourceValidator({
                    account,
                    resource: `settings:field:${fieldPath}`,
                    value: fieldValues.get(fieldPath),
                    cacheEntry,
                }),
            }));
        directoryRepresentation = createPrivateRepresentation({
            account,
            resource: 'settings:fields:grouped',
            text: JSON.stringify({ containers, groups: groupEntries, fields }),
            contentType: 'application/json; charset=utf-8',
        });
    } else {
        const { containers, values } = buildSettingsFieldStructure(document);
        const fields = [...values.keys()]
            .sort((a, b) => a.localeCompare(b))
            .map((fieldPath) => ({
                path: fieldPath,
                etag: resolveJsonResourceValidator({
                    account,
                    resource: `settings:field:${fieldPath}`,
                    value: values.get(fieldPath),
                    cacheEntry,
                }),
            }));
        directoryRepresentation = createPrivateRepresentation({
            account,
            resource: 'settings:fields',
            text: JSON.stringify({ containers, fields }),
            contentType: 'application/json; charset=utf-8',
        });
    }
    if (cacheEntry?.derived instanceof Map) {
        cacheEntry.derived.set(derivedKey, directoryRepresentation);
    }
    return directoryRepresentation;
}

export async function buildSettingsResponse(request, { includePresetContents = true, includeQuickReplyPresets = true, includeThemeContents = true } = {}) {
    const handle = request.user.profile.handle;
    const parsedSettings = await loadOrInitializeSettings(request);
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
    const { themes, theme_directory } = await loadThemesForSettings(handle, {
        includeContents: includeThemeContents,
        selectedThemeName,
        selectedThemeSource,
    });
    const movingUIPresets = await namedDocsFromRepo(handle, 'movingUI');
    const quickReplyPresets = includeQuickReplyPresets
        ? await namedDocsFromRepo(handle, 'quickReplies')
        : [];

    // instruct / context / sysprompt / reasoning are still in PresetRepo (not
    // NamedDocRepo) — their bodies use the `name` field internally and the
    // frontend expects raw parsed objects, not the {fileContents, fileNames}
    // pair. Drop the wrapper.
    const instructEntries = await getPresetRepo().listWithDocs(handle, 'instruct');
    const contextEntries = await getPresetRepo().listWithDocs(handle, 'context');
    const syspromptEntries = await getPresetRepo().listWithDocs(handle, 'sysprompt');
    const reasoningEntries = await getPresetRepo().listWithDocs(handle, 'reasoning');
    const stampedName = (e) => {
        if (e.doc && typeof e.doc === 'object' && !Array.isArray(e.doc)) {
            if (typeof e.doc.name !== 'string' || !e.doc.name) {
                return { ...e.doc, name: e.name };
            }
            return e.doc;
        }
        return { name: e.name };
    };
    const instruct = instructEntries.map(stampedName);
    const context = contextEntries.map(stampedName);
    const sysprompt = syspromptEntries.map(stampedName);
    const reasoning = reasoningEntries.map(stampedName);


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
        instruct,
        context,
        sysprompt,
        reasoning,
        enable_extensions: ENABLE_EXTENSIONS,
        enable_extensions_auto_update: ENABLE_EXTENSIONS_AUTO_UPDATE,
        enable_accounts: ENABLE_ACCOUNTS,
        request_compression: getRequestCompressionConfig(),
    };
}

async function backupSettings() {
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

/**
 * Makes a backup of the user's settings doc by reading the LIVE state from
 * SettingsRepo (not the on-disk settings.json — that file is only the FS
 * engine's storage shape and is empty in db modes). Writes the resulting
 * JSON to `<backups>/settings_<handle>_<ts>.json`.
 * @param {string} handle User handle
 * @param {object} userDirectories Per-user directory map (from request.user.directories or getUserDirectories)
 * @param {boolean} preventDuplicates Skip when content matches the latest backup
 * @param {ReturnType<typeof getSettingsRepo>} repo Repository owning this backup
 * @returns {Promise<void>}
 */
async function backupUserSettings(handle, userDirectories, preventDuplicates, repo = getSettingsRepo()) {
    if (!fs.existsSync(userDirectories.root)) {
        return;
    }
    fs.mkdirSync(userDirectories.backups, { recursive: true });

    const settingsDoc = await repo.get(handle);
    if (settingsDoc == null) return;
    const serialized = JSON.stringify(settingsDoc, null, 4);

    if (preventDuplicates && isDuplicateBackup(userDirectories, handle, serialized)) {
        return;
    }

    const backupFile = path.join(userDirectories.backups, `${getSettingsBackupFilePrefix(handle)}${generateTimestamp()}.json`);
    fs.writeFileSync(backupFile, serialized, 'utf8');
    removeOldBackups(userDirectories.backups, `settings_${handle}`);
}

/**
 * Checks whether the latest backup file matches the current Repo snapshot.
 * Reads the previous backup off disk and string-compares against the
 * already-serialized current content.
 */
function isDuplicateBackup(userDirectories, handle, currentSerialized) {
    const latestBackup = getLatestBackup(userDirectories, handle);
    if (!latestBackup) {
        return false;
    }
    try {
        return fs.readFileSync(latestBackup, 'utf8') === currentSerialized;
    } catch {
        return false;
    }
}

/**
 * Gets the latest backup file for a user.
 */
function getLatestBackup(userDirectories, handle) {
    if (!fs.existsSync(userDirectories.backups)) return null;
    const backupFiles = fs.readdirSync(userDirectories.backups)
        .filter(x => x.startsWith(getSettingsBackupFilePrefix(handle)))
        .map(x => ({ name: x, ctime: fs.statSync(path.join(userDirectories.backups, x)).ctimeMs }));
    const latestBackup = backupFiles.sort((a, b) => b.ctime - a.ctime)[0]?.name;
    if (!latestBackup) {
        return null;
    }
    return path.join(userDirectories.backups, latestBackup);
}

export const router = express.Router();

async function isSettingsLeafPath(handle, segments) {
    if (segments.length === 0 || segments.length > 3) {
        return false;
    }
    if (segments[0] === 'extension_settings') {
        if (segments.length === 1) {
            const field = await getSettingsRepo().getFieldType(handle, '/extension_settings');
            return !field.exists || field.type !== 'object';
        }
        return segments.length === 2;
    }
    if (segments[0] === 'oai_settings') {
        if (segments.length === 1) {
            return true;
        }
        if (segments.length === 3 && segments[1] === 'extensions') {
            const field = await getSettingsRepo().getFieldType(handle, '/oai_settings/extensions');
            return field.exists && field.type === 'object';
        }
        return false;
    }
    return segments.length === 1;
}

router.get('/fields', async function (request, response) {
    try {
        const account = request.user.profile.handle;
        const grouped = String(request.query?.mode ?? '') === 'grouped';
        const { document, cacheEntry } = await loadOrInitializeSettingsReadEntry(request);
        const representation = buildSettingsDirectoryRepresentation({ account, document, cacheEntry, grouped });
        return sendPrivateRepresentation(request, response, representation);
    } catch (error) {
        if (error instanceof SyntaxError) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource: 'settings',
                detail: 'Settings document is not valid JSON.',
                status: 422,
            });
        }
        console.error('Error reading settings field directory:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: 'settings',
            detail: 'Failed to read the settings field directory.',
            status: 500,
        });
    }
});

router.get('/group', async function (request, response) {
    const groupId = String(request.query?.group ?? '');
    if (!SETTINGS_GROUP_IDS.includes(groupId)) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: 'settings:group',
            detail: `Invalid settings group: ${groupId}`,
            status: 400,
        });
    }
    const authenticated = String(request.user?.profile?.handle || '');
    const requested = String(request.query?.account || '');
    if (!authenticated || requested !== authenticated) {
        return sendResourceReadError(response, {
            code: 'forbidden',
            resource: `settings:group:${groupId}`,
            detail: 'Resource account does not match the authenticated account.',
            status: 403,
        });
    }
    try {
        const { document, cacheEntry } = await loadOrInitializeSettingsReadEntry(request);
        const extracted = extractSettingsGroupPayload(document, groupId);
        if (!extracted.exists) {
            return sendResourceReadError(response, {
                code: 'not_found',
                resource: `settings:group:${groupId}`,
                detail: 'Settings group does not exist.',
                status: 404,
            });
        }
        return sendJsonResource(request, response, {
            resource: `settings:group:${groupId}`,
            value: extracted.payload,
            cacheEntry,
            retainText: false,
        });
    } catch (error) {
        if (error instanceof SyntaxError) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource: `settings:group:${groupId}`,
                detail: 'Settings document is not valid JSON.',
                status: 422,
            });
        }
        console.error('Error reading settings group:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: `settings:group:${groupId}`,
            detail: 'Failed to read the settings group.',
            status: 500,
        });
    }
});

router.get('/field', async function (request, response) {
    const pointer = String(request.query?.path ?? '');
    let segments;
    try {
        segments = decodeResourcePointer(pointer);
    } catch (error) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: 'settings:field',
            detail: error.message,
            status: 400,
        });
    }
    const handle = request.user.profile.handle;
    try {
        if (!await isSettingsLeafPath(handle, segments)) {
            return sendResourceReadError(response, {
                code: 'invalid_args',
                resource: `settings:field:${pointer}`,
                detail: 'Path is not a readable settings field.',
                status: 400,
            });
        }
        const field = await getSettingsRepo().getField(handle, pointer);
        if (!field.exists) {
            return sendResourceReadError(response, {
                code: 'not_found',
                resource: `settings:field:${pointer}`,
                detail: 'Settings field does not exist.',
                status: 404,
            });
        }
        return sendJsonResource(request, response, {
            resource: `settings:field:${pointer}`,
            value: field.value,
            cacheEntry: field.cacheEntry ?? null,
            retainText: false,
        });
    } catch (error) {
        if (error instanceof SyntaxError) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource: `settings:field:${pointer}`,
                detail: 'Settings document is not valid JSON.',
                status: 422,
            });
        }
        console.error('Error reading settings field:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: `settings:field:${pointer}`,
            detail: 'Failed to read the settings field.',
            status: 500,
        });
    }
});

router.post('/patch', async function (request, response) {
    try {
        const operations = Array.isArray(request.body?.operations)
            ? request.body.operations
            : (_.isObjectLike(request.body?.operations)
                ? [request.body.operations]
                : (request.body?.operation ? [request.body.operation] : []));

        if (!Array.isArray(operations) || operations.length === 0) {
            return response.status(400).send({ error: 'No settings patch operations found. Expected body.operations or body.operation.' });
        }

        const handle = request.user.profile.handle;
        const repo = getSettingsRepo();
        try {
            await repo.patch(handle, operations);
        } catch (err) {
            if (err instanceof NotFoundError) {
                const seeded = applyJsonPatch({}, operations);
                await repo.save(handle, seeded);
            } else {
                throw err;
            }
        }
        triggerAutoSave(handle, request.user.directories);
        return response.send({ result: 'ok', applied: operations.length });
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        if (error instanceof ConflictError) return response.status(409).send({ code: error.code, details: error.details, error: error.message });
        if (error instanceof PatchTestFailedError || error instanceof PatchMissingParentError) {
            return response.status(409).send({
                error: 'Settings patch test conflict.',
                code: 'patch_test_failed',
                details: String(error?.message || ''),
            });
        }
        if (error instanceof UnsupportedPatchOpError) {
            return response.status(400).send({
                error: 'Invalid settings patch payload.',
                code: 'patch_payload_invalid',
                details: String(error?.message || ''),
            });
        }
        console.error('Error patching settings:', error);
        return response.status(500).send({ error: 'Failed to patch settings.' });
    }
});

router.post('/save', async function (request, response) {
    try {
        const handle = request.user.profile.handle;
        await getSettingsRepo().save(handle, request.body);
        triggerAutoSave(handle, request.user.directories);
        response.send({ result: 'ok' });
    } catch (err) {
        if (err instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: err.message });
        }
        if (err instanceof ConflictError) return response.status(409).send({ code: err.code, details: err.details, error: err.message });
        console.error(err);
        response.status(500).send({
            error: 'Failed to save settings.',
            details: String(err?.message || err),
        });
    }
});

// Wintermute's code
router.post('/get', async (request, response) => {
    try {
        return response.send(await buildSettingsResponse(request));
    } catch (e) {
        return response.sendStatus(500);
    }
});

router.post('/bootstrap', async (request, response) => {
    try {
        return response.send(await buildSettingsResponse(request, {
            includePresetContents: false,
            includeQuickReplyPresets: false,
            includeThemeContents: false,
        }));
    } catch (e) {
        return response.sendStatus(500);
    }
});

// Settings snapshots live on disk as `<backups>/settings_<handle>_<ts>.json`
// regardless of storage mode. They're admin-visible artifacts (rotation,
// archival tools, manual recovery) so leaving them on the filesystem is
// intentional. The CONTENTS of those files now come from SettingsRepo, not
// from a stale on-disk settings.json. See backupUserSettings.
router.post('/get-snapshots', async (request, response) => {
    try {
        const snapshots = fs.readdirSync(request.user.directories.backups);
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);
        const userSnapshots = snapshots.filter(x => x.startsWith(userFilesPattern));

        const result = userSnapshots.map(x => {
            const stat = fs.statSync(path.join(request.user.directories.backups, x));
            return { date: stat.ctimeMs, name: x, size: stat.size };
        });

        response.json(result);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/load-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    try {
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);

        if (!request.body.name || !request.body.name.startsWith(userFilesPattern)) {
            return response.status(400).send({ error: 'Invalid snapshot name' });
        }

        const snapshotName = request.body.name;
        const snapshotPath = path.join(request.user.directories.backups, snapshotName);

        if (!fs.existsSync(snapshotPath)) {
            return response.sendStatus(404);
        }

        const content = fs.readFileSync(snapshotPath, 'utf8');

        response.send(content);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/make-snapshot', async (request, response) => {
    try {
        await backupUserSettings(request.user.profile.handle, request.user.directories, false);
        response.sendStatus(204);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/restore-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    try {
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);

        if (!request.body.name || !request.body.name.startsWith(userFilesPattern)) {
            return response.status(400).send({ error: 'Invalid snapshot name' });
        }

        const snapshotName = request.body.name;
        const snapshotPath = path.join(request.user.directories.backups, snapshotName);

        if (!fs.existsSync(snapshotPath)) {
            return response.sendStatus(404);
        }

        // Load the snapshot from disk and write it through SettingsRepo. The
        // legacy implementation overwrote `<root>/settings.json` directly,
        // which is a silent no-op in db modes (the engine reads from a SQL
        // table, not from disk).
        const raw = fs.readFileSync(snapshotPath, 'utf8');
        let parsed;
        try {
            parsed = JSON.parse(raw);
        } catch (parseErr) {
            console.error('restore-snapshot: snapshot file is not valid JSON', parseErr);
            return response.status(400).send({ error: 'Snapshot file is corrupt.' });
        }
        await getSettingsRepo().save(request.user.profile.handle, parsed);
        invalidateLegacyThemeMigration(request.user.profile.handle);

        response.sendStatus(204);
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        if (error instanceof ConflictError) {
            return response.status(409).send({ code: error.code, details: error.details, error: error.message });
        }
        console.error(error);
        response.sendStatus(500);
    }
});

/**
 * Initializes the settings endpoint
 */
export async function init() {
    await backupSettings();
}
