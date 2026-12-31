// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// EmbeddingService — pure body-builder layer.
//
// These helpers translate Connection-Manager profiles into the request body
// fields the `/api/vector/*` backend understands. They are pulled out of
// `embedding-service.js` so they can be unit-tested without the DOM/jQuery/
// `script.js` import chain that the IO wrapper drags in.

/**
 * Translate an embed profile into the body fields understood by the vector
 * backend endpoints.
 * @param {object} profile
 * @returns {object} Partial request body
 */
export function buildRequestBodyFromEmbedProfile(profile) {
    if (!profile || typeof profile !== 'object') return {};

    const source = String(profile.source || '').trim();
    if (!source) return {};

    const body = { source };
    const model = String(profile.model || '').trim();
    if (model) body.model = model;

    const apiUrl = String(profile['api-url'] || '').trim();
    const proxyPassword = profile['proxy-password'] != null
        ? String(profile['proxy-password'])
        : '';
    const secretId = String(profile['secret-id'] || '').trim();

    // Cloud sources without a legacy proxy password emit `base_url` (even when
    // using the default active secret slot where `secretId` is empty) so the
    // backend resolves the saved credential instead of expecting proxy_password.
    const isLocalOrExtrasSource = source === 'ollama'
        || source === 'llamacpp'
        || source === 'vllm'
        || source === 'koboldcpp'
        || source === 'extras';
    const useBaseUrl = !proxyPassword && !isLocalOrExtrasSource;
    if (apiUrl) {
        if (useBaseUrl) {
            body.base_url = apiUrl;
        } else {
            body.reverse_proxy = apiUrl;
            if (proxyPassword) body.proxy_password = proxyPassword;
        }
    }
    if (secretId) {
        body.secret_id = secretId;
    } else if (useBaseUrl && apiUrl && (profile['strict-secret-id'] === true || profile['strict-secret-id'] === 'true')) {
        body.strict_secret_id = true;
    }

    // Local-backend fallback: the legacy `apiUrl` body field is still consulted by
    // the backend when `reverse_proxy` is absent, so propagate it explicitly to
    // keep a single source of truth.
    if (apiUrl && (source === 'ollama' || source === 'llamacpp' || source === 'vllm' || source === 'koboldcpp')) {
        body.apiUrl = apiUrl;
    }
    if (source === 'extras') {
        body.extrasUrl = apiUrl;
        body.extrasKey = proxyPassword;
    }

    // Per-provider knobs.
    if (source === 'jina') {
        if (profile['jina-late-chunking'] === 'true' || profile['jina-late-chunking'] === true) {
            body.jina_late_chunking = true;
        }
        const dims = Number(profile['jina-dimensions']);
        if (Number.isFinite(dims) && dims > 0) body.jina_dimensions = dims;
        const task = String(profile['jina-task'] || '').trim();
        if (task) body.jina_task = task;
    }
    if (source === 'ollama') {
        if (profile['ollama-keep'] === 'true' || profile['ollama-keep'] === true) {
            body.keep = true;
        }
    }
    if (source === 'siliconflow') {
        const ep = String(profile['siliconflow-endpoint'] || '').trim();
        if (ep) body.siliconflow_endpoint = ep;
    }
    if (source === 'workers_ai') {
        const accountId = String(profile['workers-ai-account-id'] || '').trim();
        if (accountId) body.workers_ai_account_id = accountId;
    }
    if (source === 'palm' || source === 'vertexai') {
        body.api = source === 'palm' ? 'makersuite' : 'vertexai';
        const region = String(profile['vertexai-region'] || '').trim();
        if (region) body.vertexai_region = region;
        const authMode = String(profile['vertexai-auth-mode'] || '').trim();
        if (authMode) body.vertexai_auth_mode = authMode === 'service-account' ? 'full' : authMode;
        const expressId = String(profile['vertexai-express-project-id'] || '').trim();
        if (expressId) body.vertexai_express_project_id = expressId;
    }

    return body;
}

/**
 * Translate a rerank profile into the body fields understood by the rerank
 * backend endpoint.
 * @param {object} profile
 * @returns {object} Partial request body
 */
export function buildRequestBodyFromRerankProfile(profile) {
    if (!profile || typeof profile !== 'object') return {};

    const source = String(profile.source || '').trim();
    if (!source) return {};

    const body = { source };
    const model = String(profile.model || '').trim();
    if (model) body.model = model;

    const apiUrl = String(profile['api-url'] || '').trim();
    const proxyPassword = profile['proxy-password'] != null
        ? String(profile['proxy-password'])
        : '';
    const secretId = String(profile['secret-id'] || '').trim();

    const useBaseUrl = !proxyPassword && source !== 'custom';
    if (apiUrl) {
        if (useBaseUrl) {
            body.base_url = apiUrl;
        } else {
            body.reverse_proxy = apiUrl;
            if (proxyPassword) body.proxy_password = proxyPassword;
        }
    }
    if (secretId) {
        body.secret_id = secretId;
    } else if (useBaseUrl && apiUrl && (profile['strict-secret-id'] === true || profile['strict-secret-id'] === 'true')) {
        body.strict_secret_id = true;
    }

    // Backward compat with the legacy custom-rerank body fields. The backend
    // prefers the triplet but accepts these as a fallback.
    if (source === 'custom') {
        if (apiUrl) body.apiUrl = apiUrl;
        if (proxyPassword) body.apiKey = proxyPassword;
    }

    return body;
}

