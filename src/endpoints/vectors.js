import path from 'node:path';
import fs from 'node:fs';

import express from 'express';
import rawFetch from '../net/fetch.js';
import { guardAbortedFetch } from '../net/abort.js';

const fetch = guardAbortedFetch(rawFetch);
import sanitize from 'sanitize-filename';
import { sanitizeFileName } from '../util.js';

import {
    LocalVectorIndex,
    VectorIndexCorruptError,
    queryMultiLocalIndexes,
    withDirectoryTreeLock,
} from '../vectors/local-index.js';

import { getNomicAIBatchVector, getNomicAIVector } from '../vectors/nomicai-vectors.js';
import { getOpenAIVector, getOpenAIBatchVector } from '../vectors/openai-vectors.js';
import { getTransformersVector, getTransformersBatchVector } from '../vectors/embedding.js';
import { isLocalInferenceUnavailable, sendLocalInferenceUnavailable } from '../transformers.js';
import { getExtrasVector, getExtrasBatchVector } from '../vectors/extras-vectors.js';
import { getMakerSuiteVector, getMakerSuiteBatchVector } from '../vectors/google-vectors.js';
import { getVertexVector, getVertexBatchVector } from '../vectors/google-vectors.js';
import { getCohereVector, getCohereBatchVector } from '../vectors/cohere-vectors.js';
import { getJinaVector, getJinaBatchVector } from '../vectors/jina-vectors.js';
import { getLlamaCppVector, getLlamaCppBatchVector } from '../vectors/llamacpp-vectors.js';
import { getVllmVector, getVllmBatchVector } from '../vectors/vllm-vectors.js';
import { getOllamaVector, getOllamaBatchVector } from '../vectors/ollama-vectors.js';
import { rerank } from '../vectors/rerank.js';
import { listModels } from '../vectors/model-list.js';
import { getCommonCredentials, getSourceSettings } from '../vectors/source-settings.js';
import { UpstreamVectorError, resolveVectorFetch } from '../vectors/errors.js';
import {
    startEmbeddingInspection,
    completeEmbeddingInspection,
    failEmbeddingInspection,
    extractEmbeddingMeta,
    getInspectionAbortSignal,
} from '../request-inspector.js';
import { runGatedWrite } from '../sync/in-progress-gate.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';
import { redactError } from '../util/redact.js';
import { parseRequestedSecretId, SecretResolutionError } from './secrets.js';
import {
    ProbeError,
    createTransientProbeProxyFetch,
    isAbortError,
} from './backends/model-list-probe-utils.js';

// Vector sources that never hit an upstream HTTP endpoint from the server:
//   - transformers  → local xenova/transformers pipeline (in-process inference)
//   - webllm        → client-side pre-computed vectors, server just receives
//                     the dict via `sourceSettings.embeddings` and looks up
//   - koboldcpp     → same pattern; client hits /api/backends/kobold/embed
//                     separately (that endpoint IS inspected on its own)
// For these sources the /api/vector/{insert,query,query-multi} handlers do
// nothing over the wire — inspecting them would fill the ring buffer with
// entries whose `endpoint` and `wireRequest` are permanently null and give
// the user no debugging leverage. The three routes that DO hit upstream
// (all other sources) get the full lifecycle wrap.
const LOCAL_ONLY_SOURCES = new Set(['transformers', 'webllm', 'koboldcpp']);

// Don't forget to add new sources to the SOURCES array
const SOURCES = [
    'transformers',
    'mistral',
    'openai',
    'extras',
    'palm',
    'togetherai',
    'nomicai',
    'cohere',
    'jina',
    'ollama',
    'llamacpp',
    'vllm',
    'webllm',
    'koboldcpp',
    'vertexai',
    'electronhub',
    'openrouter',
    'chutes',
    'nanogpt',
    'siliconflow',
    'workers_ai',
];

/** @type {Map<string, number>} */
const userPurgeAllEpochs = new Map();
/** @type {Map<string, number>} */
const collectionPurgeEpochs = new Map();

function readPurgeStamp(userRoot, collectionFolder) {
    const rootKey = path.resolve(userRoot);
    const colKey = `${rootKey}\0${collectionFolder}`;
    return {
        allEpoch: userPurgeAllEpochs.get(rootKey) ?? 0,
        colEpoch: collectionPurgeEpochs.get(colKey) ?? 0,
    };
}

function bumpPurgeAllEpoch(userRoot) {
    const rootKey = path.resolve(userRoot);
    userPurgeAllEpochs.set(rootKey, (userPurgeAllEpochs.get(rootKey) ?? 0) + 1);
}

function bumpCollectionPurgeEpoch(userRoot, collectionFolder) {
    const rootKey = path.resolve(userRoot);
    const colKey = `${rootKey}\0${collectionFolder}`;
    collectionPurgeEpochs.set(colKey, (collectionPurgeEpochs.get(colKey) ?? 0) + 1);
}

function makeInvalidVectorRequestError(message) {
    return Object.assign(new Error(message), { code: 'LVEC_INVALID_ARG', status: 400 });
}

function parseSource(raw, fallback = 'transformers') {
    if (raw === undefined || raw === null) {
        return fallback;
    }
    const trimmed = String(raw).trim();
    return trimmed || fallback;
}

function parseTopK(raw, defaultValue = 10) {
    if (raw === undefined || raw === null || raw === '') {
        return defaultValue;
    }
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (typeof raw === 'boolean' || !Number.isFinite(num) || num < 0) {
        throw makeInvalidVectorRequestError('topK must be a non-negative finite number');
    }
    return Math.floor(num);
}

