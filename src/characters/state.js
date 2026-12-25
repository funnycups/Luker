import fs from 'node:fs';
import path from 'node:path';

import _ from 'lodash';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { applyJsonPatch } from '../storage/repositories/json-patch.js';
import { tryParse, tryReadFileSync } from '../util.js';
import { CharacterInvalidResourceError, CharacterValidationError } from './errors.js';

export const CHARACTER_STATE_FILE_PREFIX = '.state.';
export const CHARACTER_STATE_FILE_SUFFIX = '.json';

function assertStateObject(value, message) {
    if (!_.isObjectLike(value) || Array.isArray(value)) {
        throw new CharacterValidationError(message);
    }
}

function requireCharacterStateSidecarPath(characterFilePath, namespace) {
    if (!normalizeCharacterStateNamespace(namespace)) {
        throw new CharacterValidationError('Invalid namespace for state sidecar path.');
    }
    const stateFilePath = getCharacterStateSidecarPath(characterFilePath, namespace);
    if (!stateFilePath) {
        throw new CharacterValidationError('Invalid character file path for state sidecar.');
    }
    return stateFilePath;
}

/**
 * Normalizes a character state sidecar namespace into a filesystem-safe lowercase identifier.
 * @param {unknown} namespace
 * @returns {string}
 */
export function normalizeCharacterStateNamespace(namespace) {
    const raw = String(namespace || '').trim().toLowerCase();
    if (!raw) {
        return '';
    }
    const normalized = raw.replace(/[^a-z0-9._-]/g, '_');
    // downstream-limit(storage): POSIX 255-byte filename budget for `<character>.state.<namespace>.json`
    if (normalized.length > 96) {
        throw new CharacterValidationError(`Character state namespace exceeds maximum length of 96 characters (got ${normalized.length}).`);
    }
    return normalized;
}

/**
 * Computes the sidecar JSON file path for a character file and namespace.
 * Returns an empty string when the normalized namespace or path is empty.
 * @param {string} characterFilePath
 * @param {unknown} namespace
 * @returns {string}
 */
export function getCharacterStateSidecarPath(characterFilePath, namespace) {
    const safeNamespace = normalizeCharacterStateNamespace(namespace);
    if (!safeNamespace || typeof characterFilePath !== 'string' || !characterFilePath.trim()) {
        return '';
    }
    const parsed = path.parse(characterFilePath);
    return path.join(parsed.dir, `${parsed.name}${CHARACTER_STATE_FILE_PREFIX}${safeNamespace}${CHARACTER_STATE_FILE_SUFFIX}`);
}

/**
 * Reads a character state sidecar JSON object, returning `null` if the sidecar file does not exist.
 * @param {string} characterFilePath
 * @param {unknown} namespace
 * @returns {object | null}
 */
export function readCharacterStateSidecar(characterFilePath, namespace) {
    const stateFilePath = requireCharacterStateSidecarPath(characterFilePath, namespace);
    const fileName = path.basename(stateFilePath);
    let raw;
    try {
        raw = fs.readFileSync(stateFilePath, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw new Error(`Cannot read character state "${fileName}": ${error.code}`, { cause: error });
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        throw new CharacterInvalidResourceError(`Character state "${fileName}" contains invalid JSON.`, { details: error?.message });
    }
    if (!_.isObjectLike(parsed) || Array.isArray(parsed)) {
        throw new CharacterInvalidResourceError(`Character state "${fileName}" must contain a JSON object.`);
    }
    return parsed;
}

/**
 * Validates and atomically writes a character state sidecar object.
 * @param {string} characterFilePath
 * @param {unknown} namespace
 * @param {object} state
 * @returns {void}
 */
export function writeCharacterStateSidecar(characterFilePath, namespace, state) {
    const stateFilePath = requireCharacterStateSidecarPath(characterFilePath, namespace);
    assertStateObject(state, 'Character state must be a JSON object.');
    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    writeFileAtomicSync(stateFilePath, JSON.stringify(state), 'utf8');
}

/**
 * Applies RFC 6902 JSON Patch operations to a character state sidecar, seeding `{}` if absent.
 * Lets storage patch errors (`PatchTestFailedError`, `PatchMissingParentError`, `UnsupportedPatchOpError`)
 * propagate untouched.
 * @param {string} characterFilePath
 * @param {unknown} namespace
 * @param {object[]} operations
 * @returns {{ applied: number, created: boolean, state: object }}
 */
export function patchCharacterStateSidecar(characterFilePath, namespace, operations) {
    const stateFilePath = requireCharacterStateSidecarPath(characterFilePath, namespace);
    if (!Array.isArray(operations) || operations.length === 0) {
        throw new CharacterValidationError('Expected a non-empty array of JSON Patch operations.');
    }

    const existing = readCharacterStateSidecar(characterFilePath, namespace);
    const seed = existing ?? {};
    const next = applyJsonPatch(seed, operations);
    assertStateObject(next, 'Character state patch result must be an object.');

    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    writeFileAtomicSync(stateFilePath, JSON.stringify(next), 'utf8');
    return {
        applied: operations.length,
        created: existing == null,
        state: next,
    };
}

/**
 * Deletes a character state sidecar file if present.
 * @param {string} characterFilePath
 * @param {unknown} namespace
 * @returns {boolean} True when an existing sidecar was removed
 */
export function deleteCharacterStateSidecar(characterFilePath, namespace) {
    const stateFilePath = requireCharacterStateSidecarPath(characterFilePath, namespace);
    if (!fs.existsSync(stateFilePath)) {
        return false;
    }
    try {
        fs.unlinkSync(stateFilePath);
        return true;
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return false;
        }
        throw error;
    }
}

