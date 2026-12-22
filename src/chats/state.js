import { getChatRepo } from '../storage/index.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { scheduleChatBackup } from './backups.js';
import { normalizeOperations, resolveChatTarget, withOptionalSyncGate } from './common.js';
import { ChatValidationError, classifyChatPatchError } from './errors.js';
import { applyChatStatePatch, normalizeChatStateNamespace } from './transforms.js';

/**
 * Reads a single namespaced state document bound to a chat.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {string} namespace
 * @returns {Promise<object | null>}
 */
export async function getChatState(owner, target, namespace) {
    const resolved = resolveChatTarget(owner, target);
    const safeNamespace = normalizeChatStateNamespace(namespace);
    if (!safeNamespace) {
        throw new ChatValidationError('invalid_namespace', 400);
    }
    return getChatRepo().getState(
        resolved.handle,
        resolved.charDir,
        resolved.name,
        safeNamespace,
        resolved.repoOptions,
    );
}

/**
 * Reads multiple namespaced state documents bound to a chat in one transaction.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {string[]} namespaces
 * @returns {Promise<Record<string, object | null>>}
 */
export async function getChatStateBatch(owner, target, namespaces) {
    const resolved = resolveChatTarget(owner, target);
    const safeNamespaces = [...new Set(
        (Array.isArray(namespaces) ? namespaces : [])
            .map(ns => normalizeChatStateNamespace(ns))
            .filter(Boolean),
    )];
    if (safeNamespaces.length === 0) {
        throw new ChatValidationError('invalid_namespaces', 400);
    }
    return getChatRepo().getStateBatch(
        resolved.handle,
        resolved.charDir,
        resolved.name,
        safeNamespaces,
        resolved.repoOptions,
    );
}

/**
 * Lists all state sidecar namespaces bound to a chat, sorted ascending.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @returns {Promise<string[]>}
 */
export async function listChatStateNamespaces(owner, target) {
    const resolved = resolveChatTarget(owner, target);
    const namespaces = await getChatRepo().listStateNamespaces(
        resolved.handle,
        resolved.charDir,
        resolved.name,
        resolved.repoOptions,
    );
    return [...namespaces].sort();
}

async function scheduleChatStateBackup(owner, resolved, repo, contextLabel) {
    if (!owner?.directories?.backups || !resolved.backupName) {
        return;
    }
    try {
        const chatDoc = await repo.get(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
        if (chatDoc) {
            scheduleChatBackup({
                handle: resolved.handle,
                backupName: resolved.backupName,
                backupDirectory: owner.directories.backups,
                header: chatDoc.header,
                body: chatDoc.body,
                integrity: chatDoc.integrity,
                contextLabel,
            });
        }
    } catch (backupErr) {
        console.error(`Chat backup after ${contextLabel} failed`, backupErr);
    }
}

/**
 * Applies RFC6902 patch operations to a namespaced chat state sidecar via ChatRepo.patchState.
 * Triggers a backup when the parent chat exists.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {{ namespace: string, operations: object[] | object, syncGate?: boolean }} options
 * @returns {Promise<{ applied: number, created: boolean }>}
 */
export async function patchChatState(
    owner,
    target,
    { namespace, operations, syncGate = true } = {},
) {
    assertWritable();
    const resolved = resolveChatTarget(owner, target);
    const safeNamespace = normalizeChatStateNamespace(namespace);
    if (!safeNamespace) {
        throw new ChatValidationError('invalid_namespace', 400);
    }

    const normalizedOperations = normalizeOperations(operations);
    if (normalizedOperations.length === 0) {
        throw new ChatValidationError('operations_required', 400);
    }

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        let patchResult;
        try {
            patchResult = await repo.patchState(
                resolved.handle,
                resolved.charDir,
                resolved.name,
                safeNamespace,
                (seed) => applyChatStatePatch(seed, normalizedOperations),
                resolved.repoOptions,
            );
        } catch (error) {
            const classified = classifyChatPatchError(error);
            if (classified) {
                throw classified;
            }
            throw error;
        }

        await scheduleChatStateBackup(owner, resolved, repo, 'state/patch');

        return {
            applied: patchResult.meta.applied,
            created: patchResult.created,
        };
    });
}

/**
 * Writes a full namespaced chat state document via ChatRepo.setState.
 * Triggers a backup when the parent chat exists.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {{ namespace: string, data: object, syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true }>}
 */
export async function setChatState(
    owner,
    target,
    { namespace, data, syncGate = true } = {},
) {
    assertWritable();
    const resolved = resolveChatTarget(owner, target);
    const safeNamespace = normalizeChatStateNamespace(namespace);
    if (!safeNamespace) {
        throw new ChatValidationError('invalid_namespace', 400);
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ChatValidationError('invalid_state', 400);
    }

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        await repo.setState(
            resolved.handle,
            resolved.charDir,
            resolved.name,
            safeNamespace,
            data,
            resolved.repoOptions,
        );
        await scheduleChatStateBackup(owner, resolved, repo, 'state/set');
        return { ok: true };
    });
}

/**
 * Deletes a namespaced state sidecar bound to a chat.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {string} namespace
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ deleted: true }>}
 */
export async function deleteChatState(owner, target, namespace, { syncGate = true } = {}) {
    assertWritable();
    const resolved = resolveChatTarget(owner, target);
    const safeNamespace = normalizeChatStateNamespace(namespace);
    if (!safeNamespace) {
        throw new ChatValidationError('invalid_namespace', 400);
    }

    return withOptionalSyncGate(owner, syncGate, async () => {
        await getChatRepo().deleteState(
            resolved.handle,
            resolved.charDir,
            resolved.name,
            safeNamespace,
            resolved.repoOptions,
        );
        return { deleted: true };
    });
}