function parseThreshold(raw, defaultValue = 0.0) {
    if (raw === undefined || raw === null || raw === '') {
        return defaultValue;
    }
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (typeof raw === 'boolean' || Number.isNaN(num)) {
        throw makeInvalidVectorRequestError('threshold must be a number');
    }
    return num;
}

/**
 * Gets the vector for the given text from the given source.
 * @param {string} source - The source of the vector
 * @param {Object} sourceSettings - Settings for the source, if it needs any
 * @param {string} text - The text to get the vector for
 * @param {boolean} isQuery - If the text is a query for embedding search
 * @param {import('../users.js').UserDirectoryList} directories - The directories object for the user
 * @param {import('express').Request} [request] - Inspector-carrying request (null skips inspection attach)
 * @returns {Promise<number[]>} - The vector for the text
 */
async function getVector(source, sourceSettings, text, isQuery, directories, request = null) {
    switch (source) {
        case 'nomicai':
            return getNomicAIVector(text, source, directories, sourceSettings, request);
        case 'togetherai':
        case 'mistral':
        case 'openai':
            return getOpenAIVector(text, source, directories, sourceSettings.model, sourceSettings, request);
        case 'electronhub':
            return getOpenAIVector(text, source, directories, sourceSettings.model, sourceSettings, request);
        case 'openrouter':
            return getOpenAIVector(text, source, directories, sourceSettings.model, sourceSettings, request);
        case 'transformers':
            return getTransformersVector(text);
        case 'extras':
            return getExtrasVector(text, sourceSettings.extrasUrl, sourceSettings.extrasKey, request);
        // palm/vertexai already receive the Express request via
        // `sourceSettings.request` (they need it to derive URL + auth
        // via getGoogleApiConfig). That IS the same object as `request`
        // above — startEmbeddingInspection stamped `__inspectorId` on it —
        // so no fourth parameter is needed for attach.
        case 'palm':
            return getMakerSuiteVector(text, sourceSettings.model, sourceSettings.request);
        case 'vertexai':
            return getVertexVector(text, sourceSettings.model, sourceSettings.request);
        case 'cohere':
            return getCohereVector(text, isQuery, directories, sourceSettings.model, sourceSettings, request);
        case 'jina':
            return getJinaVector(text, isQuery, directories, sourceSettings.model, sourceSettings.options, sourceSettings, request);
        case 'llamacpp':
            return getLlamaCppVector(text, sourceSettings.apiUrl, directories, sourceSettings, request);
        case 'vllm':
            return getVllmVector(text, sourceSettings.apiUrl, sourceSettings.model, directories, sourceSettings, request);
        case 'ollama':
            return getOllamaVector(text, sourceSettings.apiUrl, sourceSettings.model, sourceSettings.keep, directories, sourceSettings, request);
        case 'webllm':
            return sourceSettings.embeddings[text];
        case 'koboldcpp':
            return sourceSettings.embeddings[text];
        case 'chutes':
            return getOpenAIVector(text, source, directories, sourceSettings.model, sourceSettings, request);
        case 'nanogpt':
            return getOpenAIVector(text, source, directories, sourceSettings.model, sourceSettings, request);
        case 'siliconflow':
            return getOpenAIVector(text, source, directories, sourceSettings.model, sourceSettings, request);
        case 'workers_ai':
            return getOpenAIVector(text, source, directories, sourceSettings.model, sourceSettings, request);
    }

    throw new Error(`Unknown vector source ${source}`);
}

/**
 * Gets the vector for the given text batch from the given source.
 * @param {string} source - The source of the vector
 * @param {Object} sourceSettings - Settings for the source, if it needs any
 * @param {string[]} texts - The array of texts to get the vector for
 * @param {boolean} isQuery - If the text is a query for embedding search
 * @param {import('../users.js').UserDirectoryList} directories - The directories object for the user
 * @param {import('express').Request} [request] - Inspector-carrying request (null skips inspection attach)
 * @returns {Promise<number[][]>} - The array of vectors for the texts
 */
