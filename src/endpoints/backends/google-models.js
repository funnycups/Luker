import rawFetch from '../../net/fetch.js';
import { guardAbortedFetch } from '../../net/abort.js';

const fetch = guardAbortedFetch(rawFetch);
import { ResponseBodyTooLargeError, readResponseJson } from '../../net/read-response-body.js';
import { redactError } from '../../util/redact.js';
import { discardResponseBody, isAbortError, readJsonWithByteLimit } from './model-list-probe-utils.js';

const GOOGLE_MODELS_PAGE_SIZE = 1000;

export class GoogleModelsHttpError extends Error {
    /**
     * @param {number} status HTTP status code
     * @param {string} statusText HTTP status text
     */
    constructor(status, statusText) {
        super(`Google AI Studio models endpoint returned ${status} ${statusText}`.trim());
        this.name = 'GoogleModelsHttpError';
        this.status = status;
        this.statusText = statusText;
    }
}

export class GoogleModelsResponseError extends Error {
    /**
     * @param {string} message Error message
     * @param {ErrorOptions} [options] Error options
     */
    constructor(message, options) {
        super(message, options);
        this.name = 'GoogleModelsResponseError';
    }
}

/**
 * Fetches every page of Google AI Studio models and converts supported models.
 *
 * @param {string | URL} modelsUrl Google AI Studio models endpoint
 * @param {typeof fetch} [fetchImpl] Fetch implementation
 * @param {object} [options] Filter and probe options
 * @param {string[]} [options.supportedMethods] Generation methods a model must support
 * @param {AbortSignal} [options.signal] Optional abort signal
 * @param {'follow'|'error'|'manual'} [options.redirect] Optional redirect mode
 * @param {{ remaining: number }} [options.byteBudget] Optional cumulative byte budget
 * @returns {Promise<object[]>} Models that support the requested generation methods
 */
export async function fetchGoogleModels(modelsUrl, fetchImpl = fetch, {
    supportedMethods = ['generateContent'],
    signal,
    redirect,
    byteBudget,
} = {}) {
    const requestUrl = new URL(modelsUrl);
    requestUrl.searchParams.set('pageSize', String(GOOGLE_MODELS_PAGE_SIZE));
    requestUrl.searchParams.delete('pageToken');

    const models = [];
    const pageTokens = new Set();
    let pageNumber = 1;

    while (true) {
        let response;

        try {
            /** @type {Record<string, any>} */
            const fetchOptions = {};
            if (signal) fetchOptions.signal = signal;
            if (redirect) fetchOptions.redirect = redirect;
            response = Object.keys(fetchOptions).length > 0
                ? await fetchImpl(requestUrl.toString(), fetchOptions)
                : await fetchImpl(requestUrl.toString());
        } catch (cause) {
            if (signal?.aborted || isAbortError(cause)) {
                throw cause;
            }
            throw new GoogleModelsResponseError(`Failed to fetch Google AI Studio models page ${pageNumber}.`, { cause: redactError(cause) });
        }

        if (!response.ok) {
            discardResponseBody(response);
            throw new GoogleModelsHttpError(response.status, response.statusText);
        }

        let data;
        if (byteBudget) {
            data = await readJsonWithByteLimit(response, byteBudget, signal);
        } else {
            try {
                data = await readResponseJson(response, { signal });
            } catch (cause) {
                if (signal?.aborted || isAbortError(cause) || cause instanceof ResponseBodyTooLargeError) {
                    throw cause;
                }
                throw new GoogleModelsResponseError(`Failed to parse Google AI Studio models page ${pageNumber}.`, { cause });
            }
        }

        if (!data || !Array.isArray(data.models)) {
            throw new GoogleModelsResponseError(`Google AI Studio models page ${pageNumber} has an invalid models field.`);
        }

        models.push(...data.models);

        const nextPageToken = data.nextPageToken;
        if (nextPageToken === undefined || nextPageToken === '') {
            break;
        }
        if (typeof nextPageToken !== 'string') {
            throw new GoogleModelsResponseError(`Google AI Studio models page ${pageNumber} has an invalid nextPageToken.`);
        }
        if (pageTokens.has(nextPageToken)) {
            throw new GoogleModelsResponseError(`Google AI Studio models pagination repeated token on page ${pageNumber}.`);
        }

        pageTokens.add(nextPageToken);
        requestUrl.searchParams.set('pageToken', nextPageToken);
        pageNumber++;
    }

    return models
        .filter(model => supportedMethods.some(method => model?.supportedGenerationMethods?.includes(method)))
        .map((model, index) => {
            if (typeof model.name !== 'string') {
                throw new GoogleModelsResponseError(`Google AI Studio model at index ${index} has an invalid name.`);
            }

            return {
                ...model,
                id: model.name.replace('models/', ''),
            };
        });
}
