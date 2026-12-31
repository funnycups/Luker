import fs from 'node:fs';
import express from 'express';
import rawFetch from '../../net/fetch.js';
import { guardAbortedFetch } from '../../net/abort.js';

const fetch = guardAbortedFetch(rawFetch);

import { setAdditionalHeaders, setAdditionalHeadersByType } from '../../additional-headers.js';
import { uploadAvatarMiddleware } from '../../middleware/multerMonkeyPatch.js';
import { parseRequestedSecretId, SecretResolutionError } from '../secrets.js';
import { TEXTGEN_TYPES } from '../../constants.js';
import { runLukerDispatch } from '../../luker-dispatch/runner.js';
import { createTextDispatchPipeline } from '../../luker-dispatch/text-pipeline.js';
import { dispatchKobold } from '../../luker-dispatch/providers/kobold.js';
import {
    attachInspectionEndpoint,
    startEmbeddingInspection,
    completeEmbeddingInspection,
    failEmbeddingInspection,
    extractEmbeddingMeta,
    getInspectionAbortSignal,
} from '../../request-inspector.js';

export const router = express.Router();

/**
 * Kobold `/generate` — delegates to {@link dispatchKobold} via
 * {@link runLukerDispatch}. Legacy inline handler (localhost rewrite +
 * sampler-bag body pickBy + streaming vs `/v1/generate` fetch + can_abort
 * side-channel POST + 403/503 retry + `{detail:{msg}}` error reshape) now
 * lives in src/luker-dispatch/providers/kobold.js.
 */
router.post('/generate', (req, res) => runLukerDispatch(req, res, {
    endpoint: 'kobold',
    select: () => dispatchKobold,
    pipeline: createTextDispatchPipeline({ endpoint: 'kobold' }),
}));

router.post('/status', async function (request, response) {
    if (!request.body) return response.sendStatus(400);
    let api_server = String(request.body.api_server || '');
    if (api_server.indexOf('localhost') != -1) {
        api_server = api_server.replace('localhost', '127.0.0.1');
    }

    const args = {
        headers: { 'Content-Type': 'application/json' },
    };

    try {
        setAdditionalHeaders(request, args, api_server);
    } catch (error) {
        if (error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: error.message });
        }
        throw error;
    }

    const result = {};

    /** @type {any} */
    const [koboldUnitedResponse, koboldExtraResponse, koboldModelResponse] = await Promise.all([
        // We catch errors both from the response not having a successful HTTP status and from JSON parsing failing

        // Kobold United API version
        fetch(`${api_server}/v1/info/version`, { headers: args.headers }).then(response => {
            if (!response.ok) throw new Error(`Kobold API error: ${response.status, response.statusText}`);
            return response.json();
        }).catch(() => ({ result: '0.0.0' })),

        // KoboldCpp version
        fetch(`${api_server}/extra/version`, { headers: args.headers }).then(response => {
            if (!response.ok) throw new Error(`Kobold API error: ${response.status, response.statusText}`);
            return response.json();
        }).catch(() => ({ version: '0.0' })),

        // Current model
        fetch(`${api_server}/v1/model`, { headers: args.headers }).then(response => {
            if (!response.ok) throw new Error(`Kobold API error: ${response.status, response.statusText}`);
            return response.json();
        }).catch(() => null),
    ]);

    result.koboldUnitedVersion = koboldUnitedResponse.result;
    result.koboldCppVersion = koboldExtraResponse.result;
    result.model = !koboldModelResponse || koboldModelResponse.result === 'ReadOnly' ?
        'no_connection' :
        koboldModelResponse.result;

    response.send(result);
});

function readUploadedAudioBase64(filePath) {
    return fs.readFileSync(filePath).toString('base64');
}

function unlinkIfExists(filePath) {
    if (!filePath) return;
    try {
        fs.unlinkSync(filePath);
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            console.warn('Failed to remove uploaded audio file:', filePath, error);
        }
    }
}