async function getBatchVector(source, sourceSettings, texts, isQuery, directories, request = null) {
    const batchSize = 10;
    const batches = Array(Math.ceil(texts.length / batchSize)).fill(undefined).map((_, i) => texts.slice(i * batchSize, i * batchSize + batchSize));

    let results = [];
    for (let batch of batches) {
        switch (source) {
            case 'nomicai':
                results.push(...await getNomicAIBatchVector(batch, source, directories, sourceSettings, request));
                break;
            case 'togetherai':
            case 'mistral':
            case 'openai':
                results.push(...await getOpenAIBatchVector(batch, source, directories, sourceSettings.model, sourceSettings, request));
                break;
            case 'electronhub':
                results.push(...await getOpenAIBatchVector(batch, source, directories, sourceSettings.model, sourceSettings, request));
                break;
            case 'openrouter':
                results.push(...await getOpenAIBatchVector(batch, source, directories, sourceSettings.model, sourceSettings, request));
                break;
            case 'transformers':
                results.push(...await getTransformersBatchVector(batch));
                break;
            case 'extras':
                results.push(...await getExtrasBatchVector(batch, sourceSettings.extrasUrl, sourceSettings.extrasKey, request));
                break;
            case 'palm':
                results.push(...await getMakerSuiteBatchVector(batch, sourceSettings.model, sourceSettings.request));
                break;
            case 'vertexai':
                results.push(...await getVertexBatchVector(batch, sourceSettings.model, sourceSettings.request));
                break;
            case 'cohere':
                results.push(...await getCohereBatchVector(batch, isQuery, directories, sourceSettings.model, sourceSettings, request));
                break;
            case 'jina':
                results.push(...await getJinaBatchVector(batch, isQuery, directories, sourceSettings.model, sourceSettings.options, sourceSettings, request));
                break;
            case 'llamacpp':
                results.push(...await getLlamaCppBatchVector(batch, sourceSettings.apiUrl, directories, sourceSettings, request));
                break;
            case 'vllm':
                results.push(...await getVllmBatchVector(batch, sourceSettings.apiUrl, sourceSettings.model, directories, sourceSettings, request));
                break;
            case 'ollama':
                results.push(...await getOllamaBatchVector(batch, sourceSettings.apiUrl, sourceSettings.model, sourceSettings.keep, directories, sourceSettings, request));
                break;
            case 'webllm':
                results.push(...batch.map(x => sourceSettings.embeddings[x]));
                break;
            case 'koboldcpp':
                results.push(...batch.map(x => sourceSettings.embeddings[x]));
                break;
            case 'chutes':
                results.push(...await getOpenAIBatchVector(batch, source, directories, sourceSettings.model, sourceSettings, request));
                break;
            case 'nanogpt':
                results.push(...await getOpenAIBatchVector(batch, source, directories, sourceSettings.model, sourceSettings, request));
                break;
            case 'siliconflow':
                results.push(...await getOpenAIBatchVector(batch, source, directories, sourceSettings.model, sourceSettings, request));
                break;
            case 'workers_ai':
                results.push(...await getOpenAIBatchVector(batch, source, directories, sourceSettings.model, sourceSettings, request));
                break;
            default:
                throw new Error(`Unknown vector source ${source}`);
        }
    }

    return results;
}

/**
 * Gets the model scope for the source.
 * @param {object} sourceSettings - The settings for the source
 * @returns {string} The model scope for the source
 */
function getModelScope(sourceSettings) {
    return (sourceSettings?.model || '');
}

function resolveCollectionFolder(directories, collectionId, source, sourceSettings) {
    const model = getModelScope(sourceSettings);
    const sourceFolder = sanitizeFileName(source);
    const collectionFolder = sanitizeFileName(collectionId);
    if (!sourceFolder || !collectionFolder) {
        throw makeInvalidVectorRequestError('Vector source or collection ID is empty after sanitizing');
    }
    return path.join(directories.vectors, sourceFolder, collectionFolder, sanitize(model));
}

/**
 * Gets the index for the vector collection.
 * @param {import('../users.js').UserDirectoryList} directories - User directories
 * @param {string} collectionId - The collection ID
 * @param {string} source - The source of the vector
 * @param {object} sourceSettings - The model for the source
 * @param {{ createIfMissing?: boolean, handle?: string | null }} [options]
 * @returns {Promise<LocalVectorIndex | null>} - The index for the collection, or null when missing and createIfMissing is false
 */
async function getIndex(directories, collectionId, source, sourceSettings, { createIfMissing = false, handle = null } = {}) {
    const folderPath = resolveCollectionFolder(directories, collectionId, source, sourceSettings);
    const store = new LocalVectorIndex(folderPath, {
        wrapMigrationWrite: (fn) => runGatedWrite({ userRoot: directories.root, handle }, fn),
    });

    if (!await store.isIndexCreated()) {
        if (!createIfMissing) {
            return null;
        }
        await runGatedWrite({ userRoot: directories.root, handle }, () => store.createIndex(), { dirty: false });
    }

    return store;
}

/**
 * Inserts items into the vector collection
 * @param {import('../users.js').UserDirectoryList} directories - User directories
 * @param {string} collectionId - The collection ID
 * @param {string} source - The source of the vector
 * @param {Object} sourceSettings - Settings for the source, if it needs any
 * @param {{ hash: number; text: string; index: number; metadata?: Object; }[]} items - The items to insert
 * @param {import('express').Request} [request] - Inspector-carrying request
 */
async function insertVectorItems(directories, collectionId, source, sourceSettings, items, request = null) {
    if (items.length === 0) {
        return { insertedCount: 0, vectorDim: null };
    }
    // Validate folder resolution and snapshot the purge epoch before awaiting
    // upstream embeddings; if `/purge` or `/purge-all` runs while embeddings are
    // in flight, the stale insert is dropped instead of resurrecting the purged folder.
    resolveCollectionFolder(directories, collectionId, source, sourceSettings);
    const collectionFolder = sanitizeFileName(collectionId);
    const stampBefore = readPurgeStamp(directories.root, collectionFolder);

    const vectors = await getBatchVector(source, sourceSettings, items.map(x => x.text), false, directories, request);
    if (!Array.isArray(vectors) || vectors.length !== items.length) {
        throw new Error(`Embedding source "${source}" returned ${Array.isArray(vectors) ? vectors.length : 0} vectors for ${items.length} items`);
    }

    const firstVec = vectors[0];
    const vectorDim = (Array.isArray(firstVec) || ArrayBuffer.isView(firstVec)) ? firstVec.length : null;
    const handle = request?.user?.profile?.handle ?? null;
    let insertedCount = 0;

    await runGatedWrite({ userRoot: directories.root, handle }, async () => {
        const stampNow = readPurgeStamp(directories.root, collectionFolder);
        if (stampNow.allEpoch !== stampBefore.allEpoch || stampNow.colEpoch !== stampBefore.colEpoch) {
            return;
        }
        const store = await getIndex(directories, collectionId, source, sourceSettings, { createIfMissing: true, handle });
        await store.upsertItems(items.map((item, i) => ({
            vector: vectors[i],
            metadata: {
                ...(item.metadata || {}),
                hash: item.hash,
                text: item.text,
                index: item.index,
            },
        })));
        insertedCount = items.length;
    });

    return {
        insertedCount,
        vectorDim,
    };
}