/**
 * @typedef {object} VectorInsertItem
 * @property {number} hash
 * @property {string} text
 * @property {number} index
 * @property {object} [metadata]
 */

/**
 * @typedef {object} VectorQueryHit
 * @property {number} hash
 * @property {number} score
 * @property {string} [text]
 * @property {number} [index]
 * @property {number[]} [vector]
 */

/**
 * @typedef {object} VectorQueryResponse
 * @property {VectorQueryHit[]} metadata
 * @property {number[]} hashes
 * @property {number[]} [queryVector]
 */

/**
 * Pure factory for the high-level `/api/vector/*` client, parameterized by
 * browser request headers, settings flush, and Connection Manager profile list.
 *
 * @param {{
 *   getRequestHeaders?: () => Record<string, string>,
 *   flushPendingSettingsSave?: () => Promise<void> | void,
 *   getConnectionProfiles?: () => any[] | null | undefined,
 *   fetchImpl?: typeof fetch,
 * }} [deps]
 */
export function createEmbeddingService({
    getRequestHeaders = () => ({ 'Content-Type': 'application/json' }),
    flushPendingSettingsSave = undefined,
    getConnectionProfiles = () => [],
    fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
    function resolveProfile(profileOrId, mode) {
        if (!profileOrId) return null;
        if (typeof profileOrId === 'object') return profileOrId;
        if (typeof profileOrId !== 'string') return null;
        const list = getConnectionProfiles?.();
        if (!Array.isArray(list)) return null;
        return list.find(p => p && p.id === profileOrId && String(p.mode || '') === mode) || null;
    }

    async function vectorFetch(url, body, signal) {
        if (!body?.draft_probe && (body?.base_url || body?.apiUrl || body?.reverse_proxy)) {
            await flushPendingSettingsSave?.();
        }
        const response = await fetchImpl(url, {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify(body),
            signal,
        });
        if (response.status === 499) {
            throw new DOMException('Aborted from request inspector', 'AbortError');
        }
        if (!response.ok) {
            const text = await response.text().catch(() => response.statusText);
            let detail = text;
            let parsedError = null;
            try {
                const parsed = JSON.parse(text);
                if (parsed && typeof parsed === 'object') {
                    parsedError = parsed;
                    if (typeof parsed.error === 'string' && parsed.error) {
                        detail = parsed.error;
                    } else if (parsed.error === true && typeof parsed.message === 'string' && parsed.message) {
                        detail = parsed.message;
                    }
                }
            } catch {
                // Non-JSON error bodies are surfaced verbatim.
            }
            const err = new Error(`Vector API ${response.status}: ${detail}`);
            // @ts-ignore — annotate for callers that want to react to 4xx vs 5xx.
            err.status = response.status;
            if (parsedError && typeof parsedError.code === 'string' && parsedError.code) {
                // @ts-ignore — propagate structured backend probe error code.
                err.code = parsedError.code;
            }
            if (parsedError && typeof parsedError.status === 'number') {
                // @ts-ignore — propagate upstream HTTP status reported by backend probe errors.
                err.upstreamStatus = parsedError.status;
            }
            if (parsedError && typeof parsedError.message === 'string' && parsedError.message) {
                // @ts-ignore — expose clean backend message without status prefix.
                err.detail = parsedError.message;
            }
            throw err;
        }
        const contentType = response.headers.get('content-type') || '';
        if (response.status === 204) {
            return null;
        }
        if (contentType.includes('json')) {
            return await response.json();
        }
        return null;
    }

    return {
        resolveEmbeddingProfile(profileOrId) {
            return resolveProfile(profileOrId, 'embed');
        },

        resolveRerankProfile(profileOrId) {
            return resolveProfile(profileOrId, 'rerank');
        },

        async insert({ profile, collectionId, items, signal, extraBody }) {
            if (!Array.isArray(items) || items.length === 0) return;
            const resolved = resolveProfile(profile, 'embed');
            if (!resolved) {
                throw new Error('Embedding profile not found');
            }
            await vectorFetch('/api/vector/insert', {
                ...buildRequestBodyFromEmbedProfile(resolved),
                ...(extraBody || {}),
                collectionId: String(collectionId),
                items: items.map(item => ({
                    hash: item.hash,
                    text: item.text,
                    index: item.index,
                    ...(item.metadata && typeof item.metadata === 'object'
                        ? { metadata: item.metadata }
                        : {}),
                })),
            }, signal);
        },

        async query({ profile, collectionId, searchText, topK = 10, threshold = 0, includeVectors = false, signal, extraBody }) {
            const resolved = resolveProfile(profile, 'embed');
            if (!resolved) {
                throw new Error('Embedding profile not found');
            }
            const response = await vectorFetch('/api/vector/query', {
                ...buildRequestBodyFromEmbedProfile(resolved),
                ...(extraBody || {}),
                collectionId: String(collectionId),
                searchText: String(searchText || ''),
                topK,
                threshold,
                includeVectors,
            }, signal);
            return response || { metadata: [], hashes: [] };
        },

        async queryMulti({ profile, collectionIds, searchText, topK = 10, threshold = 0, signal, extraBody }) {
            const resolved = resolveProfile(profile, 'embed');
            if (!resolved) {
                throw new Error('Embedding profile not found');
            }
            const response = await vectorFetch('/api/vector/query-multi', {
                ...buildRequestBodyFromEmbedProfile(resolved),
                ...(extraBody || {}),
                collectionIds: collectionIds.map(String),
                searchText: String(searchText || ''),
                topK,
                threshold,
            }, signal);
            return response || {};
        },

        async queryByVector({ profile, collectionId, vector, topK = 10, threshold = 0, includeVectors = false, signal }) {
            const resolved = resolveProfile(profile, 'embed');
            if (!resolved) {
                throw new Error('Embedding profile not found');
            }
            const response = await vectorFetch('/api/vector/query-by-vector', {
                ...buildRequestBodyFromEmbedProfile(resolved),
                collectionId: String(collectionId),
                vector,
                topK,
                threshold,
                includeVectors,
            }, signal);
            return response || { metadata: [], hashes: [] };
        },

        async listHashes({ profile, collectionId, signal }) {
            const resolved = resolveProfile(profile, 'embed');
            if (!resolved) {
                throw new Error('Embedding profile not found');
            }
            const response = await vectorFetch('/api/vector/list', {
                ...buildRequestBodyFromEmbedProfile(resolved),
                collectionId: String(collectionId),
            }, signal);
            return Array.isArray(response) ? response.map(Number) : [];
        },

        async deleteByHashes({ profile, collectionId, hashes, signal }) {
            if (!Array.isArray(hashes) || hashes.length === 0) return;
            const resolved = resolveProfile(profile, 'embed');
            if (!resolved) {
                throw new Error('Embedding profile not found');
            }
            await vectorFetch('/api/vector/delete', {
                ...buildRequestBodyFromEmbedProfile(resolved),
                collectionId: String(collectionId),
                hashes: hashes.map(Number),
            }, signal);
        },

        async purgeCollection({ collectionId, signal }) {
            await vectorFetch('/api/vector/purge', {
                collectionId: String(collectionId),
            }, signal);
        },

        async listModels({ profile, mode = 'embed', signal }) {
            const resolved = resolveProfile(profile, mode === 'rerank' ? 'rerank' : 'embed');
            if (!resolved) {
                throw new Error('Profile not found');
            }
            const body = mode === 'rerank'
                ? buildRequestBodyFromRerankProfile(resolved)
                : buildRequestBodyFromEmbedProfile(resolved);
            const draftApiKey = typeof resolved.draft_api_key === 'string' ? resolved.draft_api_key.trim() : '';
            const draftNoAuth = resolved.draft_no_auth === true;
            const isDraftProbe = resolved.draft_probe === true || Boolean(draftApiKey);
            if (isDraftProbe) {
                body.draft_probe = true;
                if (draftApiKey) {
                    body.draft_api_key = draftApiKey;
                }
            }
            if (draftNoAuth) {
                body.draft_no_auth = true;
            }
            const response = await vectorFetch('/api/vector/models', {
                ...body,
                mode: mode === 'rerank' ? 'rerank' : 'embed',
            }, signal);
            return Array.isArray(response) ? response : [];
        },

        async testEmbedding({ profile, signal }) {
            const resolved = resolveProfile(profile, 'embed');
            if (!resolved) {
                throw new Error('Embedding profile not found');
            }
            const response = await vectorFetch('/api/vector/test', buildRequestBodyFromEmbedProfile(resolved), signal);
            return {
                dimensions: Number(response?.dimensions) || 0,
                model: String(response?.model || ''),
            };
        },

        async rerank({ profile, query, documents, topK = 10, signal }) {
            const resolved = resolveProfile(profile, 'rerank');
            if (!resolved) {
                throw new Error('Rerank profile not found');
            }
            const response = await vectorFetch('/api/vector/rerank', {
                ...buildRequestBodyFromRerankProfile(resolved),
                query: String(query || ''),
                documents,
                topK,
            }, signal);
            return Array.isArray(response) ? response : [];
        },
    };
}