router.post('/transcribe-audio', uploadAvatarMiddleware, async function (request, response) {
    try {
        const server = request.body.server;

        if (!server) {
            console.error('Server is not set');
            return response.sendStatus(400);
        }

        if (!request.file) {
            console.error('No audio file found');
            return response.sendStatus(400);
        }

        console.debug('Transcribing audio with KoboldCpp', server);

        const headers = {};
        const strictSecretId = request.body?.strict_secret_id === true || request.body?.strict_secret_id === 'true';
        setAdditionalHeadersByType(headers, TEXTGEN_TYPES.KOBOLDCPP, server, request.user.directories, parseRequestedSecretId(request), strictSecretId);

        const fileBase64 = readUploadedAudioBase64(request.file.path);

        const url = new URL(server);
        url.pathname = '/api/extra/transcribe';

        const result = await fetch(url, {
            method: 'POST',
            headers: {
                ...headers,
            },
            body: JSON.stringify({
                prompt: '',
                audio_data: fileBase64,
            }),
        });

        if (!result.ok) {
            const text = await result.text();
            console.error('KoboldCpp request failed', result.statusText, text);
            return response.status(500).send(text);
        }

        const data = await result.json();
        console.debug('KoboldCpp transcription response', data);
        return response.json(data);
    } catch (error) {
        if (error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: error.message });
        }
        console.error('KoboldCpp transcription failed', error);
        response.status(500).send('Internal server error');
    } finally {
        unlinkIfExists(request.file?.path);
    }
});

router.post('/embed', async function (request, response) {
    startEmbeddingInspection(request, extractEmbeddingMeta('kobold-embed', request.body));
    try {
        const { server, items } = request.body;

        if (!server) {
            console.warn('KoboldCpp URL is not set');
            failEmbeddingInspection(request, 'KoboldCpp URL is not set', 400);
            return response.sendStatus(400);
        }

        const headers = {};
        const strictSecretId = request.body?.strict_secret_id === true || request.body?.strict_secret_id === 'true';
        setAdditionalHeadersByType(headers, TEXTGEN_TYPES.KOBOLDCPP, server, request.user.directories, parseRequestedSecretId(request), strictSecretId);

        const embeddingsUrl = new URL(server);
        embeddingsUrl.pathname = '/api/extra/embeddings';

        const wireBody = { input: items };
        const authForFingerprint = headers['Authorization'] || '';
        attachInspectionEndpoint(request, embeddingsUrl.toString(), String(authForFingerprint), wireBody);

        const embeddingsResult = await fetch(embeddingsUrl, {
            method: 'POST',
            headers: {
                ...headers,
            },
            body: JSON.stringify(wireBody),
            signal: getInspectionAbortSignal(request),
        });

        /** @type {any} */
        const data = await embeddingsResult.json();

        if (!Array.isArray(data?.data)) {
            console.warn('KoboldCpp API response was not an array');
            failEmbeddingInspection(request, 'KoboldCpp API response was not an array', embeddingsResult.status || 500);
            return response.sendStatus(500);
        }

        const model = data.model || 'unknown';
        const embeddings = data.data.map(x => Array.isArray(x) ? x[0] : x).sort((a, b) => a.index - b.index).map(x => x.embedding);
        completeEmbeddingInspection(request, {
            resultCount: embeddings.length,
            vectorDim: Array.isArray(embeddings[0]) ? embeddings[0].length : null,
        });
        return response.json({ model, embeddings });
    } catch (error) {
        if (error instanceof SecretResolutionError) {
            failEmbeddingInspection(request, error.message, error.status);
            return response.status(error.status).json({ error: error.message });
        }
        if (getInspectionAbortSignal(request)?.aborted) {
            return response.status(499).json({ error: 'aborted' });
        }
        console.error('KoboldCpp embedding failed', error);
        failEmbeddingInspection(request, error?.message || String(error), 500);
        response.status(500).send('Internal server error');
    }
});