/**
 * Gets the hashes of the items in the vector collection
 * @param {import('../users.js').UserDirectoryList} directories - User directories
 * @param {string} collectionId - The collection ID
 * @param {string} source - The source of the vector
 * @param {Object} sourceSettings - Settings for the source, if it needs any
 * @returns {Promise<number[]>} - The hashes of the items in the collection
 */
async function getSavedHashes(directories, collectionId, source, sourceSettings) {
    const store = await getIndex(directories, collectionId, source, sourceSettings, { createIfMissing: false });
    if (!store) {
        return [];
    }

    return await store.listHashes();
}

/**
 * Deletes items from the vector collection by hash
 * @param {import('../users.js').UserDirectoryList} directories - User directories
 * @param {string} collectionId - The collection ID
 * @param {string} source - The source of the vector
 * @param {Object} sourceSettings - Settings for the source, if it needs any
 * @param {number[]} hashes - The hashes of the items to delete
 * @param {string | null} [handle] - User handle for sync gate tracking
 */
async function deleteVectorItems(directories, collectionId, source, sourceSettings, hashes, handle = null) {
    await runGatedWrite({ userRoot: directories.root, handle }, async () => {
        const store = await getIndex(directories, collectionId, source, sourceSettings, { createIfMissing: false, handle });
        if (!store) {
            return;
        }
        await store.deleteByHashes(hashes);
    });
}

/**
 * Gets the hashes of the items in the vector collection that match the search text
 * @param {import('../users.js').UserDirectoryList} directories - User directories
 * @param {string} collectionId - The collection ID
 * @param {string} source - The source of the vector
 * @param {Object} sourceSettings - Settings for the source, if it needs any
 * @param {string} searchText - The text to search for
 * @param {number} topK - The number of results to return
 * @param {number} threshold - The threshold for the search
 * @param {boolean} [includeVectors]
 * @param {import('express').Request} [request] - Inspector-carrying request
 * @returns {Promise<{hashes: number[], metadata: object[], queryVector?: number[]}>}
 */
async function queryCollection(directories, collectionId, source, sourceSettings, searchText, topK, threshold, includeVectors = false, request = null) {
    const store = await getIndex(directories, collectionId, source, sourceSettings, { createIfMissing: false });
    const vector = await getVector(source, sourceSettings, searchText, true, directories, request);
    if (!store) {
        const response = { metadata: [], hashes: [] };
        if (includeVectors && Array.isArray(vector)) {
            response.queryVector = vector;
        }
        return response;
    }

    const filtered = await store.queryItems(vector, topK, { threshold, includeVectors });
    const metadata = filtered.map(x => {
        const entry = { ...x.item.metadata, score: x.score };
        if (includeVectors && Array.isArray(x.item.vector)) {
            entry.vector = x.item.vector;
        }
        return entry;
    });
    const hashes = filtered.map(x => Number(x.item.metadata.hash));
    const response = { metadata, hashes };
    if (includeVectors && Array.isArray(vector)) {
        response.queryVector = vector;
    }
    return response;
}

/**
 * Queries multiple collections for the given search queries. Returns the overall top K results.
 * @param {import('../users.js').UserDirectoryList} directories - User directories
 * @param {string[]} collectionIds - The collection IDs to query
 * @param {string} source - The source of the vector
 * @param {Object} sourceSettings - Settings for the source, if it needs any
 * @param {string} searchText - The text to search for
 * @param {number} topK - The number of results to return
 * @param {number} threshold - The threshold for the search
 * @param {import('express').Request} [request] - Inspector-carrying request
 *
 * @returns {Promise<Record<string, { hashes: number[], metadata: object[] }>>} - The top K results from each collection
 */
async function multiQueryCollection(directories, collectionIds, source, sourceSettings, searchText, topK, threshold, request = null) {
    const collections = collectionIds.map((collectionId) => ({
        collectionId,
        folderPath: resolveCollectionFolder(directories, collectionId, source, sourceSettings),
    }));
    const vector = await getVector(source, sourceSettings, searchText, true, directories, request);
    const sortedResults = await queryMultiLocalIndexes(collections, vector, {
        topK,
        threshold,
        wrapMigrationWrite: (fn) => runGatedWrite({
            userRoot: directories.root,
            handle: request?.user?.profile?.handle ?? null,
        }, fn),
    });

    /**
     * Group the results by collection ID
     * @type {Record<string, { hashes: number[], metadata: object[] }>}
     */
    const groupedResults = {};
    for (const hit of sortedResults) {
        if (!groupedResults[hit.collectionId]) {
            groupedResults[hit.collectionId] = { hashes: [], metadata: [] };
        }

        groupedResults[hit.collectionId].hashes.push(Number(hit.metadata.hash));
        groupedResults[hit.collectionId].metadata.push({ ...hit.metadata, score: hit.score });
    }

    return groupedResults;
}

