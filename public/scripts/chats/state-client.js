// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    createChatIntegrityStore,
    decideChatConflictRecovery,
    getChatStateTargetKey,
    isPlainObject,
    parseServerChatPayload,
    summarizeChatStateDivergence,
} from '../lib/chat-integrity-recovery.js';
import {
    attachObjectPatchTests,
    buildDiffablePatchOperations,
    buildObjectPatchOperations,
    buildObjectPatchOperationsAsync,
    decodeJsonPointerSegment,
    getJsonPointerValue,
    normalizeJsonObject,
} from '../lib/object-patch-worker.js';
import { STATE_ERROR_REASONS, makeStateError, makeStateOk } from '../lib/state-errors.js';
import {
    formatConflictHint,
    formatHttpErrorHint,
    formatTransportErrorHint,
    formatValidationArgsHint,
    formatValidationTargetHint,
} from '../lib/state-errors-format.js';
import { characters, this_chid } from '../state/character-catalog-store.js';
import { chat, chat_metadata } from '../state/chat-session-store.js';
import { main_api } from '../state/generation-runtime-store.js';
import { invalidateResourceReadsByPrefix, invalidateResourceReadsWhere } from '../resource-read.js';
import { invalidateStateResources, normalizeStateNamespace, readStateEnvelope } from '../state-resource.js';
import { getBoundPresetStateKeyPrefix } from '../lib/bound-preset-state-key.js';
import { BULK_RESOURCE_READ_CONCURRENCY, mapWithConcurrency } from '../util/concurrent-map.js';
import { applyPatch as applyJsonPatch } from '../util/fast-json-patch.js';
import { cloneAsJsonWire } from '../util/json-clone.js';
import { findCanonicalNameInList } from '../util/lookup-name.js';

export function extractTopMessageIndexFromPath(path) {
    if (typeof path !== 'string' || !path.startsWith('/')) {
        return null;
    }
    const firstSegment = decodeJsonPointerSegment(path.slice(1).split('/')[0] || '');
    if (!firstSegment || firstSegment === '-') {
        return null;
    }
    const index = Number(firstSegment);
    return Number.isInteger(index) && index >= 0 ? index : null;
}

export function attachChatMessagePatchTests(previousMessages, operations) {
    const sourceOperations = Array.isArray(operations)
        ? operations.filter(op => op && typeof op === 'object')
        : [];
    if (!Array.isArray(previousMessages) || sourceOperations.length === 0) {
        return sourceOperations;
    }

    // Shallow-copy the message array and lazily clone only touched message
    // entries before mutating in place (WeakSet tracks cloned object identities
    // so array shifts from add/remove never confuse ownership). Passing
    // mutateDocument=true on single-op applyJsonPatch avoids O(messages * ops)
    // full-chat deep cloning on large chats.
    let workingMessages = previousMessages.slice();
    const clonedMessages = new WeakSet();
    const ensureMessageCloned = (idx) => {
        if (!Number.isInteger(idx) || idx < 0 || idx >= workingMessages.length) {
            return;
        }
        const entry = workingMessages[idx];
        if (entry && typeof entry === 'object' && !clonedMessages.has(entry)) {
            const cloned = cloneAsJsonWire(entry);
            workingMessages[idx] = cloned;
            if (cloned && typeof cloned === 'object') {
                clonedMessages.add(cloned);
            }
        }
    };

    let lastTestedIndex = null;
    /** @type {object[]} */
    const guardedOperations = [];

    for (const operation of sourceOperations) {
        const opName = String(operation.op || '').trim().toLowerCase();
        if (opName === 'test') {
            guardedOperations.push(operation);
            const testedIndex = extractTopMessageIndexFromPath(operation.path);
            if (Number.isInteger(testedIndex)) {
                lastTestedIndex = testedIndex;
            }
            continue;
        }

        const index = extractTopMessageIndexFromPath(operation.path);
        const isExistingMessagePropertyAdd = opName === 'add'
            && Number.isInteger(index)
            && typeof operation.path === 'string'
            && operation.path.startsWith(`/${index}/`);
        const shouldAddTest = (opName === 'replace' || opName === 'remove' || isExistingMessagePropertyAdd)
            && Number.isInteger(index)
            && index >= 0
            && index < workingMessages.length
            && index !== lastTestedIndex;

        if (shouldAddTest) {
            ensureMessageCloned(index);
            guardedOperations.push({
                op: 'test',
                path: `/${index}`,
                // Wire-form the test value so it matches the bytes server holds.
                // simulate-apply earlier in this loop can splice raw operation
                // values (sparse arrays, undefined fields) into workingMessages;
                // a structured-form test value would never match the JSON-parsed
                // shape server reads back.
                value: cloneAsJsonWire(workingMessages[index]),
            });
            lastTestedIndex = index;
        }

        guardedOperations.push(operation);

        if (Number.isInteger(index)) {
            ensureMessageCloned(index);
        } else if (opName !== 'add' || operation.path !== '/-') {
            for (let i = 0; i < workingMessages.length; i++) {
                ensureMessageCloned(i);
            }
        }

        try {
            const patchResult = applyJsonPatch(workingMessages, [operation], true, true);
            if (Array.isArray(patchResult?.newDocument)) {
                workingMessages = patchResult.newDocument;
            }
        } catch {
            // Keep operation list intact even if local simulation fails.
        }

        if (opName === 'add' || opName === 'remove') {
            lastTestedIndex = null;
        }
    }

    return guardedOperations;
}

export async function buildChatMessagePatchOperations(
    previousMessages,
    nextMessages,
    { nextIsWireForm = false, previousIsWireForm = false } = {},
) {
    const previous = Array.isArray(previousMessages) ? previousMessages : [];
    // Wire-form the next side so compare matches what server would see, not
    // the structured shape that mutated chat[] still carries (sparse slots,
    // undefined fields). Callers that already froze a wire-form snapshot via
    // cloneAsJsonWire can opt out of a second container-shell clone.
    const next = Array.isArray(nextMessages)
        ? (nextIsWireForm ? nextMessages : cloneAsJsonWire(nextMessages))
        : [];
    const operations = buildDiffablePatchOperations(previous, next, {
        maxOperations: 2000,
        leftAlreadyNormalized: previousIsWireForm,
        rightAlreadyNormalized: true,
        attachTests: false,
    });
    return attachChatMessagePatchTests(previous, operations);
}

function stripIntegrityForMetadataPatch(metadata) {
    // `integrity` is the chat's immutable identity UUID; excluding it from
    // metadata diffs prevents patch operations from mutating or clearing it.
    if (!isPlainObject(metadata)) {
        return {};
    }
    if (!Object.hasOwn(metadata, 'integrity')) {
        return metadata;
    }
    const stripped = { ...metadata };
    delete stripped.integrity;
    return stripped;
}

function attachAbsentKeyGuardsForObjectAdds(previousMetadata, operations) {
    if (!Array.isArray(operations) || operations.length === 0) {
        return operations;
    }
    const base = isPlainObject(previousMetadata) ? previousMetadata : {};
    const guarded = [];
    for (const op of operations) {
        if (
            op
            && typeof op === 'object'
            && String(op.op || '').trim().toLowerCase() === 'add'
            && typeof op.path === 'string'
            && op.path.startsWith('/')
        ) {
            const lastSlash = op.path.lastIndexOf('/');
            const parentPath = lastSlash === 0 ? '' : op.path.slice(0, lastSlash);
            const parentResolved = getJsonPointerValue(base, parentPath);
            const targetResolved = getJsonPointerValue(base, op.path);
            if (parentResolved.found && isPlainObject(parentResolved.value) && !targetResolved.found) {
                guarded.push({ op: 'test', path: op.path });
            }
        }
        guarded.push(op);
    }
    return guarded;
}

