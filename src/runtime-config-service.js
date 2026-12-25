import fs, { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import writeFileAtomic from 'write-file-atomic';
import yaml from 'yaml';
import { validateConfigSafety } from './config-safety.js';
import { withConfigWriteLock } from './config-write-queue.js';
import {
    RUNTIME_CONFIG_FIELDS,
    RUNTIME_CONFIG_FIELD_MAP,
    normalizeDiskValue,
    validateCrossFieldRules,
    validateFieldValue,
} from './runtime-config-schema.js';
import { getConfigEnvKeys, getConfigFilePath, reloadConfigCache } from './util/config.js';
import { stringToBool, toBoolean, tryParse } from './util/primitives.js';

/**
 * @typedef {{ flag: string, value: unknown }} CliOverrideEntry
 */

/**
 * @typedef {{
 *   configPath: string | null,
 *   bootFileValues: Record<string, unknown>,
 * }} RuntimeConfigBootSnapshot
 */

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneValue(value) {
    return Array.isArray(value) ? [...value] : value;
}

function deepValuesEqual(a, b) {
    if (a === b) {
        return true;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
        if (a.length !== b.length) {
            return false;
        }
        for (let i = 0; i < a.length; i++) {
            if (!deepValuesEqual(a[i], b[i])) {
                return false;
            }
        }
        return true;
    }
    return false;
}

function getNested(obj, pathParts) {
    let cursor = obj;
    for (const part of pathParts) {
        if (!isPlainObject(cursor)) {
            return undefined;
        }
        cursor = cursor[part];
    }
    return cursor;
}

function readYamlBool(rawValue, defaultValue) {
    if (rawValue === undefined || rawValue === null) {
        return defaultValue;
    }
    const lower = String(rawValue).trim().toLowerCase();
    if (lower === 'true') {
        return true;
    }
    if (lower === 'false') {
        return false;
    }
    return typeof rawValue === 'boolean' ? rawValue : defaultValue;
}

function findActiveEnvKey(key) {
    return getConfigEnvKeys(key).find(envKey => envKey in process.env) ?? null;
}

function coerceEnvValue(field, rawEnvValue) {
    if (Array.isArray(field.defaultValue)) {
        const parsed = tryParse(rawEnvValue);
        return Array.isArray(parsed) ? parsed : cloneValue(field.defaultValue);
    }

    switch (field.type) {
        case 'boolean':
            return toBoolean(rawEnvValue);
        case 'integer': {
            const parsed = parseFloat(rawEnvValue);
            return Number.isNaN(parsed) ? cloneValue(field.defaultValue) : parsed;
        }
        case 'enum': {
            const allowed = field.constraints?.values ?? [];
            if (allowed.length > 0 && allowed.every(item => typeof item === 'number')) {
                const parsed = parseFloat(rawEnvValue);
                return Number.isNaN(parsed) ? rawEnvValue : parsed;
            }
            return rawEnvValue;
        }
        case 'tribool':
            return stringToBool(rawEnvValue);
        default:
            return rawEnvValue;
    }
}

function resolveEffectiveValue(field, diskValue, envKey, cliEntry) {
    if (cliEntry) {
        return cloneValue(cliEntry.value);
    }
    if (envKey) {
        return cloneValue(coerceEnvValue(field, process.env[envKey]));
    }
    return cloneValue(diskValue);
}

function readDiskValuesFromParsed(parsed) {
    /** @type {Record<string, unknown>} */
    const values = {};
    for (const field of RUNTIME_CONFIG_FIELDS) {
        values[field.key] = normalizeDiskValue(field, getNested(parsed, field.path));
    }
    return values;
}

/**
 * Ensures a YAML map node exists at `pathParts` inside `doc`, replacing null
 * or scalar placeholders so nested `setIn` calls never fail.
 * @param {import('yaml').Document} doc
 * @param {readonly string[]} pathParts
 */
function ensureYamlMap(doc, pathParts) {
    const existing = doc.getIn(pathParts, true);
    if (!yaml.isMap(existing)) {
        doc.setIn(pathParts, doc.createNode({}));
    }
}

/**
 * Losslessly updates only the specified managed keys inside a YAML document,
 * preserving all comments, formatting, and unmanaged keys.
 * @param {string} yamlContent Existing `config.yaml` content
 * @param {Record<string, unknown>} validatedChanges Map of managed dot-keys to validated values
 * @returns {string} Updated YAML content
 */
export function rewriteStructuredConfigBlock(yamlContent, validatedChanges) {
    const doc = yaml.parseDocument(yamlContent);
    if (doc.errors.length > 0) {
        throw doc.errors[0];
    }
    if (doc.contents === null || (yaml.isScalar(doc.contents) && doc.contents.value === null)) {
        doc.contents = doc.createNode({});
    } else if (!yaml.isMap(doc.contents)) {
        throw new Error('config.yaml root must be a YAML mapping.');
    }

    for (const [key, value] of Object.entries(validatedChanges)) {
        const field = RUNTIME_CONFIG_FIELD_MAP.get(key);
        if (!field) {
            throw new Error(`Unknown runtime config key: "${key}".`);
        }
        for (let depth = 1; depth < field.path.length; depth++) {
            ensureYamlMap(doc, field.path.slice(0, depth));
        }
        doc.setIn(field.path, doc.createNode(value));
    }

    return doc.toString();
}

const LIVE_UNMANAGED_PREFIXES = new Set(['backups', 'requestOverrides']);

export function createRuntimeConfigService() {
    /** @type {Record<string, CliOverrideEntry>} */
    let cliOverrides = {};

    /** @type {RuntimeConfigBootSnapshot | null} */
    let bootSnapshot = null;

    function collectUnmanagedEntries(obj, prefix = [], out = {}) {
        if (!isPlainObject(obj)) return out;
        for (const [k, v] of Object.entries(obj)) {
            if (prefix.length === 0 && LIVE_UNMANAGED_PREFIXES.has(k)) continue;
            const nextPath = [...prefix, k];
            const dotKey = nextPath.join('.');
            if (RUNTIME_CONFIG_FIELD_MAP.has(dotKey)) continue;
            if (isPlainObject(v)) collectUnmanagedEntries(v, nextPath, out);
            else out[dotKey] = JSON.stringify(v);
        }
        return out;
    }

    function captureBootSnapshotFromParsed(resolvedConfigPath, parsed) {
        const diskValues = readDiskValuesFromParsed(parsed);
        /** @type {Record<string, unknown>} */
        const bootFileValues = {};

        for (const field of RUNTIME_CONFIG_FIELDS) {
            if (field.applyMode !== 'restart') {
                continue;
            }
            bootFileValues[field.key] = cloneValue(diskValues[field.key]);
        }

        bootSnapshot = {
            configPath: resolvedConfigPath,
            bootFileValues,
            bootUnmanagedValues: collectUnmanagedEntries(parsed),
        };
    }

    function ensureBootSnapshot(resolvedConfigPath, parsed) {
        if (bootSnapshot === null || bootSnapshot.configPath !== resolvedConfigPath) {
            captureBootSnapshotFromParsed(resolvedConfigPath, parsed);
        }
    }

    function buildStructuredConfigState(resolvedConfigPath, parsed) {
        ensureBootSnapshot(resolvedConfigPath, parsed);

        const values = readDiskValuesFromParsed(parsed);
        /** @type {Record<string, unknown>} */
        const effectiveValues = {};
        /** @type {Record<string, { envKey: string, value?: unknown, redacted?: true }>} */
        const envOverrides = {};
        /** @type {Record<string, { flag: string, value?: unknown, redacted?: true }>} */
        const cliOverridesPayload = {};
        /** @type {Array<{ key: string, runningValue?: unknown, pendingValue?: unknown, redacted?: true }>} */
        const pendingRestart = [];

        for (const field of RUNTIME_CONFIG_FIELDS) {
            const diskValue = values[field.key];
            const envKey = findActiveEnvKey(field.key);
            const cliEntry = cliOverrides[field.key] ?? null;
            const isExternallyOverridden = Boolean(cliEntry || envKey);
            const isSensitive = Boolean(field.sensitive);

            if (envKey) {
                envOverrides[field.key] = isSensitive
                    ? { envKey, redacted: true }
                    : { envKey, value: cloneValue(coerceEnvValue(field, process.env[envKey])) };
            }

            if (cliEntry) {
                cliOverridesPayload[field.key] = isSensitive
                    ? { flag: cliEntry.flag, redacted: true }
                    : { flag: cliEntry.flag, value: cloneValue(cliEntry.value) };
            }

            if (!(isSensitive && isExternallyOverridden)) {
                effectiveValues[field.key] = resolveEffectiveValue(field, diskValue, envKey, cliEntry);
            }

            if (field.applyMode === 'restart' && !isExternallyOverridden) {
                const runningValue = bootSnapshot.bootFileValues[field.key];
                if (!deepValuesEqual(runningValue, diskValue)) {
                    pendingRestart.push(
                        isSensitive
                            ? { key: field.key, redacted: true }
                            : {
                                key: field.key,
                                runningValue: cloneValue(runningValue),
                                pendingValue: cloneValue(diskValue),
                            },
                    );
                }
            }
        }

        const currentUnmanaged = collectUnmanagedEntries(parsed);
        const allUnmanagedKeys = new Set([
            ...Object.keys(bootSnapshot.bootUnmanagedValues ?? {}),
            ...Object.keys(currentUnmanaged),
        ]);
        for (const key of allUnmanagedKeys) {
            if (bootSnapshot.bootUnmanagedValues?.[key] !== currentUnmanaged[key]) {
                pendingRestart.push({ key, redacted: true });
            }
        }

        return {
            path: resolvedConfigPath,
            values,
            effectiveValues,
            envOverrides,
            cliOverrides: cliOverridesPayload,
            pendingRestart,
            safetyContext: {
                securityOverride: readYamlBool(parsed?.securityOverride, false),
            },
        };
    }

    return {
        /**
         * Records explicit CLI flags that override managed runtime configuration keys.
         * Replaces any previously recorded override table.
         * @param {Record<string, { flag: string, value: unknown } | undefined | null>} overrides
         */
        recordCliOverrides(overrides) {
            /** @type {Record<string, CliOverrideEntry>} */
            const next = {};
            if (isPlainObject(overrides)) {
                for (const [key, entry] of Object.entries(overrides)) {
                    if (!RUNTIME_CONFIG_FIELD_MAP.has(key)) {
                        continue;
                    }
                    if (!isPlainObject(entry) || typeof entry.flag !== 'string' || entry.value === null || entry.value === undefined) {
                        continue;
                    }
                    next[key] = Object.freeze({
                        flag: entry.flag,
                        value: Array.isArray(entry.value) ? Object.freeze([...entry.value]) : entry.value,
                    });
                }
            }
            cliOverrides = next;
        },

        /**
         * Returns a cloned snapshot of recorded CLI overrides for managed config keys.
         * @returns {Record<string, { flag: string, value: unknown }>}
         */
        getCliOverrides() {
            /** @type {Record<string, { flag: string, value: unknown }>} */
            const copy = {};
            for (const [key, entry] of Object.entries(cliOverrides)) {
                copy[key] = {
                    flag: entry.flag,
                    value: cloneValue(entry.value),
                };
            }
            return copy;
        },

        /**
         * Captures the process boot snapshot for all `applyMode: 'restart'` fields.
         * @param {string} [configPath] Optional override; defaults to the active config file path.
         */
        captureRuntimeConfigBootSnapshot(configPath) {
            const rawPath = configPath ?? getConfigFilePath();
            if (typeof rawPath !== 'string' || !rawPath) {
                throw new Error('Config path must be provided before capturing the runtime config boot snapshot.');
            }
            const resolvedPath = path.resolve(rawPath);
            const content = fs.readFileSync(resolvedPath, 'utf8');
            const parsed = yaml.parse(content);
            captureBootSnapshotFromParsed(resolvedPath, parsed);
        },

        /**
         * Refreshes the boot snapshot baseline for an unmanaged config prefix
         * after an online hot-switch (such as live storage backend migration).
         * @param {string} configPath Path to `config.yaml`
         * @param {string} prefix Top-level unmanaged key prefix (for example `'storage'`)
         * @param {unknown} [parsedDoc] Optional already-parsed YAML root object
         */
        syncUnmanagedBootSnapshotPrefix(configPath, prefix, parsedDoc = undefined) {
            if (typeof configPath !== 'string' || !configPath || typeof prefix !== 'string' || !prefix) {
                return;
            }
            const resolvedPath = path.resolve(configPath);
            if (bootSnapshot === null || bootSnapshot.configPath !== resolvedPath) {
                return;
            }
            const parsed = parsedDoc !== undefined
                ? parsedDoc
                : yaml.parse(fs.readFileSync(resolvedPath, 'utf8'));
            const nextUnmanaged = collectUnmanagedEntries(parsed);
            const prefixDot = `${prefix}.`;
            const target = bootSnapshot.bootUnmanagedValues ?? {};
            for (const key of Object.keys(target)) {
                if (key === prefix || key.startsWith(prefixDot)) {
                    delete target[key];
                }
            }
            for (const [key, value] of Object.entries(nextUnmanaged)) {
                if (key === prefix || key.startsWith(prefixDot)) {
                    target[key] = value;
                }
            }
            bootSnapshot.bootUnmanagedValues = target;
        },

        /**
         * Reads structured runtime config state from `config.yaml`, annotated with
         * active env/CLI overrides (sensitive overrides redacted) and pending restart diffs.
         * @param {string} configPath Path to `config.yaml`
         */
        async readStructuredConfigState(configPath) {
            const resolvedPath = path.resolve(configPath);
            const rawContent = await fsPromises.readFile(resolvedPath, 'utf8');
            const parsed = yaml.parse(rawContent);
            return buildStructuredConfigState(resolvedPath, parsed);
        },

        /**
         * Validates, losslessly patches, safety-checks, atomically writes, and reloads
         * structured changes to `config.yaml` under the shared config write lock.
         * @param {object} opts
         * @param {string} opts.configPath Path to `config.yaml`
         * @param {Record<string, unknown>} opts.changes Map of managed dot-keys to candidate values
         * @param {typeof validateConfigSafety} [opts.safetyCheck=validateConfigSafety] Startup crash-safety validator
         */
        persistStructuredConfigChanges(opts) {
            const { configPath, changes, safetyCheck = validateConfigSafety } = opts ?? {};
            if (typeof configPath !== 'string' || !configPath) {
                return Promise.resolve({ ok: false, status: 500, error: 'Config path not initialized.' });
            }
            if (typeof safetyCheck !== 'function') {
                return Promise.resolve({ ok: false, status: 500, error: 'Config safety check is required.' });
            }
            if (!isPlainObject(changes)) {
                return Promise.resolve({ ok: false, status: 400, error: 'Field "changes" must be a plain object.' });
            }

            const keys = Object.keys(changes);
            if (keys.length === 0) {
                return Promise.resolve({ ok: false, status: 400, error: 'No configuration changes were provided.' });
            }

            /** @type {Record<string, string>} */
            const fieldErrors = {};
            /** @type {Record<string, unknown>} */
            const validatedChanges = {};
            for (const key of keys) {
                const field = RUNTIME_CONFIG_FIELD_MAP.get(key);
                if (!field) {
                    fieldErrors[key] = `Unknown configuration key: "${key}".`;
                    continue;
                }
                const validation = validateFieldValue(field, changes[key]);
                if (!validation.ok) {
                    fieldErrors[key] = validation.error;
                    continue;
                }
                validatedChanges[key] = validation.value;
            }

            if (Object.keys(fieldErrors).length > 0) {
                return Promise.resolve({
                    ok: false,
                    status: 400,
                    error: 'Validation failed',
                    fieldErrors,
                    codes: [],
                });
            }

            const resolvedPath = path.resolve(configPath);
            return withConfigWriteLock(async () => {
                try {
                    const content = await fsPromises.readFile(resolvedPath, 'utf8');
                    const parsedBefore = yaml.parse(content);
                    ensureBootSnapshot(resolvedPath, parsedBefore);

                    const updatedContent = rewriteStructuredConfigBlock(content, validatedChanges);
                    const parsedAfter = yaml.parse(updatedContent);
                    const mergedValues = readDiskValuesFromParsed(parsedAfter);

                    const crossFieldErrors = validateCrossFieldRules(mergedValues);
                    if (Object.keys(crossFieldErrors).length > 0) {
                        return {
                            ok: false,
                            status: 400,
                            error: 'Validation failed',
                            fieldErrors: crossFieldErrors,
                            codes: [],
                        };
                    }

                    const { codes, errors } = safetyCheck(parsedAfter);
                    if (codes.length > 0) {
                        return {
                            ok: false,
                            status: 400,
                            error: errors.join(' '),
                            codes,
                        };
                    }

                    await writeFileAtomic(resolvedPath, updatedContent, { encoding: 'utf8' });
                    const activeConfigPath = getConfigFilePath();
                    if (activeConfigPath && path.resolve(activeConfigPath) === resolvedPath) {
                        reloadConfigCache();
                    }

                    const appliedKeys = Object.keys(validatedChanges);
                    /** @type {string[]} */
                    const restartKeys = [];
                    /** @type {string[]} */
                    const overriddenKeys = [];

                    for (const key of appliedKeys) {
                        const field = RUNTIME_CONFIG_FIELD_MAP.get(key);
                        const isOverridden = Boolean(cliOverrides[key] || findActiveEnvKey(key));
                        if (isOverridden) {
                            overriddenKeys.push(key);
                            continue;
                        }
                        if (
                            field.applyMode === 'restart'
                            && !deepValuesEqual(bootSnapshot.bootFileValues[key], mergedValues[key])
                        ) {
                            restartKeys.push(key);
                        }
                    }

                    const state = buildStructuredConfigState(resolvedPath, parsedAfter);
                    return {
                        ok: true,
                        appliedKeys,
                        restartRequired: restartKeys.length > 0,
                        restartKeys,
                        overriddenKeys,
                        state,
                    };
                } catch (error) {
                    return { ok: false, status: 500, error: String(error?.message || error) };
                }
            });
        },
    };
}

const defaultRuntimeConfigService = createRuntimeConfigService();

export const recordCliOverrides = defaultRuntimeConfigService.recordCliOverrides;
export const getCliOverrides = defaultRuntimeConfigService.getCliOverrides;
export const captureRuntimeConfigBootSnapshot = defaultRuntimeConfigService.captureRuntimeConfigBootSnapshot;
export const syncUnmanagedBootSnapshotPrefix = defaultRuntimeConfigService.syncUnmanagedBootSnapshotPrefix;
export const readStructuredConfigState = defaultRuntimeConfigService.readStructuredConfigState;
export const persistStructuredConfigChanges = defaultRuntimeConfigService.persistStructuredConfigChanges;