/**
 * Handles errors thrown by vector index and embedding routes without mutating
 * or deleting local indexes.
 * @param {import('express').Request} req Express request object
 * @param {import('express').Response} res Express response object
 * @param {import('express').NextFunction} next Express next callback
 * @param {any} error Error object
 * @returns {any}
 */
function handleVectorEndpointError(req, res, next, error) {
    if (isForwardedStorageError(error)) {
        return next(error);
    }
    if (error instanceof SecretResolutionError) {
        return res.status(error.status).json({ error: error.message });
    }
    if (error instanceof UpstreamVectorError) {
        console.error(redactError(error));
        return res.status(error.status || 502).json({
            error: error.message,
            code: error.code,
            source: error.source,
            ...(error.upstreamStatus !== undefined ? { upstreamStatus: error.upstreamStatus } : {}),
        });
    }
    if (error?.status === 400 || error?.code === 'LVEC_INVALID_ARG') {
        return res.status(400).json({
            error: error.message || 'Bad request',
            ...(error?.code ? { code: error.code } : {}),
        });
    }
    if (error instanceof SyntaxError || error instanceof VectorIndexCorruptError) {
        const collectionId = String(req.body?.collectionId || (Array.isArray(req.body?.collectionIds) ? req.body.collectionIds.join(',') : '') || 'unknown');
        const message = `Vector index corrupted at ${collectionId}: ${error.message}`;
        console.error(message);
        return res.status(500).json({ error: message });
    }
    if (error?.code === 'LVEC_DIM_MISMATCH') {
        console.error(redactError(error));
        return res.status(500).json({ error: error.message, code: error.code });
    }

    console.error(redactError(error));
    return res.sendStatus(500);
}

/**
 * Translate an inspector-driven abort into a 499 response. The client's
 * `vectorFetch` maps 499 to an AbortError so callers see a user-style abort
 * instead of a generic upstream failure. Returns true when the response was
 * already sent.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {boolean}
 */
function sendInspectionAbortIfNeeded(req, res) {
    if (!getInspectionAbortSignal(req)?.aborted) return false;
    res.status(499).json({ error: 'aborted' });
    return true;
}

function resolveVectorSourceSettings(source, req) {
    const sourceSettings = getSourceSettings(source, req);
    if (!LOCAL_ONLY_SOURCES.has(source) && source !== 'extras' && !sourceSettings.reverseProxy) {
        sourceSettings.secretId = parseRequestedSecretId(req);
    }
    return sourceSettings;
}

export const router = express.Router();

router.post('/query', async (req, res, next) => {
    const source = parseSource(req.body?.source, 'transformers');
    const inspect = !LOCAL_ONLY_SOURCES.has(source);
    if (inspect) startEmbeddingInspection(req, extractEmbeddingMeta('query', req.body));
    try {
        if (!req.body?.collectionId || !req.body?.searchText) {
            if (inspect) failEmbeddingInspection(req, 'Missing collectionId or searchText', 400);
            return res.sendStatus(400);
        }

        const collectionId = String(req.body.collectionId);
        const searchText = String(req.body.searchText);
        const topK = parseTopK(req.body.topK, 10);
        const threshold = parseThreshold(req.body.threshold, 0.0);
        const sourceSettings = resolveVectorSourceSettings(source, req);
        const includeVectors = Boolean(req.body.includeVectors);

        const results = await queryCollection(req.user.directories, collectionId, source, sourceSettings, searchText, topK, threshold, includeVectors, inspect ? req : null);
        if (inspect) {
            // Store every returned hit verbatim; the UI folds each entry
            // behind a <details> so we never pay DOM cost until the user
            // expands it. Never truncate here — matches the chat inspector,
            // which snapshots `fullMessages` and `wireRequest` untouched.
            const hits = Array.isArray(results.metadata)
                ? results.metadata.map(m => ({
                    hash: m?.hash,
                    score: m?.score,
                    text: String(m?.text ?? ''),
                }))
                : [];
            completeEmbeddingInspection(req, {
                resultCount: Array.isArray(results.hashes) ? results.hashes.length : 0,
                vectorDim: Array.isArray(results.queryVector) ? results.queryVector.length : null,
                hits,
            });
        }
        return res.json(results);
    } catch (error) {
        if (sendInspectionAbortIfNeeded(req, res)) return;
        if (isLocalInferenceUnavailable(error)) {
            return sendLocalInferenceUnavailable(res, error);
        }
        const status = error instanceof SecretResolutionError
            ? error.status
            : ((error?.status === 400 || error?.code === 'LVEC_INVALID_ARG') ? 400 : (error?.status || 500));
        if (inspect) failEmbeddingInspection(req, error?.message || String(error), status);
        return handleVectorEndpointError(req, res, next, error);
    }
});