export function buildChatMetadataPatchOperations(previousMetadata, nextMetadata, options = {}) {
    const strippedPrev = stripIntegrityForMetadataPatch(previousMetadata);
    const ops = buildObjectPatchOperations(
        strippedPrev,
        stripIntegrityForMetadataPatch(nextMetadata),
        {
            maxOperations: 2000,
            leftAlreadyNormalized: options?.leftAlreadyNormalized === true,
            rightAlreadyNormalized: options?.rightAlreadyNormalized === true,
            alreadyNormalized: options?.alreadyNormalized === true,
        },
    );
    return attachAbsentKeyGuardsForObjectAdds(strippedPrev, ops);
}

export async function buildChatMetadataPatchOperationsAsync(previousMetadata, nextMetadata, options = {}) {
    const strippedPrev = stripIntegrityForMetadataPatch(previousMetadata);
    const ops = await buildObjectPatchOperationsAsync(
        strippedPrev,
        stripIntegrityForMetadataPatch(nextMetadata),
        {
            maxOperations: 2000,
            leftAlreadyNormalized: options?.leftAlreadyNormalized === true,
            rightAlreadyNormalized: options?.rightAlreadyNormalized === true,
            alreadyNormalized: options?.alreadyNormalized === true,
        },
    );
    return attachAbsentKeyGuardsForObjectAdds(strippedPrev, ops);
}

/**
 * Builds lightweight mutation metadata for a chat message index.
 * @param {number} messageId Message index in current chat array.
 * @param {object[]} [messages=[]] Source messages.
 * @returns {{messageId:number, playableSeq:number|null, assistantSeq:number|null, isUser:boolean, isAssistant:boolean, isSystem:boolean}|null}
 */
export function getChatMessageMutationMeta(messageId, messages = []) {
    const source = Array.isArray(messages) ? messages : [];
    const resolvedId = Math.floor(Number(messageId));
    if (!Number.isInteger(resolvedId) || resolvedId < 0 || resolvedId >= source.length) {
        return null;
    }

    const message = source[resolvedId];
    if (!message) {
        return null;
    }

    const playableSeq = !message.is_system
        ? source.slice(0, resolvedId + 1).reduce((count, item) => count + (item && !item.is_system ? 1 : 0), 0)
        : null;
    const assistantSeq = !message.is_system && !message.is_user
        ? source.slice(0, resolvedId + 1).reduce((count, item) => count + (item && !item.is_system && !item.is_user ? 1 : 0), 0)
        : null;

    return {
        messageId: resolvedId,
        playableSeq,
        assistantSeq,
        isUser: Boolean(message.is_user),
        isAssistant: Boolean(!message.is_system && !message.is_user),
        isSystem: Boolean(message.is_system),
    };
}

async function readChatWriteConflictPayload(response) {
    if (!response || typeof response.clone !== 'function') {
        return null;
    }

    try {
        return await response.clone().json();
    } catch {
        return null;
    }
}