/**
 * Lists all state sidecar file paths belonging to `characterFilePath`.
 * @param {string} characterFilePath
 * @returns {string[]}
 */
export function getAllCharacterStateSidecarPaths(characterFilePath) {
    if (typeof characterFilePath !== 'string' || !characterFilePath.trim()) {
        return [];
    }
    const parsed = path.parse(characterFilePath);
    if (!fs.existsSync(parsed.dir)) {
        return [];
    }
    const prefix = `${parsed.name}${CHARACTER_STATE_FILE_PREFIX}`;
    const files = fs.readdirSync(parsed.dir, { withFileTypes: true });
    return files
        .filter(entry => entry.isFile())
        .map(entry => entry.name)
        .filter(fileName => fileName.startsWith(prefix) && fileName.endsWith(CHARACTER_STATE_FILE_SUFFIX))
        .sort()
        .map(fileName => path.join(parsed.dir, fileName));
}

/**
 * Lists all state sidecar namespace names belonging to `characterFilePath`, sorted ascending.
 * @param {string} characterFilePath
 * @returns {string[]}
 */
export function listCharacterStateSidecarNamespaces(characterFilePath) {
    if (typeof characterFilePath !== 'string' || !characterFilePath.trim()) {
        return [];
    }
    const parsed = path.parse(characterFilePath);
    const prefix = `${parsed.name}${CHARACTER_STATE_FILE_PREFIX}`;
    return getAllCharacterStateSidecarPaths(characterFilePath)
        .map(sidecarPath => path.basename(sidecarPath).slice(prefix.length, -CHARACTER_STATE_FILE_SUFFIX.length))
        .filter(Boolean)
        .sort();
}

/**
 * Reads all valid JSON object sidecar states belonging to `characterFilePath` for snapshots.
 * @param {string} characterFilePath
 * @returns {Array<{ namespace: string, data: object }>}
 */
export function readAllCharacterStateSidecars(characterFilePath) {
    const parsedCharacterPath = path.parse(characterFilePath);
    const sidecarPrefix = `${parsedCharacterPath.name}${CHARACTER_STATE_FILE_PREFIX}`;
    return getAllCharacterStateSidecarPaths(characterFilePath)
        .map(sidecarPath => {
            const raw = tryReadFileSync(sidecarPath);
            if (!raw) {
                return null;
            }

            const data = tryParse(raw);
            if (!_.isObjectLike(data) || Array.isArray(data)) {
                console.warn(`Invalid character state sidecar JSON: ${sidecarPath}`);
                return null;
            }

            const fileName = path.basename(sidecarPath);
            const namespace = fileName.slice(sidecarPrefix.length, -CHARACTER_STATE_FILE_SUFFIX.length);
            if (!namespace) {
                return null;
            }

            return { namespace, data };
        })
        .filter(Boolean);
}

/**
 * Moves all sidecar state files from `sourceCharacterPath` to `targetCharacterPath`,
 * aborting before any writes if any destination sidecar already exists.
 * @param {string} sourceCharacterPath
 * @param {string} targetCharacterPath
 * @returns {void}
 */
export function renameAllCharacterStateSidecars(sourceCharacterPath, targetCharacterPath) {
    const sourceParsed = path.parse(sourceCharacterPath);
    const targetParsed = path.parse(targetCharacterPath);
    const sourcePrefix = `${sourceParsed.name}${CHARACTER_STATE_FILE_PREFIX}`;
    const targetPrefix = `${targetParsed.name}${CHARACTER_STATE_FILE_PREFIX}`;
    const sourceFiles = getAllCharacterStateSidecarPaths(sourceCharacterPath);
    if (sourceFiles.length === 0) {
        return;
    }

    const renames = sourceFiles.map(sourceFilePath => {
        const sourceName = path.basename(sourceFilePath);
        const namespaceWithSuffix = sourceName.slice(sourcePrefix.length);
        const targetName = `${targetPrefix}${namespaceWithSuffix}`;
        const targetFilePath = path.join(targetParsed.dir, targetName);
        if (fs.existsSync(targetFilePath)) {
            throw new Error(`Character state sidecar rename collision: ${targetFilePath}`);
        }
        return { sourceFilePath, targetFilePath };
    });

    fs.mkdirSync(targetParsed.dir, { recursive: true });
    for (const { sourceFilePath, targetFilePath } of renames) {
        fs.renameSync(sourceFilePath, targetFilePath);
    }
}