router.post('/query-by-vector', async (req, res, next) => {
    try {
        if (!req.body?.collectionId || !Array.isArray(req.body?.vector) || req.body.vector.length === 0) {
            return res.sendStatus(400);
        }

        const collectionId = String(req.body.collectionId);
        const vector = new Float32Array(req.body.vector.length);
        for (let i = 0; i < req.body.vector.length; i++) {
            const elem = req.body.vector[i];
            if (typeof elem !== 'number' || !Number.isFinite(elem)) {
                throw makeInvalidVectorRequestError(`Query vector contains non-finite value at index ${i}`);
            }
            const f = Math.fround(elem);
            if (!Number.isFinite(f)) {
                throw makeInvalidVectorRequestError(`Query vector value overflows float32 at index ${i}`);
            }
            vector[i] = f;
        }
        const topK = parseTopK(req.body.topK, 10);
        const threshold = parseThreshold(req.body.threshold, 0.0);
        const source = parseSource(req.body.source, 'transformers');
        const sourceSettings = getSourceSettings(source, req);
        const includeVectors = Boolean(req.body.includeVectors);

        const store = await getIndex(req.user.directories, collectionId, source, sourceSettings, { createIfMissing: false });
        if (!store || topK === 0) {
            return res.json({ metadata: [], hashes: [] });
        }
        const filtered = await store.queryItems(vector, topK, { threshold, includeVectors });
        const metadata = filtered.map(x => {
            const entry = { ...x.item.metadata, score: x.score };
            if (includeVectors && Array.isArray(x.item.vector)) {
                entry.vector = x.item.vector;
            }
            return entry;
        });
        const hashes = filtered.map(x => Number(x.item.metadata.hash));
        return res.json({ metadata, hashes });
    } catch (error) {
        return handleVectorEndpointError(req, res, next, error);
    }
});

router.post('/query-multi', async (req, res, next) => {
    const source = parseSource(req.body?.source, 'transformers');
    const inspect = !LOCAL_ONLY_SOURCES.has(source);
    if (inspect) startEmbeddingInspection(req, extractEmbeddingMeta('query-multi', req.body));
    try {
        if (!Array.isArray(req.body?.collectionIds) || !req.body?.searchText) {
            if (inspect) failEmbeddingInspection(req, 'Missing collectionIds or searchText', 400);
            return res.sendStatus(400);
        }

        const collectionIds = req.body.collectionIds.map(x => String(x));
        const searchText = String(req.body.searchText);
        const topK = parseTopK(req.body.topK, 10);
        const threshold = parseThreshold(req.body.threshold, 0.0);
        const sourceSettings = resolveVectorSourceSettings(source, req);

        const results = await multiQueryCollection(req.user.directories, collectionIds, source, sourceSettings, searchText, topK, threshold, inspect ? req : null);
        if (inspect) {
            const flatHits = [];
            let totalHits = 0;
            for (const [cid, group] of Object.entries(results || {})) {
                if (!Array.isArray(group?.metadata)) continue;
                totalHits += group.metadata.length;
                for (const m of group.metadata) {
                    flatHits.push({
                        collectionId: cid,
                        hash: m?.hash,
                        score: m?.score,
                        text: String(m?.text ?? ''),
                    });
                }
            }
            completeEmbeddingInspection(req, {
                resultCount: totalHits,
                hits: flatHits,
            });
        }
        return res.json(results);
    } catch (error) {
        if (sendInspectionAbortIfNeeded(req, res)) return;
        if (isLocalInferenceUnavailable(error)) {
            return sendLocalInferenceUnavailable(res, error);
        }
        const status = error instanceof SecretResolutionError
            ? error.status
            : ((error?.status === 400 || error?.code === 'LVEC_INVALID_ARG') ? 400 : (error?.status || 500));
        if (inspect) failEmbeddingInspection(req, error?.message || String(error), status);
        return handleVectorEndpointError(req, res, next, error);
    }
});

router.post('/rerank', async (req, res) => {
    // Rerank goes exclusively to remote providers (cohere / jina / custom);
    // no local-only source path exists, so inspection is unconditional.
    startEmbeddingInspection(req, extractEmbeddingMeta('rerank', req.body));
    try {
        if (!req.body?.query || !Array.isArray(req.body?.documents)) {
            failEmbeddingInspection(req, 'Missing query or documents', 400);
            return res.sendStatus(400);
        }

        const query = String(req.body.query);
        const documents = req.body.documents;
        const topK = parseTopK(req.body.topK, 5);
        const source = parseSource(req.body.source, 'cohere');
        const credentials = getCommonCredentials(req);
        if (source !== 'custom' && !credentials.reverseProxy) {
            credentials.secretId = parseRequestedSecretId(req);
        }
        const rerankSettings = {
            model: String(req.body.model || ''),
            apiUrl: String(req.body.apiUrl || ''),
            apiKey: String(req.body.apiKey || ''),
            ...credentials,
        };

        const results = await rerank(source, rerankSettings, query, documents, topK, req.user.directories, req);
        const hits = Array.isArray(results)
            ? results.map(r => ({
                index: r?.index,
                hash: r?.hash,
                score: r?.relevance_score,
                text: String(r?.text ?? ''),
            }))
            : [];
        completeEmbeddingInspection(req, {
            resultCount: Array.isArray(results) ? results.length : 0,
            hits,
        });
        return res.json(results);
    } catch (error) {
        if (sendInspectionAbortIfNeeded(req, res)) return;
        if (error instanceof SecretResolutionError) {
            failEmbeddingInspection(req, error.message, error.status);
            return res.status(error.status).json({ error: error.message });
        }
        if (error?.status === 400 || error?.code === 'LVEC_INVALID_ARG') {
            failEmbeddingInspection(req, error.message, 400);
            return res.status(400).json({ error: error.message });
        }
        if (error instanceof UpstreamVectorError) {
            const safeError = redactError(error);
            console.error('Rerank failed:', safeError);
            failEmbeddingInspection(req, safeError?.message || String(safeError), error.status || 502);
            return res.status(error.status || 502).json({
                error: safeError?.message || 'Rerank failed',
                code: error.code,
                source: error.source,
                ...(error.upstreamStatus !== undefined ? { upstreamStatus: error.upstreamStatus } : {}),
            });
        }
        if (isLocalInferenceUnavailable(error)) {
            return sendLocalInferenceUnavailable(res, error);
        }
        const safeError = redactError(error);
        console.error('Rerank failed:', safeError);
        failEmbeddingInspection(req, safeError?.message || String(safeError), 500);
        return res.status(500).json({ error: safeError?.message || 'Rerank failed' });
    }
});

