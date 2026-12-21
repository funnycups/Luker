import fs from 'node:fs';

import _ from 'lodash';

import { assertWritable } from '../storage/read-only-mode.js';
import { resolveCharacterPath, withOptionalSyncGate } from './common.js';
import { CharacterNotFoundError, CharacterValidationError } from './errors.js';
import { withCharacterFileLocks } from './locks.js';
import {
    deleteCharacterStateSidecar,
    listCharacterStateSidecarNamespaces,
    normalizeCharacterStateNamespace,
    patchCharacterStateSidecar,
    readCharacterStateSidecar,
    writeCharacterStateSidecar,
} from './state.js';

/**
 * Reads a single character state sidecar JSON object.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} avatarUrl Character PNG filename
 * @param {unknown} namespace State namespace
 * @returns {Promise<object | null>}
 */
export async function getCharacterState(owner, avatarUrl, namespace) {
    const characterPath = resolveCharacterPath(owner, avatarUrl);
    const safeNamespace = normalizeCharacterStateNamespace(namespace);
    if (!safeNamespace) {
        throw new CharacterValidationError('Invalid character state namespace.');
    }
    return readCharacterStateSidecar(characterPath, safeNamespace);
}

/**
 * Reads multiple character state sidecar JSON objects keyed by normalized namespace.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} avatarUrl Character PNG filename
 * @param {unknown[]} namespaces State namespaces
 * @returns {Promise<Record<string, object | null>>}
 */
export async function getCharacterStateBatch(owner, avatarUrl, namespaces) {
    const characterPath = resolveCharacterPath(owner, avatarUrl);
    const rawNamespaces = Array.isArray(namespaces) ? namespaces : [];
    const seen = new Set();
    const normalized = [];
    for (const ns of rawNamespaces) {
        const n = normalizeCharacterStateNamespace(ns);
        if (!n || seen.has(n)) continue;
        seen.add(n);
        normalized.push(n);
    }
    if (normalized.length === 0) {
        throw new CharacterValidationError('Expected namespaces to be a non-empty array of strings.');
    }

    const data = {};
    for (const ns of normalized) {
        data[ns] = readCharacterStateSidecar(characterPath, ns);
    }
    return data;
}

/**
 * Lists all state sidecar namespace names belonging to a character, sorted ascending.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {{ avatarUrl?: string } | string} [options]
 * @returns {Promise<string[]>}
 */
export async function listCharacterStateNamespaces(owner, options = {}) {
    const avatarUrl = typeof options === 'string' ? options : options?.avatarUrl;
    const characterPath = resolveCharacterPath(owner, avatarUrl);
    return listCharacterStateSidecarNamespaces(characterPath);
}

/**
 * Writes a character state sidecar object for an existing character.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.avatarUrl Character PNG filename
 * @param {unknown} options.namespace State namespace
 * @param {object} options.data State JSON object
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ ok: true }>}
 */
export async function setCharacterState(owner, { avatarUrl, namespace, data, syncGate = true } = {}) {
    const characterPath = resolveCharacterPath(owner, avatarUrl);
    const safeNamespace = normalizeCharacterStateNamespace(namespace);
    if (!safeNamespace) {
        throw new CharacterValidationError('Invalid character state namespace.');
    }
    if (!_.isObjectLike(data) || Array.isArray(data)) {
        throw new CharacterValidationError('Character state must be a JSON object.');
    }
    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withCharacterFileLocks([characterPath], async () => {
            if (!fs.existsSync(characterPath)) {
                throw new CharacterNotFoundError('Character not found.');
            }
            writeCharacterStateSidecar(characterPath, safeNamespace, data);
            return { ok: true };
        }),
    );
}

/**
 * Applies RFC 6902 JSON Patch operations to a character state sidecar, seeding `{}` if absent.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.avatarUrl Character PNG filename
 * @param {unknown} options.namespace State namespace
 * @param {object[]} options.operations JSON Patch operations
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ ok: true, applied: number, created: boolean }>}
 */
export async function patchCharacterState(owner, { avatarUrl, namespace, operations, syncGate = true } = {}) {
    const characterPath = resolveCharacterPath(owner, avatarUrl);
    const safeNamespace = normalizeCharacterStateNamespace(namespace);
    if (!safeNamespace) {
        throw new CharacterValidationError('Invalid character state namespace.');
    }
    if (!Array.isArray(operations) || operations.length === 0) {
        throw new CharacterValidationError('Expected a non-empty array of JSON Patch operations.');
    }
    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withCharacterFileLocks([characterPath], async () => {
            if (!fs.existsSync(characterPath)) {
                throw new CharacterNotFoundError('Character not found.');
            }
            const result = patchCharacterStateSidecar(characterPath, safeNamespace, operations);
            return {
                ok: true,
                applied: result.applied,
                created: result.created,
            };
        }),
    );
}

/**
 * Deletes a character state sidecar file if present.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.avatarUrl Character PNG filename
 * @param {unknown} options.namespace State namespace
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ ok: true, deleted: boolean }>}
 */
export async function deleteCharacterState(owner, { avatarUrl, namespace, syncGate = true } = {}) {
    const characterPath = resolveCharacterPath(owner, avatarUrl);
    const safeNamespace = normalizeCharacterStateNamespace(namespace);
    if (!safeNamespace) {
        throw new CharacterValidationError('Invalid character state namespace.');
    }
    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withCharacterFileLocks([characterPath], async () => {
            const deleted = deleteCharacterStateSidecar(characterPath, safeNamespace);
            return { ok: true, deleted };
        }),
    );
}
