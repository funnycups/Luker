import rawFetch from 'node-fetch';
import { guardAbortedFetch } from '../util/node-fetch.js';

const fetch = guardAbortedFetch(rawFetch);
import { getGoogleApiConfig } from '../google/api-config.js';
import { attachInspectionEndpoint, getInspectionAbortSignal } from '../request-inspector.js';
import { parseVectorJsonResponse, resolveVectorFetch } from './errors.js';

/**
 * Gets the vector for the given text from Google AI Studio
 * @param {string[]} texts - The array of texts to get the vector for
 * @param {string} model - The model to use for embedding
 * @param {import('express').Request} request - The request object to get API key and URL (also used as the inspector-carrying request)
 * @returns {Promise<number[][]>} - The array of vectors for the texts
 */
export async function getMakerSuiteBatchVector(texts, model, request) {
    const signal = getInspectionAbortSignal(request);
    const { url, headers, apiName } = await getGoogleApiConfig(request, model, 'batchEmbedContents', { signal });

    const body = {
        requests: texts.map(text => ({
            model: `models/${model}`,
            content: { parts: [{ text }] },
        })),
    };

    // The auth header value carries the Google API key for AI Studio; the
    // inspector fingerprint strips it down to a redacted preview so nothing
    // leaks into the ring buffer, even for header-based auth.
    const authForFingerprint = headers?.['x-goog-api-key'] || headers?.['X-goog-api-key'] || headers?.['Authorization'] || '';
    if (request) attachInspectionEndpoint(request, url, String(authForFingerprint), body);

    const fetchImpl = resolveVectorFetch(fetch, request);
    const response = await fetchImpl(url, {
        body: JSON.stringify(body),
        method: 'POST',
        headers: headers,
        signal,
    });

    if (!response.ok) {
        const text = await response.text();
        console.warn(`${apiName} batch request failed`, response.statusText, text);
        throw new Error(`${apiName} batch request failed`);
    }

    /** @type {any} */
    const data = await parseVectorJsonResponse(response, 'palm');
    if (!Array.isArray(data?.embeddings)) {
        throw new Error(`${apiName} did not return an array`);
    }

    const embeddings = data.embeddings.map(embedding => embedding.values);
    return embeddings;
}

/**
 * Gets the vector for the given text from Google Vertex AI
 * @param {string[]} texts - The array of texts to get the vector for
 * @param {string} model - The model to use for embedding
 * @param {import('express').Request} request - The request object to get API key and URL (also used as the inspector-carrying request)
 * @returns {Promise<number[][]>} - The array of vectors for the texts
 */
export async function getVertexBatchVector(texts, model, request) {
    const signal = getInspectionAbortSignal(request);
    const { url, headers, apiName } = await getGoogleApiConfig(request, model, 'predict', { signal });

    const body = {
        instances: texts.map(text => ({ content: text })),
    };

    const authForFingerprint = headers?.['Authorization'] || headers?.['x-goog-api-key'] || '';
    if (request) attachInspectionEndpoint(request, url, String(authForFingerprint), body);

    const fetchImpl = resolveVectorFetch(fetch, request);
    const response = await fetchImpl(url, {
        body: JSON.stringify(body),
        method: 'POST',
        headers: headers,
        signal,
    });

    if (!response.ok) {
        const text = await response.text();
        console.warn(`${apiName} batch request failed`, response.statusText, text);
        throw new Error(`${apiName} batch request failed`);
    }

    /** @type {any} */
    const data = await parseVectorJsonResponse(response, 'vertexai');
    if (!Array.isArray(data?.predictions)) {
        throw new Error(`${apiName} did not return an array`);
    }

    const embeddings = data.predictions.map(p => p.embeddings.values);
    return embeddings;
}

/**
 * Gets the vector for the given text from Google AI Studio
 * @param {string} text - The text to get the vector for
 * @param {string} model - The model to use for embedding
 * @param {import('express').Request} request - The request object to get API key and URL
 * @returns {Promise<number[]>} - The vector for the text
 */
export async function getMakerSuiteVector(text, model, request) {
    const [embedding] = await getMakerSuiteBatchVector([text], model, request);
    return embedding;
}

/**
 * Gets the vector for the given text from Google Vertex AI
 * @param {string} text - The text to get the vector for
 * @param {string} model - The model to use for embedding
 * @param {import('express').Request} request - The request object to get API key and URL
 * @returns {Promise<number[]>} - The vector for the text
 */
export async function getVertexVector(text, model, request) {
    const [embedding] = await getVertexBatchVector([text], model, request);
    return embedding;
}
