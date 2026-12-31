// SPDX-License-Identifier: AGPL-3.0-or-later

import { STATE_ERROR_REASONS, makeStateError, makeStateOk } from './state-errors.js';
import {
    formatConflictHint,
    formatHttpErrorHint,
    formatTransportErrorHint,
    formatValidationArgsHint,
} from './state-errors-format.js';
import {
    buildObjectPatchOperations as defaultBuildObjectPatchOperations,
    buildObjectPatchOperationsAsync as defaultBuildObjectPatchOperationsAsync,
} from './object-patch-worker.js';
import { transientSessionHeaders } from './transient-session.js';
import { invalidateStateResources, readStateEnvelope } from '../state-resource.js';
import { BULK_RESOURCE_READ_CONCURRENCY, mapWithConcurrency } from '../util/concurrent-map.js';
import { cloneAsJsonWire } from '../util/json-clone.js';

/**
 * Validate and normalize a global state namespace on the client.
 * Mirrors server-side `normalizeGlobalStateNamespace` rules for unsafe paths
 * and control characters so invalid callers fail fast with VALIDATION_ARGS.
 * @param {*} namespace
 * @returns {string} Trimmed namespace, or empty string if invalid.
 */
export function normalizeGlobalStateNamespaceClient(namespace) {
    if (typeof namespace !== 'string') {
        return '';
    }
    const trimmed = namespace.trim();
    if (!trimmed) {
        return '';
    }
    if (
        trimmed.includes('/')
        || trimmed.includes('\\')
        || trimmed.includes('..')
        || trimmed.includes('\0')
        || trimmed.startsWith('.')
        || /[\x00-\x1f\x7f]/.test(trimmed)
    ) {
        return '';
    }
    return trimmed;
}

/**
 * Creates a DOM-free client for character state and per-user global state
 * endpoints (`/api/characters/state/*` and `/api/state/*`).
 *
 * @param {object} [deps]
 * @param {() => Record<string, string>} [deps.getRequestHeaders]
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {typeof defaultBuildObjectPatchOperations} [deps.buildObjectPatchOperations]
 * @param {typeof defaultBuildObjectPatchOperationsAsync} [deps.buildObjectPatchOperationsAsync]
 */