router.post('/models', async (req, res) => {
    const controller = new AbortController();
    const onClose = () => {
        if (!res.writableEnded) {
            controller.abort();
        }
    };
    res.on('close', onClose);
    let proxyCleanup = () => {};

    try {
        const isDraftProbe = req.body?.draft_probe === true;
        const source = String(req.body?.source || '').trim();
        if (!source) {
            if (isDraftProbe) {
                return res.status(400).json({ error: true, code: 'invalid_request', message: 'Source is required.' });
            }
            return res.sendStatus(400);
        }

        const mode = req.body?.mode === 'rerank' ? 'rerank' : 'embed';
        let fetchImpl;
        const hasNetworkProxy = req.body?.network_proxy !== undefined
            && req.body?.network_proxy !== null
            && String(req.body.network_proxy).trim() !== '';
        if (hasNetworkProxy) {
            if (isDraftProbe) {
                const proxyBound = createTransientProbeProxyFetch(fetch, req.body.network_proxy);
                fetchImpl = proxyBound.fetchImpl;
                proxyCleanup = proxyBound.cleanup;
            } else {
                fetchImpl = resolveVectorFetch(fetch, req);
            }
        }

        const models = await listModels({
            source,
            mode,
            request: req,
            signal: controller.signal,
            ...(fetchImpl ? { fetchImpl } : {}),
        });
        if (controller.signal.aborted || res.writableEnded || res.destroyed) {
            return;
        }
        return res.json(models);
    } catch (error) {
        if (controller.signal.aborted || res.writableEnded || res.destroyed || isAbortError(error)) {
            if (!res.writableEnded && !res.destroyed) {
                res.status(499).end();
            }
            return;
        }
        if (error instanceof ProbeError) {
            if (error.status >= 500) {
                console.error('Vector draft model probe failed:', redactError(error));
            }
            return res.status(error.status).json({
                error: true,
                code: error.code,
                ...(error.upstreamStatus !== undefined ? { status: error.upstreamStatus } : {}),
                message: error.message,
            });
        }
        if (error instanceof SecretResolutionError) {
            return res.status(error.status).json({ error: error.message });
        }
        if (error?.status === 400) {
            return res.status(400).json({ error: error.message });
        }
        const safeError = redactError(error);
        console.error('Vector model list failed:', safeError);
        if (req.body?.draft_probe === true) {
            return res.status(502).json({
                error: true,
                code: 'connection_failed',
                message: safeError?.message || 'Vector model list failed',
            });
        }
        return res.status(500).json({ error: safeError?.message || 'Vector model list failed' });
    } finally {
        res.off('close', onClose);
        proxyCleanup();
    }
});

router.post('/test', async (req, res) => {
    try {
        const source = String(req.body?.source || '').trim();
        if (!source) {
            return res.sendStatus(400);
        }

        if (source === 'webllm' || source === 'koboldcpp') {
            return res.status(400).json({ error: 'This source computes embeddings in the browser. Test it from the profile editor.' });
        }

        const sourceSettings = resolveVectorSourceSettings(source, req);
        const vector = await getVector(source, sourceSettings, 'test', false, req.user.directories, req);

        if (!Array.isArray(vector) || vector.length === 0) {
            throw new Error('The embedding endpoint returned no vector.');
        }

        return res.json({
            dimensions: vector.length,
            model: String(sourceSettings.model || ''),
        });
    } catch (error) {
        if (error instanceof SecretResolutionError) {
            return res.status(error.status).json({ error: error.message });
        }
        if (error instanceof UpstreamVectorError) {
            const safeError = redactError(error);
            console.error('Vector connection test failed:', safeError);
            return res.status(error.status || 502).json({
                error: safeError?.message || 'Vector connection test failed',
                code: error.code,
                source: error.source,
                ...(error.upstreamStatus !== undefined ? { upstreamStatus: error.upstreamStatus } : {}),
            });
        }
        if (error?.status === 400) {
            return res.status(400).json({ error: error.message });
        }
        if (isLocalInferenceUnavailable(error)) {
            return sendLocalInferenceUnavailable(res, error);
        }
        const safeError = redactError(error);
        console.error('Vector connection test failed:', safeError);
        return res.status(500).json({ error: safeError?.message || 'Vector connection test failed' });
    }
});