export function createChatStateClient(host) {
    const chatStateRequestCache = new Map();
    const presetStateRequestCache = new Map();
    const chatStateRequestGeneration = new Map();
    const presetStateRequestGeneration = new Map();
    let chatWriteQueue = Promise.resolve();

    const doFetch = (...args) => (host.fetchImpl ?? globalThis.fetch)(...args);
    const readState = (...args) => (host.readStateEnvelope ?? readStateEnvelope)(...args);
    const invalidateState = (...args) => (host.invalidateStateResources ?? invalidateStateResources)(...args);

    /**
     * Builds chat-state target payload for state/get|patch|delete endpoints.
     * @param {object|null} [target] Explicit target override.
     * @returns {object|null} Request target payload or null when no active chat target is available.
     */
    function resolveChatStateTarget(target = null) {
        if (target && typeof target === 'object') {
            if (target.is_group) {
                const id = String(target.id || '').trim();
                return id ? { is_group: true, id } : null;
            }
            const avatar_url = String(target.avatar_url || '').trim();
            const file_name = String(target.file_name || '').trim();
            const char_name = String(target.char_name || '').trim();
            return avatar_url && file_name
                ? { is_group: false, avatar_url, file_name, ...(char_name ? { char_name } : {}) }
                : null;
        }

        const selectedGroup = host.getSelectedGroup();
        if (selectedGroup) {
            const group = (host.getGroups() || []).find(x => x.id == selectedGroup);
            const groupChatId = String(group?.chat_id || '').trim();
            return groupChatId ? { is_group: true, id: groupChatId } : null;
        }

        const avatar_url = String(characters[this_chid]?.avatar || '').trim();
        const file_name = String(characters[this_chid]?.chat || '').trim();
        const char_name = String(host.getCharacterName(characters[this_chid]) || '').trim();
        return avatar_url && file_name
            ? { is_group: false, avatar_url, file_name, ...(char_name ? { char_name } : {}) }
            : null;
    }

    const chatIntegrityStore = host.chatIntegrityStore ?? createChatIntegrityStore({
        getActiveTarget: () => resolveChatStateTarget(),
        getLiveChatMetadata: () => chat_metadata,
        clone: cloneAsJsonWire,
    });

    function normalizePresetStateApiId(apiId = '') {
        const normalized = String(apiId || (main_api === 'koboldhorde' ? 'kobold' : main_api) || '').trim();
        if (!normalized) {
            return '';
        }
        return normalized === 'koboldhorde' ? 'kobold' : normalized;
    }

    function resolvePresetStateTarget(target = null) {
        if (target && typeof target === 'object') {
            const apiId = normalizePresetStateApiId(target.collection || target.apiId || target.type || '');
            const requestedName = String(target.name || '').trim();
            if (!apiId || !requestedName) {
                return null;
            }
            const manager = host.getPresetManager(apiId);
            const resolvedName = typeof manager?.resolvePresetName === 'function'
                ? manager.resolvePresetName(requestedName)
                : (findCanonicalNameInList(manager?.getAllPresets?.() || [], requestedName) || requestedName);
            return resolvedName
                ? { apiId, name: resolvedName }
                : { apiId, name: requestedName };
        }

        const apiId = normalizePresetStateApiId();
        const manager = host.getPresetManager(apiId);
        const name = String(manager?.getSelectedPresetName?.() || '').trim();
        return apiId && name ? { apiId, name } : null;
    }

    function getPresetStateTargetKey(target) {
        if (!target || typeof target !== 'object') {
            return '';
        }
        const apiId = normalizePresetStateApiId(target.collection || target.apiId || target.type || '');
        const name = String(target.name || '').trim();
        return apiId && name
            ? `preset:${apiId}:${name.toLowerCase()}`
            : '';
    }

    function getPresetStateRequestKey(target, namespace) {
        return `${getPresetStateTargetKey(target)}::${normalizeStateNamespace(namespace)}`;
    }

    async function invalidatePresetStateRequestCache(target, namespaces = []) {
        const targetKey = getPresetStateTargetKey(target);
        if (!targetKey) {
            return;
        }

        const normalizedNamespaces = [...new Set((Array.isArray(namespaces) ? namespaces : [namespaces])
            .map(normalizeStateNamespace)
            .filter(Boolean))];
        for (const namespace of normalizedNamespaces) {
            const key = getPresetStateRequestKey(target, namespace);
            presetStateRequestCache.delete(key);
            presetStateRequestGeneration.set(key, (presetStateRequestGeneration.get(key) || 0) + 1);
        }
        await invalidateState('/api/presets/state/get', {
            apiId: normalizePresetStateApiId(target.collection || target.apiId || target.type),
            name: target.name,
        }, normalizedNamespaces);
    }

    async function invalidateAllPresetStateRequestCache(target = null) {
        if (target === null || target === undefined) {
            for (const cacheKey of new Set([...presetStateRequestCache.keys(), ...presetStateRequestGeneration.keys()])) {
                presetStateRequestCache.delete(cacheKey);
                presetStateRequestGeneration.set(cacheKey, (presetStateRequestGeneration.get(cacheKey) || 0) + 1);
            }
            invalidateResourceReadsByPrefix('/api/presets/state/get?');
            return;
        }

        const targetKey = getPresetStateTargetKey(target);
        if (!targetKey) {
            return;
        }

        for (const cacheKey of new Set([...presetStateRequestCache.keys(), ...presetStateRequestGeneration.keys()])) {
            if (cacheKey.startsWith(`${targetKey}::`)) {
                presetStateRequestCache.delete(cacheKey);
                presetStateRequestGeneration.set(cacheKey, (presetStateRequestGeneration.get(cacheKey) || 0) + 1);
            }
        }
        await invalidateState('/api/presets/state/get', {
            apiId: normalizePresetStateApiId(target.collection || target.apiId || target.type),
            name: target.name,
        });
    }

    async function invalidatePresetStateCache({ target = null, namespaces = null } = {}) {
        const hasExplicitTarget = target !== null && target !== undefined;
        const hasNamespaceFilter = namespaces !== null && namespaces !== undefined;
        const normalizedNamespaces = hasNamespaceFilter
            ? [...new Set((Array.isArray(namespaces) ? namespaces : [namespaces])
                .map(normalizeStateNamespace)
                .filter(Boolean))]
            : null;
        if (hasNamespaceFilter && normalizedNamespaces.length === 0) {
            return;
        }

        if (hasExplicitTarget) {
            if (typeof target === 'object' && target.avatar && !target.name) {
                const prefix = getBoundPresetStateKeyPrefix(target.avatar);
                const targetApiId = target.collection || target.apiId || target.type
                    ? normalizePresetStateApiId(target.collection || target.apiId || target.type)
                    : '';
                const namespaceSet = normalizedNamespaces ? new Set(normalizedNamespaces) : null;
                for (const cacheKey of new Set([...presetStateRequestCache.keys(), ...presetStateRequestGeneration.keys()])) {
                    if (!cacheKey.startsWith('preset:')) {
                        continue;
                    }
                    const sep = cacheKey.lastIndexOf('::');
                    if (sep < 0) {
                        continue;
                    }
                    const ns = cacheKey.slice(sep + 2);
                    if (namespaceSet && !namespaceSet.has(ns)) {
                        continue;
                    }
                    const head = cacheKey.slice('preset:'.length, sep);
                    const colonIdx = head.indexOf(':');
                    if (colonIdx < 0) {
                        continue;
                    }
                    const keyApiId = head.slice(0, colonIdx);
                    const keyName = head.slice(colonIdx + 1);
                    if (targetApiId && keyApiId !== targetApiId) {
                        continue;
                    }
                    if (!keyName.startsWith(prefix)) {
                        continue;
                    }
                    presetStateRequestCache.delete(cacheKey);
                    presetStateRequestGeneration.set(cacheKey, (presetStateRequestGeneration.get(cacheKey) || 0) + 1);
                }
                invalidateResourceReadsWhere((url) => {
                    if (!url.startsWith('/api/presets/state/get?')) {
                        return false;
                    }
                    const query = new URLSearchParams(url.slice('/api/presets/state/get?'.length));
                    if (targetApiId && normalizePresetStateApiId(query.get('apiId') || '') !== targetApiId) {
                        return false;
                    }
                    const queryName = String(query.get('name') || '').trim();
                    if (!queryName.startsWith(prefix)) {
                        return false;
                    }
                    if (namespaceSet && !namespaceSet.has(normalizeStateNamespace(query.get('namespace') || ''))) {
                        return false;
                    }
                    return true;
                });
                return;
            }
            const resolvedTarget = resolvePresetStateTarget(target);
            if (!resolvedTarget) {
                return;
            }
            if (normalizedNamespaces) {
                await invalidatePresetStateRequestCache(resolvedTarget, normalizedNamespaces);
                return;
            }
            await invalidateAllPresetStateRequestCache(resolvedTarget);
            return;
        }

        if (!normalizedNamespaces) {
            await invalidateAllPresetStateRequestCache(null);
            return;
        }

        const namespaceSet = new Set(normalizedNamespaces);
        for (const cacheKey of new Set([...presetStateRequestCache.keys(), ...presetStateRequestGeneration.keys()])) {
            const sep = cacheKey.lastIndexOf('::');
            const ns = sep >= 0 ? cacheKey.slice(sep + 2) : '';
            if (namespaceSet.has(ns)) {
                presetStateRequestCache.delete(cacheKey);
                presetStateRequestGeneration.set(cacheKey, (presetStateRequestGeneration.get(cacheKey) || 0) + 1);
            }
        }
        invalidateResourceReadsWhere((url) => {
            if (!url.startsWith('/api/presets/state/get?')) {
                return false;
            }
            const query = new URLSearchParams(url.slice('/api/presets/state/get?'.length));
            return namespaceSet.has(normalizeStateNamespace(query.get('namespace') || ''));
        });
    }

    function getChatStateRequestKey(target, namespace) {
        return `${getChatStateTargetKey(target)}::${normalizeStateNamespace(namespace)}`;
    }

    async function invalidateChatStateRequestCache(target, namespaces = []) {
        const targetKey = getChatStateTargetKey(target);
        if (!targetKey) {
            return;
        }

        const normalizedNamespaces = [...new Set((Array.isArray(namespaces) ? namespaces : [namespaces])
            .map(normalizeStateNamespace)
            .filter(Boolean))];
        for (const namespace of normalizedNamespaces) {
            const key = getChatStateRequestKey(target, namespace);
            chatStateRequestCache.delete(key);
            chatStateRequestGeneration.set(key, (chatStateRequestGeneration.get(key) || 0) + 1);
        }
        await invalidateState('/api/chats/state/get', {
            is_group: target.is_group ? 'true' : 'false',
            id: target.id,
            avatar_url: target.avatar_url,
            file_name: target.file_name,
        }, normalizedNamespaces);
    }

    async function invalidateChatStateCache({ target = null, namespaces = null } = {}) {
        const hasExplicitTarget = target !== null && target !== undefined;
        const hasNamespaceFilter = namespaces !== null && namespaces !== undefined;
        const normalizedNamespaces = hasNamespaceFilter
            ? [...new Set((Array.isArray(namespaces) ? namespaces : [namespaces])
                .map(normalizeStateNamespace)
                .filter(Boolean))]
            : null;
        if (hasNamespaceFilter && normalizedNamespaces.length === 0) {
            return;
        }

        const resolvedTarget = hasExplicitTarget
            ? resolveChatStateTarget(target)
            : resolveChatStateTarget();

        if (hasExplicitTarget) {
            if (!resolvedTarget) {
                return;
            }
            if (normalizedNamespaces) {
                await invalidateChatStateRequestCache(resolvedTarget, normalizedNamespaces);
                return;
            }
            const targetKey = getChatStateTargetKey(resolvedTarget);
            for (const cacheKey of new Set([...chatStateRequestCache.keys(), ...chatStateRequestGeneration.keys()])) {
                if (cacheKey.startsWith(`${targetKey}::`)) {
                    chatStateRequestCache.delete(cacheKey);
                    chatStateRequestGeneration.set(cacheKey, (chatStateRequestGeneration.get(cacheKey) || 0) + 1);
                }
            }
            await invalidateState('/api/chats/state/get', {
                is_group: resolvedTarget.is_group ? 'true' : 'false',
                id: resolvedTarget.id,
                avatar_url: resolvedTarget.avatar_url,
                file_name: resolvedTarget.file_name,
            });
            return;
        }

        if (!normalizedNamespaces) {
            for (const cacheKey of new Set([...chatStateRequestCache.keys(), ...chatStateRequestGeneration.keys()])) {
                chatStateRequestCache.delete(cacheKey);
                chatStateRequestGeneration.set(cacheKey, (chatStateRequestGeneration.get(cacheKey) || 0) + 1);
            }
            invalidateResourceReadsByPrefix('/api/chats/state/get?');
            if (resolvedTarget) {
                await invalidateState('/api/chats/state/get', {
                    is_group: resolvedTarget.is_group ? 'true' : 'false',
                    id: resolvedTarget.id,
                    avatar_url: resolvedTarget.avatar_url,
                    file_name: resolvedTarget.file_name,
                });
            }
            return;
        }

        if (resolvedTarget) {
            await invalidateChatStateRequestCache(resolvedTarget, normalizedNamespaces);
            return;
        }

        const namespaceSet = new Set(normalizedNamespaces);
        for (const cacheKey of new Set([...chatStateRequestCache.keys(), ...chatStateRequestGeneration.keys()])) {
            const sep = cacheKey.lastIndexOf('::');
            const ns = sep >= 0 ? cacheKey.slice(sep + 2) : '';
            if (namespaceSet.has(ns)) {
                chatStateRequestCache.delete(cacheKey);
                chatStateRequestGeneration.set(cacheKey, (chatStateRequestGeneration.get(cacheKey) || 0) + 1);
            }
        }
        invalidateResourceReadsWhere((url) => {
            if (!url.startsWith('/api/chats/state/get?')) {
                return false;
            }
            const query = new URLSearchParams(url.slice('/api/chats/state/get?'.length));
            return namespaceSet.has(normalizeStateNamespace(query.get('namespace') || ''));
        });
    }

    function rememberChatMetadataSnapshot(target = resolveChatStateTarget(), metadata = chat_metadata) {
        chatIntegrityStore.rememberMetadataSnapshot(target, metadata);
    }

    function seedChatMetadataSnapshot(target = null, metadata = chat_metadata) {
        const resolvedTarget = resolveChatStateTarget(target);
        rememberChatMetadataSnapshot(resolvedTarget, metadata);
    }

    function getChatMetadataSnapshot(target = null) {
        return chatIntegrityStore.getMetadataSnapshot(resolveChatStateTarget(target));
    }

    function rememberChatMessageSnapshot(target = resolveChatStateTarget(), messages = chat, options = undefined) {
        chatIntegrityStore.rememberMessageSnapshot(target, messages, options);
    }

    function seedChatMessageSnapshot(target = null, messages = chat, options = undefined) {
        const resolvedTarget = resolveChatStateTarget(target);
        rememberChatMessageSnapshot(resolvedTarget, messages, options);
    }

    function getChatMessageSnapshot(target = null) {
        return chatIntegrityStore.getMessageSnapshot(resolveChatStateTarget(target));
    }

    function markTargetForForceOverwriteOnNextSave(target, reason) {
        chatIntegrityStore.markTargetForForceOverwriteOnNextSave(target, reason);
    }

    function consumePendingForceOverwrite(target) {
        return chatIntegrityStore.consumePendingForceOverwrite(target);
    }

    function hasPendingForceOverwrite(target) {
        return chatIntegrityStore.hasPendingForceOverwrite(target);
    }

    function runSerializedChatWrite(task) {
        if (typeof task !== 'function') {
            return Promise.resolve(undefined);
        }

        const run = chatWriteQueue
            .catch(() => undefined)
            .then(() => task());

        chatWriteQueue = run.catch(() => undefined);
        return run;
    }

    function syncCurrentChatIntegrityFromMetadata(metadata = null) {
        chatIntegrityStore.syncCurrentChatIntegrityFromMetadata(metadata);
    }

    function isActiveChatStateTarget(target = null) {
        return chatIntegrityStore.isActiveTarget(resolveChatStateTarget(target));
    }

    function applyIntegrityFromWritePayloadToTarget(payload, target = null, metadata = null) {
        chatIntegrityStore.applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
    }

    function refreshSnapshotIntegrityFromActiveLive(target, metadata) {
        chatIntegrityStore.refreshSnapshotIntegrityFromActiveLive(target, metadata);
    }

    async function fetchCurrentServerChatSnapshot(target = resolveChatStateTarget(), { throwOnError = false } = {}) {
        const resolvedTarget = resolveChatStateTarget(target);
        if (!resolvedTarget) {
            return null;
        }

        if (resolvedTarget.is_group) {
            const payload = await host.loadGroupChat(resolvedTarget.id);
            const parsed = parseServerChatPayload(payload, { isGroup: true, clone: cloneAsJsonWire });
            if (!parsed.ok) {
                if (throwOnError) {
                    const error = new Error(parsed.error);
                    if (parsed.corrupted) error.corrupted = true;
                    else error.useGenericSaveToast = true;
                    throw error;
                }
                return null;
            }
            return {
                target: resolvedTarget,
                metadata: parsed.metadata,
                messages: parsed.messages,
                existsOnServer: parsed.existsOnServer,
            };
        }

        try {
            const charName = String(resolvedTarget.char_name || host.getCharacterName(characters[this_chid]) || '').trim();
            if (!charName) {
                if (throwOnError) {
                    const error = new Error('Missing character name for server chat snapshot');
                    error.useGenericSaveToast = true;
                    throw error;
                }
                return null;
            }

            const response = await doFetch('/api/chats/get', {
                method: 'POST',
                cache: 'no-cache',
                headers: host.getRequestHeaders(),
                body: JSON.stringify({
                    ch_name: charName,
                    file_name: resolvedTarget.file_name,
                    avatar_url: resolvedTarget.avatar_url,
                }),
            });

            if (!response.ok) {
                if (throwOnError) {
                    const errorPayload = typeof response.json === 'function'
                        ? await response.json().catch(() => null)
                        : null;
                    const error = new Error(`HTTP ${response.status}`);
                    error.useGenericSaveToast = true;
                    if (errorPayload?.corrupted) {
                        error.corrupted = true;
                    }
                    throw error;
                }
                return null;
            }

            const payload = await response.json();
            const parsed = parseServerChatPayload(payload, { isGroup: false, clone: cloneAsJsonWire });
            if (!parsed.ok) {
                console.warn(parsed.corrupted ? 'Server reported corrupted chat while fetching snapshot' : 'Unexpected server chat snapshot payload', resolvedTarget);
                if (throwOnError) {
                    const error = new Error(parsed.error);
                    if (parsed.corrupted) error.corrupted = true;
                    else error.useGenericSaveToast = true;
                    throw error;
                }
                return null;
            }

            if (parsed.existsOnServer && typeof host.ensureMessageMediaIsArray === 'function') {
                parsed.messages.forEach(host.ensureMessageMediaIsArray);
            }

            return {
                target: resolvedTarget,
                metadata: parsed.metadata,
                messages: parsed.messages,
                existsOnServer: parsed.existsOnServer,
            };
        } catch (error) {
            console.warn('Failed to fetch current server chat snapshot', error);
            if (throwOnError) {
                if (error && typeof error === 'object' && !error.corrupted) {
                    error.useGenericSaveToast = true;
                }
                throw error;
            }
            return null;
        }
    }

    function applyServerChatSnapshot(snapshot, metadataToSync = null) {
        return chatIntegrityStore.applyServerChatSnapshot(snapshot, metadataToSync);
    }

    async function applyOrRefreshConflictSnapshot(target, conflictSnapshot, metadataToSync = null, { allowNonForcedReadFailure = false } = {}) {
        const decision = chatIntegrityStore.evaluateConflictSnapshotReuse(target, conflictSnapshot, { allowNonForcedReadFailure });
        if (decision.action === 'rethrow') {
            throw decision.error;
        }
        if (decision.action === 'skip') {
            return null;
        }
        if (decision.action === 'apply') {
            return applyServerChatSnapshot(decision.snapshot, metadataToSync);
        }

        try {
            const refreshed = await fetchCurrentServerChatSnapshot(target, { throwOnError: true });
            return applyServerChatSnapshot(refreshed, metadataToSync);
        } catch (error) {
            if (!allowNonForcedReadFailure || error?.corrupted || hasPendingForceOverwrite(target)) {
                throw error;
            }
            return null;
        }
    }

    async function refreshChatWriteSnapshotsFromServer(target = resolveChatStateTarget()) {
        const snapshot = await fetchCurrentServerChatSnapshot(target);
        return applyServerChatSnapshot(snapshot);
    }

    function invalidateChatWriteSnapshot(target = resolveChatStateTarget()) {
        chatIntegrityStore.invalidateWriteSnapshot(target);
    }

    /**
     * Set a chat variable, optionally binding the write to a specific floor.
     */
    async function setVariable(name, value, options = {}) {
        if (!name || typeof name !== 'string') {
            throw new Error('[setVariable] name required (non-empty string)');
        }
        const floorOption = options?.floor;
        if (floorOption === undefined || floorOption === null) {
            if (!chat_metadata.variables || typeof chat_metadata.variables !== 'object') {
                chat_metadata.variables = {};
            }
            chat_metadata.variables[name] = value;
            host.saveMetadataDebounced();
            return value;
        }
        const messageId = Number(floorOption);
        if (!Number.isInteger(messageId) || messageId < 0 || messageId >= chat.length) {
            throw new Error(`[setVariable] floor ${floorOption} out of range (chat length ${chat.length})`);
        }
        const dot = name.indexOf('.');
        const op = dot >= 0
            ? { op: 'setvar', key: name.slice(0, dot), path: name.slice(dot + 1), value: String(value ?? '') }
            : { op: 'setvar', key: name, value: String(value ?? '') };
        host.pushFloorVarOp(messageId, op);
        await host.saveChatConditional();
        return value;
    }

    async function getChatStateBatch(namespaces, options = {}) {
        const cleaned = Array.from(new Set(
            (Array.isArray(namespaces) ? namespaces : [])
                .map(n => String(n || '').trim().toLowerCase())
                .filter(Boolean),
        ));
        if (cleaned.length === 0) {
            return { ok: true, results: new Map() };
        }
        const target = resolveChatStateTarget(options?.target || null);
        if (!target) {
            return {
                ok: false,
                results: new Map(),
                reason: STATE_ERROR_REASONS.VALIDATION_TARGET,
                hint: formatValidationTargetHint('no active chat (chatId resolution failed)'),
            };
        }

        const fromCache = new Map();
        const need = [];
        for (const ns of cleaned) {
            const requestKey = getChatStateRequestKey(target, ns);
            const cached = chatStateRequestCache.get(requestKey);
            if (cached !== undefined) {
                fromCache.set(ns, cached);
            } else {
                need.push(ns);
            }
        }
        if (need.length === 0) {
            return {
                ok: true,
                results: new Map(
                    cleaned.map(ns => [ns, { ok: true, state: fromCache.get(ns) ?? null }]),
                ),
            };
        }

        const generations = new Map(need.map((ns) => {
            const requestKey = getChatStateRequestKey(target, ns);
            const generation = chatStateRequestGeneration.get(requestKey) || 0;
            chatStateRequestGeneration.set(requestKey, generation);
            return [requestKey, generation];
        }));

        let payloads;
        try {
            payloads = await mapWithConcurrency(
                need,
                BULK_RESOURCE_READ_CONCURRENCY,
                (namespace, _index, signal) => readState('/api/chats/state/get', {
                    is_group: target.is_group ? 'true' : 'false',
                    id: target.id,
                    avatar_url: target.avatar_url,
                    file_name: target.file_name,
                    namespace,
                }, { signal }),
                { abortOnError: true },
            );
        } catch (error) {
            if (error?.status) {
                return {
                    ok: false,
                    results: new Map(),
                    reason: STATE_ERROR_REASONS.HTTP_ERROR,
                    hint: formatHttpErrorHint(error.status, '', error.message),
                };
            }
            console.warn('Chat state batch read failed (transport)', error);
            return {
                ok: false,
                results: new Map(),
                reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
                hint: formatTransportErrorHint(error?.message || error),
            };
        }

        const results = new Map();
        for (const ns of cleaned) {
            if (fromCache.has(ns)) {
                results.set(ns, { ok: true, state: fromCache.get(ns) ?? null });
                continue;
            }
            const index = need.indexOf(ns);
            const payload = payloads[index];
            const raw = payload && typeof payload === 'object' ? payload.data ?? null : null;
            const requestKey = getChatStateRequestKey(target, ns);
            if ((chatStateRequestGeneration.get(requestKey) || 0) === generations.get(requestKey)) {
                chatStateRequestCache.set(requestKey, raw);
            }
            results.set(ns, { ok: true, state: raw });
        }
        return { ok: true, results };
    }

    async function getChatState(namespace, options = {}) {
        const stateNamespace = String(namespace || '').trim().toLowerCase();
        if (!stateNamespace) {
            return {
                ok: false,
                state: null,
                reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
                hint: formatValidationArgsHint('namespace', 'must be a non-empty string'),
            };
        }
        const results = await getChatStateBatch([stateNamespace], options);
        if (!results.ok) {
            return { ok: false, state: null, reason: results.reason, hint: results.hint };
        }
        const entry = results.results.get(stateNamespace);
        // Per-namespace miss inside a successful batch is still ok:true with state:null.
        return entry ?? { ok: true, state: null };
    }

    async function patchChatState(namespace, operations, options = {}) {
        try {
            const stateNamespace = String(namespace || '').trim();
            if (!stateNamespace) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    formatValidationArgsHint('namespace', 'must be a non-empty string'),
                );
            }
            if (!Array.isArray(operations)) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    formatValidationArgsHint('operations', 'must be an array'),
                );
            }
            if (operations.length === 0) {
                return makeStateOk();
            }
            const target = resolveChatStateTarget(options?.target || null);
            if (!target) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_TARGET,
                    formatValidationTargetHint('no active chat (chatId resolution failed)'),
                );
            }
            await invalidateChatStateRequestCache(target, [stateNamespace]);
            const sourceOperations = operations.filter(op => op && typeof op === 'object');
            const baseOperations = sourceOperations.filter(op => String(op.op || '').trim().toLowerCase() !== 'test');
            if (baseOperations.length === 0) {
                return makeStateOk();
            }

            const patchOnce = async (baseState) => {
                const guardedOperations = attachObjectPatchTests(baseState || {}, baseOperations);
                return doFetch('/api/chats/state/patch', {
                    method: 'POST',
                    cache: 'no-cache',
                    headers: host.getRequestHeaders(),
                    body: JSON.stringify({
                        ...target,
                        namespace: stateNamespace,
                        operations: guardedOperations,
                    }),
                });
            };

            let current = await getChatState(stateNamespace, { target });
            if (!current.ok) return makeStateError(current.reason, current.hint);
            let response = await patchOnce(current.state);
            let retries = 0;

            if (response.status === 409) {
                retries = 1;
                await invalidateChatStateRequestCache(target, [stateNamespace]);
                current = await getChatState(stateNamespace, { target });
                if (!current.ok) return makeStateError(current.reason, current.hint);
                response = await patchOnce(current.state);
            }

            if (response.ok) {
                await invalidateChatStateRequestCache(target, [stateNamespace]);
                return makeStateOk();
            }

            if (response.status === 409) {
                return makeStateError(STATE_ERROR_REASONS.CONFLICT, formatConflictHint(retries));
            }
            const bodyText = await response.text().catch(() => '');
            return makeStateError(
                STATE_ERROR_REASONS.HTTP_ERROR,
                formatHttpErrorHint(response.status, response.statusText, bodyText),
            );
        } catch (error) {
            console.warn('Incremental chat state patch failed', error);
            return makeStateError(
                STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error),
            );
        }
    }

    async function updateChatState(namespace, updater, options = {}) {
        try {
            const stateNamespace = String(namespace || '').trim();
            if (!stateNamespace) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    formatValidationArgsHint('namespace', 'must be a non-empty string'),
                );
            }
            if (typeof updater !== 'function') {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    formatValidationArgsHint('updater', `must be a function (got: ${typeof updater})`),
                );
            }

            const target = resolveChatStateTarget(options?.target || null);
            if (!target) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_TARGET,
                    formatValidationTargetHint('no active chat (chatId resolution failed)'),
                );
            }
            const maxOperations = Number.isInteger(options?.maxOperations) && options.maxOperations > 0
                ? Number(options.maxOperations)
                : 2000;
            const maxRetries = Number.isInteger(options?.maxRetries) && options.maxRetries >= 0
                ? Number(options.maxRetries)
                : 1;

            let lastFailure = null;
            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                await invalidateChatStateRequestCache(target, [stateNamespace]);
                const current = await getChatState(stateNamespace, { target });
                if (!current.ok) return makeStateError(current.reason, current.hint);
                const currentState = normalizeJsonObject(current.state);
                let nextStateRaw;
                try {
                    nextStateRaw = await updater(cloneAsJsonWire(currentState), {
                        attempt,
                        target: cloneAsJsonWire(target),
                        namespace: stateNamespace,
                    });
                } catch (reducerError) {
                    return makeStateError(
                        STATE_ERROR_REASONS.VALIDATION_ARGS,
                        `reducer threw: ${String(reducerError?.message || reducerError)}`,
                    );
                }

                if (nextStateRaw === undefined || nextStateRaw === null) {
                    return makeStateOk({ state: currentState, updated: false });
                }

                const nextState = normalizeJsonObject(nextStateRaw);
                const operations = options?.asyncDiff === false
                    ? buildObjectPatchOperations(currentState, nextState, { maxOperations, alreadyNormalized: true })
                    : await buildObjectPatchOperationsAsync(currentState, nextState, { maxOperations, alreadyNormalized: true });
                if (operations.length === 0) {
                    return makeStateOk({ state: nextState, updated: false });
                }

                const patchResult = await patchChatState(stateNamespace, operations, { target });
                if (patchResult.ok) {
                    return makeStateOk({ state: nextState, updated: true });
                }
                lastFailure = patchResult;
                // Only CONFLICT is retried — other failures short-circuit.
                if (patchResult.reason !== STATE_ERROR_REASONS.CONFLICT) {
                    return patchResult;
                }
            }
            return lastFailure ?? makeStateError(STATE_ERROR_REASONS.CONFLICT, formatConflictHint(maxRetries));
        } catch (error) {
            console.warn('Incremental chat state update failed', error);
            return makeStateError(
                STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error),
            );
        }
    }

    async function deleteChatState(namespace, options = {}) {
        try {
            const stateNamespace = String(namespace || '').trim();
            if (!stateNamespace) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    formatValidationArgsHint('namespace', 'must be a non-empty string'),
                );
            }
            const target = resolveChatStateTarget(options?.target || null);
            if (!target) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_TARGET,
                    formatValidationTargetHint('no active chat (chatId resolution failed)'),
                );
            }
            await invalidateChatStateRequestCache(target, [stateNamespace]);
            const response = await doFetch('/api/chats/state/delete', {
                method: 'POST',
                cache: 'no-cache',
                headers: host.getRequestHeaders(),
                body: JSON.stringify({ ...target, namespace: stateNamespace }),
            });
            if (response.ok) {
                await invalidateChatStateRequestCache(target, [stateNamespace]);
                return makeStateOk();
            }
            const bodyText = await response.text().catch(() => '');
            return makeStateError(
                STATE_ERROR_REASONS.HTTP_ERROR,
                formatHttpErrorHint(response.status, response.statusText, bodyText),
            );
        } catch (error) {
            console.warn('Chat state delete failed', error);
            return makeStateError(
                STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error),
            );
        }
    }

    async function getPresetStateBatch(namespaces, options = {}) {
        const cleaned = Array.from(new Set(
            (Array.isArray(namespaces) ? namespaces : [])
                .map(n => String(n || '').trim().toLowerCase())
                .filter(Boolean),
        ));
        if (cleaned.length === 0) {
            return { ok: true, results: new Map() };
        }
        const target = resolvePresetStateTarget(options?.target || null);
        if (!target) {
            return {
                ok: false,
                results: new Map(),
                reason: STATE_ERROR_REASONS.VALIDATION_TARGET,
                hint: formatValidationTargetHint('no active preset (apiId/name resolution failed)'),
            };
        }

        const fromCache = new Map();
        const need = [];
        for (const ns of cleaned) {
            const requestKey = getPresetStateRequestKey(target, ns);
            const cached = presetStateRequestCache.get(requestKey);
            if (cached !== undefined) {
                fromCache.set(ns, cached);
            } else {
                need.push(ns);
            }
        }
        if (need.length === 0) {
            return {
                ok: true,
                results: new Map(
                    cleaned.map(ns => [ns, { ok: true, state: fromCache.get(ns) ?? null }]),
                ),
            };
        }

        const generations = new Map(need.map((ns) => {
            const requestKey = getPresetStateRequestKey(target, ns);
            const generation = presetStateRequestGeneration.get(requestKey) || 0;
            presetStateRequestGeneration.set(requestKey, generation);
            return [requestKey, generation];
        }));

        let payloads;
        try {
            payloads = await mapWithConcurrency(
                need,
                BULK_RESOURCE_READ_CONCURRENCY,
                (namespace, _index, signal) => readState('/api/presets/state/get', {
                    apiId: target.apiId,
                    name: target.name,
                    namespace,
                }, { signal }),
                { abortOnError: true },
            );
        } catch (error) {
            if (error?.status) {
                return {
                    ok: false,
                    results: new Map(),
                    reason: STATE_ERROR_REASONS.HTTP_ERROR,
                    hint: formatHttpErrorHint(error.status, '', error.message),
                };
            }
            console.warn('Preset state batch read failed (transport)', error);
            return {
                ok: false,
                results: new Map(),
                reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
                hint: formatTransportErrorHint(error?.message || error),
            };
        }

        const results = new Map();
        for (const ns of cleaned) {
            if (fromCache.has(ns)) {
                results.set(ns, { ok: true, state: fromCache.get(ns) ?? null });
                continue;
            }
            const index = need.indexOf(ns);
            const payload = payloads[index];
            const raw = payload && typeof payload === 'object' ? payload.data ?? null : null;
            const requestKey = getPresetStateRequestKey(target, ns);
            if ((presetStateRequestGeneration.get(requestKey) || 0) === generations.get(requestKey)) {
                presetStateRequestCache.set(requestKey, raw);
            }
            results.set(ns, { ok: true, state: raw });
        }
        return { ok: true, results };
    }

    async function getPresetState(namespace, options = {}) {
        const stateNamespace = String(namespace || '').trim().toLowerCase();
        if (!stateNamespace) {
            return {
                ok: false,
                state: null,
                reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
                hint: formatValidationArgsHint('namespace', 'must be a non-empty string'),
            };
        }
        const results = await getPresetStateBatch([stateNamespace], options);
        if (!results.ok) {
            return { ok: false, state: null, reason: results.reason, hint: results.hint };
        }
        const entry = results.results.get(stateNamespace);
        // Per-namespace miss inside a successful batch is still ok:true with state:null.
        return entry ?? { ok: true, state: null };
    }

    async function patchPresetState(namespace, operations, options = {}) {
        try {
            const stateNamespace = String(namespace || '').trim();
            if (!stateNamespace) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    formatValidationArgsHint('namespace', 'must be a non-empty string'),
                );
            }
            if (!Array.isArray(operations)) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    formatValidationArgsHint('operations', 'must be an array'),
                );
            }
            if (operations.length === 0) {
                return makeStateOk();
            }
            const target = resolvePresetStateTarget(options?.target || null);
            if (!target) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_TARGET,
                    formatValidationTargetHint('no active preset (apiId/name resolution failed)'),
                );
            }
            await invalidatePresetStateRequestCache(target, [stateNamespace]);
            const sourceOperations = operations.filter(op => op && typeof op === 'object');
            const baseOperations = sourceOperations.filter(op => String(op.op || '').trim().toLowerCase() !== 'test');
            if (baseOperations.length === 0) {
                return makeStateOk();
            }

            const patchOnce = async (baseState) => {
                const guardedOperations = attachObjectPatchTests(baseState || {}, baseOperations);
                return doFetch('/api/presets/state/patch', {
                    method: 'POST',
                    cache: 'no-cache',
                    headers: host.getRequestHeaders(),
                    body: JSON.stringify({
                        apiId: target.apiId,
                        name: target.name,
                        namespace: stateNamespace,
                        operations: guardedOperations,
                    }),
                });
            };

            let current = await getPresetState(stateNamespace, { target });
            if (!current.ok) return makeStateError(current.reason, current.hint);
            let response = await patchOnce(current.state);
            let retries = 0;

            if (response.status === 409) {
                retries = 1;
                await invalidatePresetStateRequestCache(target, [stateNamespace]);
                current = await getPresetState(stateNamespace, { target });
                if (!current.ok) return makeStateError(current.reason, current.hint);
                response = await patchOnce(current.state);
            }

            if (response.ok) {
                await invalidatePresetStateRequestCache(target, [stateNamespace]);
                return makeStateOk();
            }

            if (response.status === 409) {
                return makeStateError(STATE_ERROR_REASONS.CONFLICT, formatConflictHint(retries));
            }
            const bodyText = await response.text().catch(() => '');
            return makeStateError(
                STATE_ERROR_REASONS.HTTP_ERROR,
                formatHttpErrorHint(response.status, response.statusText, bodyText),
            );
        } catch (error) {
            console.warn('Incremental preset state patch failed', error);
            return makeStateError(
                STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error),
            );
        }
    }

    async function updatePresetState(namespace, updater, options = {}) {
        try {
            const stateNamespace = String(namespace || '').trim();
            if (!stateNamespace) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    formatValidationArgsHint('namespace', 'must be a non-empty string'),
                );
            }
            if (typeof updater !== 'function') {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    formatValidationArgsHint('updater', `must be a function (got: ${typeof updater})`),
                );
            }

            const target = resolvePresetStateTarget(options?.target || null);
            if (!target) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_TARGET,
                    formatValidationTargetHint('no active preset (apiId/name resolution failed)'),
                );
            }
            const maxOperations = Number.isInteger(options?.maxOperations) && options.maxOperations > 0
                ? Number(options.maxOperations)
                : 2000;
            const maxRetries = Number.isInteger(options?.maxRetries) && options.maxRetries >= 0
                ? Number(options.maxRetries)
                : 1;

            let lastFailure = null;
            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                await invalidatePresetStateRequestCache(target, [stateNamespace]);
                const current = await getPresetState(stateNamespace, { target });
                if (!current.ok) return makeStateError(current.reason, current.hint);
                const currentState = normalizeJsonObject(current.state);
                let nextStateRaw;
                try {
                    nextStateRaw = await updater(cloneAsJsonWire(currentState), {
                        attempt,
                        target: cloneAsJsonWire(target),
                        namespace: stateNamespace,
                    });
                } catch (reducerError) {
                    return makeStateError(
                        STATE_ERROR_REASONS.VALIDATION_ARGS,
                        `reducer threw: ${String(reducerError?.message || reducerError)}`,
                    );
                }

                if (nextStateRaw === undefined || nextStateRaw === null) {
                    return makeStateOk({ state: currentState, updated: false });
                }

                const nextState = normalizeJsonObject(nextStateRaw);
                const operations = options?.asyncDiff === false
                    ? buildObjectPatchOperations(currentState, nextState, { maxOperations, alreadyNormalized: true })
                    : await buildObjectPatchOperationsAsync(currentState, nextState, { maxOperations, alreadyNormalized: true });
                if (operations.length === 0) {
                    return makeStateOk({ state: nextState, updated: false });
                }

                const patchResult = await patchPresetState(stateNamespace, operations, { target });
                if (patchResult.ok) {
                    return makeStateOk({ state: nextState, updated: true });
                }
                lastFailure = patchResult;
                // Only CONFLICT is retried — other failures short-circuit.
                if (patchResult.reason !== STATE_ERROR_REASONS.CONFLICT) {
                    return patchResult;
                }
            }
            return lastFailure ?? makeStateError(STATE_ERROR_REASONS.CONFLICT, formatConflictHint(maxRetries));
        } catch (error) {
            console.warn('Incremental preset state update failed', error);
            return makeStateError(
                STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error),
            );
        }
    }

    async function deletePresetState(namespace, options = {}) {
        try {
            const stateNamespace = String(namespace || '').trim();
            if (!stateNamespace) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    formatValidationArgsHint('namespace', 'must be a non-empty string'),
                );
            }
            const target = resolvePresetStateTarget(options?.target || null);
            if (!target) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_TARGET,
                    formatValidationTargetHint('no active preset (apiId/name resolution failed)'),
                );
            }
            await invalidatePresetStateRequestCache(target, [stateNamespace]);
            const response = await doFetch('/api/presets/state/delete', {
                method: 'POST',
                cache: 'no-cache',
                headers: host.getRequestHeaders(),
                body: JSON.stringify({
                    apiId: target.apiId,
                    name: target.name,
                    namespace: stateNamespace,
                }),
            });
            if (response.ok) {
                await invalidatePresetStateRequestCache(target, [stateNamespace]);
                return makeStateOk();
            }
            const bodyText = await response.text().catch(() => '');
            return makeStateError(
                STATE_ERROR_REASONS.HTTP_ERROR,
                formatHttpErrorHint(response.status, response.statusText, bodyText),
            );
        } catch (error) {
            console.warn('Preset state delete failed', error);
            return makeStateError(
                STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error),
            );
        }
    }

    async function deleteAllPresetState(target = null) {
        try {
            const resolvedTarget = resolvePresetStateTarget(target);
            if (!resolvedTarget) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_TARGET,
                    'No active preset to resolve apiId/name from — select a preset before calling deleteAllPresetState.',
                );
            }
            await invalidateAllPresetStateRequestCache(resolvedTarget);

            const response = await doFetch('/api/presets/state/delete-all', {
                method: 'POST',
                cache: 'no-cache',
                headers: host.getRequestHeaders(),
                body: JSON.stringify({
                    apiId: resolvedTarget.apiId,
                    name: resolvedTarget.name,
                }),
            });

            if (response.ok) {
                await invalidateAllPresetStateRequestCache(resolvedTarget);
                return makeStateOk();
            }
            const bodyText = await response.text().catch(() => '');
            return makeStateError(
                STATE_ERROR_REASONS.HTTP_ERROR,
                formatHttpErrorHint(response.status, response.statusText, bodyText),
            );
        } catch (error) {
            console.warn('Preset state delete-all failed', error);
            return makeStateError(
                STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error),
            );
        }
    }

    async function renamePresetStateTarget(sourceTarget = null, targetTarget = null) {
        try {
            const source = resolvePresetStateTarget(sourceTarget);
            const target = resolvePresetStateTarget(targetTarget);
            if (!source || !target || source.apiId !== target.apiId) {
                return false;
            }
            await invalidateAllPresetStateRequestCache(source);
            await invalidateAllPresetStateRequestCache(target);

            const response = await doFetch('/api/presets/state/rename', {
                method: 'POST',
                cache: 'no-cache',
                headers: host.getRequestHeaders(),
                body: JSON.stringify({
                    apiId: source.apiId,
                    oldName: source.name,
                    newName: target.name,
                }),
            });

            if (response.ok) {
                await invalidateAllPresetStateRequestCache(source);
                await invalidateAllPresetStateRequestCache(target);
            }

            return response.ok;
        } catch (error) {
            console.warn('Preset state rename failed', error);
            return false;
        }
    }

    /**
     * Surfaces a 409 chat-write conflict to the user and broadcasts a diagnostic event.
     * Called from resolveChatWriteConflictForTarget; never alters resolution semantics.
     */
    function notifyChatWriteConflict({ kind, errorType, target, retryCount, currentIntegrity, requestContext = null, divergence = null, divergenceDetails = null }) {
        const { t, toastr, eventSource, event_types } = host;
        const endpoint = requestContext?.endpoint ? String(requestContext.endpoint) : '';
        const opSummary = requestContext?.opSummary ? String(requestContext.opSummary) : '';
        const sentIntegrity = requestContext?.sentIntegrity ? String(requestContext.sentIntegrity) : '';

        // Snapshot conflict where post-fetch shows BE ≡ snapshot is the
        // abort→quick-regenerate race: FE sent `remove /N` for an AI stub BE
        // never received. Fallback full save still corrects things; suppressing
        // the toast keeps noise off the user but preserves console + event for
        // diagnostics. Integrity conflicts and real divergences still toast.
        const isBenignSnapshotRace = kind === 'snapshot' && divergence === null;

        if (!isBenignSnapshotRace) {
            try {
                const friendly = kind === 'integrity'
                    ? t`Chat sync: integrity drift detected, auto-recovering.`
                    : t`Chat sync: snapshot conflict detected, auto-recovering.`;
                const escape = (s) => String(s).replace(/[<>&"']/g, ch => ({
                    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', '\'': '&#39;',
                })[ch] || ch);
                const detailParts = [];
                if (endpoint) detailParts.push(escape(endpoint));
                if (opSummary) detailParts.push(escape(opSummary));
                if (errorType) detailParts.push(t`server: ${escape(errorType)}`);
                const detailLine = detailParts.length > 0
                    ? `<br/><small>${detailParts.join(' · ')}</small>`
                    : '';
                const divergenceLine = divergence
                    ? `<br/><small>${t`diverge: ${escape(divergence)}`}</small>`
                    : '';
                toastr.warning(`${friendly}${detailLine}${divergenceLine}`, t`Chat write conflict`, {
                    timeOut: 12000,
                    preventDuplicates: true,
                    escapeHtml: false,
                });
            } catch (error) {
                console.warn('[ChatWriteConflict] toast failed', error);
            }
        }

        try {
            // Console gets the rich payload: full client/server message objects at
            // each divergent index, plus a side reference to live chat at the same
            // index (so we can compare what compare() actually saw vs what's in
            // memory now). Toast keeps the short summary; this is the copy-paste
            // payload for issue triage.
            const liveChat = chat;
            const liveChatAtIndices = Array.isArray(divergenceDetails)
                ? divergenceDetails.map(d => ({ index: d.index, live: liveChat[d.index] }))
                : null;
            console.warn('[ChatWriteConflict]', {
                kind,
                errorType,
                endpoint,
                opSummary,
                target,
                retryCount,
                sentIntegrity,
                currentIntegrity,
                divergence,
                divergenceDetails,
                liveChatAtIndices,
            });
            eventSource.emit(event_types.CHAT_WRITE_CONFLICT, {
                kind,
                errorType,
                endpoint,
                opSummary,
                target,
                retryCount,
                sentIntegrity,
                currentIntegrity,
                divergence,
                divergenceDetails,
            });
        } catch (error) {
            console.warn('[ChatWriteConflict] event emit failed', error);
        }
    }

    async function resolveChatWriteConflictForTarget(response, target = null, metadata = null, retryCount = 0, requestContext = null) {
        if (!response || response.status !== 409 || retryCount > 0) {
            // Non-409 failure (5xx, network error surfaced as a non-ok response,
            // or a retry that exhausted): the optimistic snapshot committed by
            // append/patch/save BEFORE the fetch may now disagree with BE — we
            // never learned whether BE applied any of our changes. Drop the
            // snapshot so the next save's diff sees no `previousMessages` and
            // falls through to /api/chats/save, which re-seeds from BE truth.
            // Without this, the ghost state lurks until the next write trips a
            // 409 — exactly the conflict toast users keep reporting.
            if (response && target) {
                invalidateChatWriteSnapshot(target);
            }
            return 'none';
        }

        const payload = await readChatWriteConflictPayload(response);
        const errorType = String(payload?.error || '').trim().toLowerCase();
        const currentIntegrity = typeof payload?.current_integrity === 'string'
            ? payload.current_integrity.trim()
            : '';

        // Pull server's current state and diff against our snapshot for both kinds
        // of 409. Integrity drift on the surface often means content changed too —
        // skipping the diff in that branch loses real signal about which message
        // a concurrent writer touched.
        const clientSnapshot = target ? chatIntegrityStore.getRawMessageSnapshot(target) : null;
        let divergenceSummary = null;
        let divergenceDetails = null;
        const onServerSnapshot = typeof requestContext?.onServerSnapshot === 'function'
            ? requestContext.onServerSnapshot
            : null;
        let serverSnapshotCorrupted = false;
        if (Array.isArray(clientSnapshot)) {
            try {
                const serverSnapshot = await fetchCurrentServerChatSnapshot(target, { throwOnError: true });
                if (onServerSnapshot) {
                    onServerSnapshot({ snapshot: serverSnapshot, error: null, corrupted: false });
                }
                if (Array.isArray(serverSnapshot?.messages)) {
                    const result = summarizeChatStateDivergence(clientSnapshot, serverSnapshot.messages);
                    if (result) {
                        divergenceSummary = result.summary;
                        divergenceDetails = result.details;
                    }
                }
            } catch (error) {
                if (error?.corrupted) {
                    serverSnapshotCorrupted = true;
                }
                if (onServerSnapshot) {
                    onServerSnapshot({ snapshot: null, error, corrupted: Boolean(error?.corrupted) });
                }
                // Diagnostic refresh is best-effort; never fail conflict resolution because of it.
                console.warn('[ChatWriteConflict] server snapshot refresh failed', error);
            }
        }

        const decision = decideChatConflictRecovery({
            status: response.status,
            retryCount,
            errorType,
            currentIntegrity,
            serverSnapshotCorrupted,
        });
        if (decision.nextIntegrity) {
            if (metadata && typeof metadata === 'object') {
                metadata.integrity = decision.nextIntegrity;
            }
            if (isActiveChatStateTarget(target)) {
                syncCurrentChatIntegrityFromMetadata({ integrity: decision.nextIntegrity });
            }
        }
        invalidateChatWriteSnapshot(target);
        if (decision.shouldArmForceOverwrite && decision.forceReason) {
            markTargetForForceOverwriteOnNextSave(target, decision.forceReason);
        }
        notifyChatWriteConflict({
            kind: decision.resolution,
            errorType,
            target,
            retryCount,
            currentIntegrity,
            requestContext,
            divergence: divergenceSummary,
            divergenceDetails,
        });
        return decision.resolution;
    }

    return {
        resolveChatStateTarget,
        isActiveChatStateTarget,
        invalidateChatStateCache,
        resolvePresetStateTarget,
        getPresetStateTargetKey,
        invalidateAllPresetStateRequestCache,
        invalidatePresetStateCache,
        rememberChatMetadataSnapshot,
        seedChatMetadataSnapshot,
        getChatMetadataSnapshot,
        rememberChatMessageSnapshot,
        seedChatMessageSnapshot,
        getChatMessageSnapshot,
        markTargetForForceOverwriteOnNextSave,
        consumePendingForceOverwrite,
        hasPendingForceOverwrite,
        runSerializedChatWrite,
        syncCurrentChatIntegrityFromMetadata,
        applyIntegrityFromWritePayloadToTarget,
        refreshSnapshotIntegrityFromActiveLive,
        fetchCurrentServerChatSnapshot,
        applyServerChatSnapshot,
        applyOrRefreshConflictSnapshot,
        refreshChatWriteSnapshotsFromServer,
        invalidateChatWriteSnapshot,
        resolveChatWriteConflictForTarget,
        setVariable,
        getChatStateBatch,
        getChatState,
        patchChatState,
        updateChatState,
        deleteChatState,
        getPresetStateBatch,
        getPresetState,
        patchPresetState,
        updatePresetState,
        deletePresetState,
        deleteAllPresetState,
        renamePresetStateTarget,
    };
}