export function createStateClient({
    getRequestHeaders = () => ({ 'Content-Type': 'application/json' }),
    fetchImpl = undefined,
    buildObjectPatchOperations = defaultBuildObjectPatchOperations,
    buildObjectPatchOperationsAsync = defaultBuildObjectPatchOperationsAsync,
} = {}) {
    const callFetch = (...args) => {
        const fn = fetchImpl ?? globalThis.fetch;
        return fn(...args);
    };

    async function getCharacterState(avatar, namespace) {
        const safeAvatar = String(avatar || '').trim();
        const safeNamespace = String(namespace || '').trim();
        if (!safeAvatar) {
            return {
                ok: false,
                state: null,
                reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
                hint: formatValidationArgsHint('avatar', 'is required'),
            };
        }
        if (!safeNamespace) {
            return {
                ok: false,
                state: null,
                reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
                hint: formatValidationArgsHint('namespace', 'is required'),
            };
        }
        try {
            const payload = await readStateEnvelope('/api/characters/state/get', {
                avatar: safeAvatar,
                namespace: safeNamespace,
            });
            const state = payload && typeof payload === 'object' ? payload.data : null;
            return { ok: true, state };
        } catch (error) {
            if (error?.status) {
                return {
                    ok: false,
                    state: null,
                    reason: STATE_ERROR_REASONS.HTTP_ERROR,
                    hint: formatHttpErrorHint(error.status, '', error.message),
                };
            }
            return {
                ok: false,
                state: null,
                reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
                hint: formatTransportErrorHint(error?.message || error),
            };
        }
    }

    async function setCharacterState(avatar, namespace, data) {
        const safeAvatar = String(avatar || '').trim();
        const safeNamespace = String(namespace || '').trim();
        if (!safeAvatar) {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_ARGS,
                formatValidationArgsHint('avatar', 'is required'),
            );
        }
        if (!safeNamespace) {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_ARGS,
                formatValidationArgsHint('namespace', 'is required'),
            );
        }
        let response;
        try {
            response = await callFetch('/api/characters/state/set', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ avatar_url: safeAvatar, namespace: safeNamespace, data }),
                cache: 'no-cache',
            });
            if (response.ok) {
                await invalidateStateResources('/api/characters/state/get', { avatar: safeAvatar }, [safeNamespace]);
            }
        } catch (error) {
            return makeStateError(
                STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error),
            );
        }
        if (response.ok) return makeStateOk({ state: data });
        const bodyText = await response.text().catch(() => '');
        return makeStateError(
            STATE_ERROR_REASONS.HTTP_ERROR,
            formatHttpErrorHint(response.status, response.statusText, bodyText),
        );
    }

    async function patchCharacterState(avatar, namespace, operations) {
        const safeAvatar = String(avatar || '').trim();
        const safeNamespace = String(namespace || '').trim();
        if (!safeAvatar) {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_ARGS,
                formatValidationArgsHint('avatar', 'is required'),
            );
        }
        if (!safeNamespace) {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_ARGS,
                formatValidationArgsHint('namespace', 'is required'),
            );
        }
        if (!Array.isArray(operations) || operations.length === 0) {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_ARGS,
                formatValidationArgsHint('operations', 'must be a non-empty array'),
            );
        }
        let response;
        try {
            response = await callFetch('/api/characters/state/patch', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ avatar_url: safeAvatar, namespace: safeNamespace, operations }),
                cache: 'no-cache',
            });
            if (response.ok) {
                await invalidateStateResources('/api/characters/state/get', { avatar: safeAvatar }, [safeNamespace]);
            }
        } catch (error) {
            return makeStateError(
                STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error),
            );
        }
        if (response.ok) {
            const result = await response.json().catch(() => null);
            return makeStateOk({
                applied: Number(result?.applied) || 0,
                created: Boolean(result?.created),
            });
        }
        if (response.status === 409) {
            return makeStateError(STATE_ERROR_REASONS.CONFLICT, formatConflictHint(0));
        }
        const bodyText = await response.text().catch(() => '');
        return makeStateError(
            STATE_ERROR_REASONS.HTTP_ERROR,
            formatHttpErrorHint(response.status, response.statusText, bodyText),
        );
    }

    async function getCharacterStateBatch(avatar, namespaces) {
        const safeAvatar = String(avatar || '').trim();
        if (!safeAvatar) {
            return {
                ok: false,
                results: new Map(),
                reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
                hint: formatValidationArgsHint('avatar', 'is required'),
            };
        }
        const cleaned = Array.from(new Set(
            (Array.isArray(namespaces) ? namespaces : [])
                .map(n => String(n || '').trim())
                .filter(Boolean),
        ));
        if (cleaned.length === 0) {
            return { ok: true, results: new Map() };
        }

        try {
            const payloads = await mapWithConcurrency(
                cleaned,
                BULK_RESOURCE_READ_CONCURRENCY,
                (namespace, _index, signal) => readStateEnvelope('/api/characters/state/get', {
                    avatar: safeAvatar,
                    namespace,
                }, { signal }),
                { abortOnError: true },
            );
            const results = new Map();
            for (let index = 0; index < cleaned.length; index += 1) {
                const payload = payloads[index];
                const state = payload && typeof payload === 'object' ? payload.data : null;
                results.set(cleaned[index], { ok: true, state });
            }
            return { ok: true, results };
        } catch (error) {
            if (error?.status) {
                return {
                    ok: false,
                    results: new Map(),
                    reason: STATE_ERROR_REASONS.HTTP_ERROR,
                    hint: formatHttpErrorHint(error.status, '', error.message),
                };
            }
            return {
                ok: false,
                results: new Map(),
                reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
                hint: formatTransportErrorHint(error?.message || error),
            };
        }
    }

    async function updateCharacterState(avatar, namespace, updater, options = {}) {
        const safeAvatar = String(avatar || '').trim();
        const safeNamespace = String(namespace || '').trim();
        if (!safeAvatar || !safeNamespace || typeof updater !== 'function') {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_ARGS,
                formatValidationArgsHint(
                    !safeAvatar ? 'avatar' : !safeNamespace ? 'namespace' : 'updater',
                    'is required / must be a function',
                ),
            );
        }

        const maxOperations = Number.isInteger(options?.maxOperations) && options.maxOperations > 0
            ? Number(options.maxOperations) : 2000;
        const maxRetries = Number.isInteger(options?.maxRetries) && options.maxRetries >= 0
            ? Number(options.maxRetries) : 1;

        let lastFailure = null;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                await invalidateStateResources('/api/characters/state/get', { avatar: safeAvatar }, [safeNamespace]);
            } catch (error) {
                return makeStateError(
                    STATE_ERROR_REASONS.TRANSPORT_ERROR,
                    formatTransportErrorHint(error?.message || error),
                );
            }
            const readResult = await getCharacterState(safeAvatar, safeNamespace);
            if (!readResult.ok) {
                return { ok: false, reason: readResult.reason, hint: readResult.hint };
            }
            const currentRaw = readResult.state;
            const currentState = (currentRaw != null && typeof currentRaw === 'object' && !Array.isArray(currentRaw))
                ? cloneAsJsonWire(currentRaw) : {};
            let nextRaw;
            try {
                nextRaw = await updater(cloneAsJsonWire(currentState), {
                    attempt,
                    avatar: safeAvatar,
                    namespace: safeNamespace,
                });
            } catch (reducerError) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    `reducer threw: ${String(reducerError?.message || reducerError)}`,
                );
            }
            if (nextRaw === undefined || nextRaw === null) {
                return makeStateOk({ state: currentState, updated: false });
            }
            if (!(nextRaw && typeof nextRaw === 'object' && !Array.isArray(nextRaw))) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    'updater must return a plain object (or null/undefined to skip)',
                );
            }
            const nextState = cloneAsJsonWire(nextRaw);
            const operations = options?.asyncDiff === false
                ? buildObjectPatchOperations(currentState, nextState, { maxOperations, alreadyNormalized: true })
                : await buildObjectPatchOperationsAsync(currentState, nextState, { maxOperations, alreadyNormalized: true });
            if (operations.length === 0) {
                return makeStateOk({ state: nextState, updated: false });
            }

            const patchResult = await patchCharacterState(safeAvatar, safeNamespace, operations);
            if (patchResult.ok) {
                return makeStateOk({
                    state: nextState,
                    updated: true,
                    created: Boolean(patchResult.created),
                });
            }
            lastFailure = patchResult;
            if (patchResult.reason !== STATE_ERROR_REASONS.CONFLICT) return patchResult;
        }
        return lastFailure ?? makeStateError(STATE_ERROR_REASONS.CONFLICT, formatConflictHint(maxRetries));
    }

    async function deleteCharacterState(avatar, namespace) {
        const safeAvatar = String(avatar || '').trim();
        const safeNamespace = String(namespace || '').trim();
        if (!safeAvatar || !safeNamespace) {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_ARGS,
                formatValidationArgsHint(!safeAvatar ? 'avatar' : 'namespace', 'is required'),
            );
        }
        let response;
        try {
            response = await callFetch('/api/characters/state/delete', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ avatar_url: safeAvatar, namespace: safeNamespace }),
                cache: 'no-cache',
            });
            if (response.ok) {
                await invalidateStateResources('/api/characters/state/get', { avatar: safeAvatar }, [safeNamespace]);
            }
        } catch (error) {
            return makeStateError(
                STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error),
            );
        }
        if (response.ok) return makeStateOk();
        const bodyText = await response.text().catch(() => '');
        return makeStateError(
            STATE_ERROR_REASONS.HTTP_ERROR,
            formatHttpErrorHint(response.status, response.statusText, bodyText),
        );
    }

    async function getGlobalState(namespace) {
        const safeNamespace = normalizeGlobalStateNamespaceClient(namespace);
        if (!safeNamespace) {
            return {
                ok: false,
                state: null,
                reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
                hint: formatValidationArgsHint('namespace', 'is required and must be a valid identifier'),
            };
        }
        try {
            const payload = await readStateEnvelope('/api/state/get', {
                namespace: safeNamespace,
            });
            const state = payload && typeof payload === 'object' ? (payload.data ?? null) : null;
            return { ok: true, state };
        } catch (error) {
            if (error?.status) {
                return {
                    ok: false,
                    state: null,
                    reason: STATE_ERROR_REASONS.HTTP_ERROR,
                    hint: formatHttpErrorHint(error.status, '', error.message),
                };
            }
            return {
                ok: false,
                state: null,
                reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
                hint: formatTransportErrorHint(error?.message || error),
            };
        }
    }

    async function setGlobalState(namespace, data, options = {}) {
        const safeNamespace = normalizeGlobalStateNamespaceClient(namespace);
        if (!safeNamespace) {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_ARGS,
                formatValidationArgsHint('namespace', 'is required and must be a valid identifier'),
            );
        }
        let response;
        try {
            response = await callFetch('/api/state/set', {
                method: 'POST',
                headers: { ...getRequestHeaders(), ...transientSessionHeaders(options.transientSessionId) },
                body: JSON.stringify({ namespace: safeNamespace, data }),
                cache: 'no-cache',
            });
            if (response.ok) {
                await invalidateStateResources('/api/state/get', {}, [safeNamespace]);
            }
        } catch (error) {
            return makeStateError(
                STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error),
            );
        }
        if (response.ok) return makeStateOk({ state: data });
        const bodyText = await response.text().catch(() => '');
        return makeStateError(
            STATE_ERROR_REASONS.HTTP_ERROR,
            formatHttpErrorHint(response.status, response.statusText, bodyText),
        );
    }

    async function patchGlobalState(namespace, operations, options = {}) {
        const safeNamespace = normalizeGlobalStateNamespaceClient(namespace);
        if (!safeNamespace) {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_ARGS,
                formatValidationArgsHint('namespace', 'is required and must be a valid identifier'),
            );
        }
        if (!Array.isArray(operations) || operations.length === 0) {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_ARGS,
                formatValidationArgsHint('operations', 'must be a non-empty array'),
            );
        }
        let response;
        try {
            response = await callFetch('/api/state/patch', {
                method: 'POST',
                headers: { ...getRequestHeaders(), ...transientSessionHeaders(options.transientSessionId) },
                body: JSON.stringify({ namespace: safeNamespace, operations }),
                cache: 'no-cache',
            });
            if (response.ok) {
                await invalidateStateResources('/api/state/get', {}, [safeNamespace]);
            }
        } catch (error) {
            return makeStateError(
                STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error),
            );
        }
        if (response.ok) {
            const result = await response.json().catch(() => null);
            return makeStateOk({
                applied: Number(result?.applied) || 0,
                created: Boolean(result?.created),
            });
        }
        if (response.status === 409) {
            return makeStateError(STATE_ERROR_REASONS.CONFLICT, formatConflictHint(0));
        }
        const bodyText = await response.text().catch(() => '');
        return makeStateError(
            STATE_ERROR_REASONS.HTTP_ERROR,
            formatHttpErrorHint(response.status, response.statusText, bodyText),
        );
    }

    async function getGlobalStateBatch(namespaces) {
        const rawList = Array.isArray(namespaces) ? namespaces : [];
        if (rawList.length === 0) {
            return { ok: true, results: new Map() };
        }
        const seen = new Set();
        const cleaned = [];
        for (const entry of rawList) {
            const safeNamespace = normalizeGlobalStateNamespaceClient(entry);
            if (!safeNamespace) {
                return {
                    ok: false,
                    results: new Map(),
                    reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
                    hint: formatValidationArgsHint('namespaces', 'contains an invalid namespace'),
                };
            }
            if (!seen.has(safeNamespace)) {
                seen.add(safeNamespace);
                cleaned.push(safeNamespace);
            }
        }

        try {
            const payloads = await mapWithConcurrency(
                cleaned,
                BULK_RESOURCE_READ_CONCURRENCY,
                (namespace, _index, signal) => readStateEnvelope('/api/state/get', {
                    namespace,
                }, { signal }),
                { abortOnError: true },
            );
            const results = new Map();
            for (let index = 0; index < cleaned.length; index += 1) {
                const payload = payloads[index];
                const state = payload && typeof payload === 'object' ? (payload.data ?? null) : null;
                results.set(cleaned[index], { ok: true, state });
            }
            return { ok: true, results };
        } catch (error) {
            if (error?.status) {
                return {
                    ok: false,
                    results: new Map(),
                    reason: STATE_ERROR_REASONS.HTTP_ERROR,
                    hint: formatHttpErrorHint(error.status, '', error.message),
                };
            }
            return {
                ok: false,
                results: new Map(),
                reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
                hint: formatTransportErrorHint(error?.message || error),
            };
        }
    }

    async function updateGlobalState(namespace, updater, options = {}) {
        const safeNamespace = normalizeGlobalStateNamespaceClient(namespace);
        if (!safeNamespace || typeof updater !== 'function') {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_ARGS,
                formatValidationArgsHint(
                    !safeNamespace ? 'namespace' : 'updater',
                    'is required / must be a function',
                ),
            );
        }

        const maxOperations = Number.isInteger(options?.maxOperations) && options.maxOperations > 0
            ? Number(options.maxOperations) : 2000;
        const maxRetries = Number.isInteger(options?.maxRetries) && options.maxRetries >= 0
            ? Number(options.maxRetries) : 1;

        let lastFailure = null;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                await invalidateStateResources('/api/state/get', {}, [safeNamespace]);
            } catch (error) {
                return makeStateError(
                    STATE_ERROR_REASONS.TRANSPORT_ERROR,
                    formatTransportErrorHint(error?.message || error),
                );
            }
            const readResult = await getGlobalState(safeNamespace);
            if (!readResult.ok) {
                return { ok: false, reason: readResult.reason, hint: readResult.hint };
            }
            const currentRaw = readResult.state;
            const currentState = (currentRaw != null && typeof currentRaw === 'object' && !Array.isArray(currentRaw))
                ? cloneAsJsonWire(currentRaw) : {};
            let nextRaw;
            try {
                nextRaw = await updater(cloneAsJsonWire(currentState), {
                    attempt,
                    namespace: safeNamespace,
                });
            } catch (reducerError) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    `reducer threw: ${String(reducerError?.message || reducerError)}`,
                );
            }
            if (nextRaw === undefined || nextRaw === null) {
                return makeStateOk({ state: currentState, updated: false });
            }
            if (!(nextRaw && typeof nextRaw === 'object' && !Array.isArray(nextRaw))) {
                return makeStateError(
                    STATE_ERROR_REASONS.VALIDATION_ARGS,
                    'updater must return a plain object (or null/undefined to skip)',
                );
            }
            const nextState = cloneAsJsonWire(nextRaw);
            const operations = options?.asyncDiff === false
                ? buildObjectPatchOperations(currentState, nextState, { maxOperations, alreadyNormalized: true })
                : await buildObjectPatchOperationsAsync(currentState, nextState, { maxOperations, alreadyNormalized: true });
            if (operations.length === 0) {
                return makeStateOk({ state: nextState, updated: false });
            }

            const patchResult = await patchGlobalState(safeNamespace, operations, options);
            if (patchResult.ok) {
                return makeStateOk({
                    state: nextState,
                    updated: true,
                    created: Boolean(patchResult.created),
                });
            }
            lastFailure = patchResult;
            if (patchResult.reason !== STATE_ERROR_REASONS.CONFLICT) return patchResult;
        }
        return lastFailure ?? makeStateError(STATE_ERROR_REASONS.CONFLICT, formatConflictHint(maxRetries));
    }

    async function deleteGlobalState(namespace) {
        const safeNamespace = normalizeGlobalStateNamespaceClient(namespace);
        if (!safeNamespace) {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_ARGS,
                formatValidationArgsHint('namespace', 'is required and must be a valid identifier'),
            );
        }
        let response;
        try {
            response = await callFetch('/api/state/delete', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ namespace: safeNamespace }),
                cache: 'no-cache',
            });
            if (response.ok) {
                await invalidateStateResources('/api/state/get', {}, [safeNamespace]);
            }
        } catch (error) {
            return makeStateError(
                STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error),
            );
        }
        if (response.ok) return makeStateOk();
        const bodyText = await response.text().catch(() => '');
        return makeStateError(
            STATE_ERROR_REASONS.HTTP_ERROR,
            formatHttpErrorHint(response.status, response.statusText, bodyText),
        );
    }

    return Object.freeze({
        getCharacterState,
        setCharacterState,
        patchCharacterState,
        getCharacterStateBatch,
        updateCharacterState,
        deleteCharacterState,
        getGlobalState,
        setGlobalState,
        patchGlobalState,
        getGlobalStateBatch,
        updateGlobalState,
        deleteGlobalState,
    });
}