router.post('/insert', async (req, res, next) => {
    const source = parseSource(req.body?.source, 'transformers');
    const inspect = !LOCAL_ONLY_SOURCES.has(source);
    if (inspect) startEmbeddingInspection(req, extractEmbeddingMeta('insert', req.body));
    try {
        assertWritable();
        if (!Array.isArray(req.body?.items) || !req.body?.collectionId) {
            if (inspect) failEmbeddingInspection(req, 'Missing items or collectionId', 400);
            return res.sendStatus(400);
        }

        const collectionId = String(req.body.collectionId);
        const items = req.body.items.map((x, idx) => {
            if (!x || typeof x !== 'object') {
                throw makeInvalidVectorRequestError(`Vector item at index ${idx} must be an object`);
            }
            if (x.hash === undefined || x.hash === null || x.hash === '' || typeof x.hash === 'boolean') {
                throw makeInvalidVectorRequestError(`Vector item at index ${idx} is missing a finite numeric hash`);
            }
            const hash = typeof x.hash === 'number' ? x.hash : Number(x.hash);
            if (!Number.isFinite(hash)) {
                throw makeInvalidVectorRequestError(`Vector item at index ${idx} has non-finite hash`);
            }
            if (typeof x.text !== 'string') {
                throw makeInvalidVectorRequestError(`Vector item at index ${idx} must have a string text field`);
            }
            return {
                hash: Object.is(hash, -0) ? 0 : hash,
                text: x.text,
                index: x.index,
                ...(x.metadata && typeof x.metadata === 'object' && !Array.isArray(x.metadata) ? { metadata: x.metadata } : {}),
            };
        });
        const sourceSettings = resolveVectorSourceSettings(source, req);

        const insertResult = await insertVectorItems(req.user.directories, collectionId, source, sourceSettings, items, inspect ? req : null);
        if (inspect) {
            completeEmbeddingInspection(req, {
                resultCount: insertResult?.insertedCount ?? items.length,
                vectorDim: insertResult?.vectorDim ?? null,
            });
        }
        return res.sendStatus(200);
    } catch (error) {
        if (sendInspectionAbortIfNeeded(req, res)) return;
        if (isLocalInferenceUnavailable(error)) {
            return sendLocalInferenceUnavailable(res, error);
        }
        const status = isForwardedStorageError(error)
            ? 503
            : (error instanceof SecretResolutionError
                ? error.status
                : ((error?.status === 400 || error?.code === 'LVEC_INVALID_ARG') ? 400 : (error?.status || 500)));
        if (inspect) failEmbeddingInspection(req, error?.message || String(error), status);
        return handleVectorEndpointError(req, res, next, error);
    }
});

router.post('/list', async (req, res, next) => {
    try {
        if (!req.body?.collectionId) {
            return res.sendStatus(400);
        }

        const collectionId = String(req.body.collectionId);
        const source = parseSource(req.body.source, 'transformers');
        const sourceSettings = getSourceSettings(source, req);

        const hashes = await getSavedHashes(req.user.directories, collectionId, source, sourceSettings);
        return res.json(hashes);
    } catch (error) {
        return handleVectorEndpointError(req, res, next, error);
    }
});

router.post('/delete', async (req, res, next) => {
    try {
        assertWritable();
        if (!Array.isArray(req.body?.hashes) || !req.body?.collectionId) {
            return res.sendStatus(400);
        }

        const collectionId = String(req.body.collectionId);
        const hashes = req.body.hashes.map((x, idx) => {
            if (x === undefined || x === null || x === '' || typeof x === 'boolean') {
                throw makeInvalidVectorRequestError(`Delete hash at index ${idx} must be a finite number`);
            }
            const num = typeof x === 'number' ? x : Number(x);
            if (!Number.isFinite(num)) {
                throw makeInvalidVectorRequestError(`Delete hash at index ${idx} must be a finite number`);
            }
            return Object.is(num, -0) ? 0 : num;
        });
        const source = parseSource(req.body.source, 'transformers');
        const sourceSettings = getSourceSettings(source, req);

        await deleteVectorItems(req.user.directories, collectionId, source, sourceSettings, hashes, req.user?.profile?.handle ?? null);
        return res.sendStatus(200);
    } catch (error) {
        return handleVectorEndpointError(req, res, next, error);
    }
});

router.post('/purge-all', async (req, res, next) => {
    try {
        assertWritable();
        await runGatedWrite({ userRoot: req.user.directories.root, handle: req.user?.profile?.handle ?? null }, async () => {
            bumpPurgeAllEpoch(req.user.directories.root);
            await withDirectoryTreeLock(req.user.directories.vectors, async () => {
                for (const source of SOURCES) {
                    const sourcePath = path.join(req.user.directories.vectors, sanitize(source));
                    if (!fs.existsSync(sourcePath)) {
                        continue;
                    }
                    await fs.promises.rm(sourcePath, { recursive: true, force: true });
                    console.info(`Deleted vector source store at ${sourcePath}`);
                }
            });
        });

        return res.sendStatus(200);
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error(error);
        return res.sendStatus(500);
    }
});

router.post('/purge', async (req, res, next) => {
    try {
        assertWritable();
        const collectionFolder = sanitizeFileName(String(req.body?.collectionId ?? ''));
        if (!collectionFolder) {
            return res.sendStatus(400);
        }

        await runGatedWrite({ userRoot: req.user.directories.root, handle: req.user?.profile?.handle ?? null }, async () => {
            bumpCollectionPurgeEpoch(req.user.directories.root, collectionFolder);
            for (const source of SOURCES) {
                const sourcePath = path.join(req.user.directories.vectors, sanitize(source), collectionFolder);
                await withDirectoryTreeLock(sourcePath, async () => {
                    if (!fs.existsSync(sourcePath)) {
                        return;
                    }
                    await fs.promises.rm(sourcePath, { recursive: true, force: true });
                    console.info(`Deleted vector index at ${sourcePath}`);
                });
            }
        });

        return res.sendStatus(200);
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error(error);
        return res.sendStatus(500);
    }
});
