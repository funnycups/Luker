import { Buffer } from 'node:buffer';
import fetch from 'node-fetch';
import express from 'express';
import { speak, languages } from 'google-translate-api-x';
import util from 'node:util';
import urlJoin from 'url-join';
import lodash from 'lodash';

import {
    getVertexAIAuth,
    generateJWTToken,
    getAccessToken,
    getProjectIdFromServiceAccount,
    getGoogleApiConfig,
} from '../google/api-config.js';
import { getVertexApiHost } from '../google/vertex-host.js';
import { SECRET_KEYS, SecretResolutionError, parseRequestedSecretId, parseStrictSecretId, resolveRequestSecret } from './secrets.js';
import { isValidHostLabel } from '../util.js';
import { resolveEndpointMode } from '../util/upstream-endpoint.js';

const DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
const LEGACY_GEMINI_TTS_MODEL = 'gemini-3.1-flash-tts-preview';

// These preview IDs retire on December 18, 2026 on the Gemini Developer API.
const GEMINI_TTS_REPLACEMENTS = new Map([
    ['gemini-2.5-flash-preview-tts', DEFAULT_GEMINI_TTS_MODEL],
    ['gemini-2.5-pro-preview-tts', 'gemini-3.8-flash-tts'],
    [LEGACY_GEMINI_TTS_MODEL, DEFAULT_GEMINI_TTS_MODEL],
]);

/**
 * @param {string | undefined} api The configured Google API type.
 * @param {string | undefined} customRoute The configured reverse proxy or custom base URL, if used.
 * @returns {boolean} Whether the request goes directly to the Gemini Developer API.
 */
function isGeminiDeveloperTts(api, customRoute) {
    return api !== 'vertexai' && !customRoute;
}

/**
 * Selects a Google TTS model without rewriting a custom endpoint's model IDs.
 * @param {string | null | undefined} model The configured model, if set.
 * @param {string | undefined} api The configured Google API type.
 * @param {string | undefined} customRoute The configured reverse proxy or custom base URL, if used.
 * @returns {string} The model to send to the speech API.
 */
function resolveGoogleTtsModel(model, api, customRoute) {
    if (!isGeminiDeveloperTts(api, customRoute)) {
        return model || LEGACY_GEMINI_TTS_MODEL;
    }

    return model ? GEMINI_TTS_REPLACEMENTS.get(model) ?? model : DEFAULT_GEMINI_TTS_MODEL;
}
import { ProbeError, abortableDelay, assertSavedSecretAllowedForUrl, isAbortError } from './backends/model-list-probe-utils.js';
import { createProxyBoundFetch, createRequestProxyAgent } from '../request-proxy.js';
import { runLukerDispatch } from '../luker-dispatch/runner.js';
import { fetchGeneratedMediaResponse } from '../luker-dispatch/providers/sd/download-image.js';
import { dispatchSdGoogleImage } from '../luker-dispatch/providers/sd/google-image.js';

export {
    getVertexAIAuth,
    generateJWTToken,
    getAccessToken,
    getProjectIdFromServiceAccount,
    getGoogleApiConfig,
};

function createWavHeader(dataSize, sampleRate, numChannels = 1, bitsPerSample = 16) {
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + dataSize, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(numChannels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * numChannels * bitsPerSample / 8, 28);
    header.writeUInt16LE(numChannels * bitsPerSample / 8, 32);
    header.writeUInt16LE(bitsPerSample, 34);
    header.write('data', 36);
    header.writeUInt32LE(dataSize, 40);
    return header;
}

function createCompleteWavFile(pcmData, sampleRate) {
    const header = createWavHeader(pcmData.length, sampleRate);
    return Buffer.concat([header, pcmData]);
}

function normalizeGoogleMediaRequest(request) {
    const reverseProxy = String(request.body?.reverse_proxy || '').trim();
    const apiUrl = String(request.body?.api_url || '').trim();
    const baseUrl = String(request.body?.base_url || '').trim();
    const effectiveBaseUrl = apiUrl || baseUrl;
    if (!reverseProxy && effectiveBaseUrl && request.body?.base_url !== effectiveBaseUrl) {
        return Object.assign(Object.create(request), {
            body: { ...request.body, base_url: effectiveBaseUrl },
        });
    }
    return request;
}

async function assertGoogleSavedSecretAllowed(request, { mode: guardMode = 'cc' } = {}) {
    if (request.body.api === 'vertexai') {
        const region = request.body.vertexai_region || 'us-central1';
        if (!isValidHostLabel(region)) {
            throw Object.assign(new Error('Vertex AI region is not valid.'), { status: 400 });
        }
    }

    const { mode, rawUrl } = resolveEndpointMode(request.body);
    if (mode !== 'base_url') {
        return;
    }

    const strictSecretId = parseStrictSecretId(request);
    const requestedSecretId = parseRequestedSecretId(request);
    if (strictSecretId && !requestedSecretId) {
        return;
    }

    if (request.body.api === 'vertexai') {
        const region = request.body.vertexai_region || 'us-central1';
        const authMode = request.body.vertexai_auth_mode || 'express';
        if (authMode !== 'express' && authMode !== 'full') {
            throw Object.assign(new Error(`Unsupported Vertex AI authentication mode: ${authMode}`), { status: 400 });
        }
        const secretKey = authMode === 'full'
            ? SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT
            : SECRET_KEYS.VERTEXAI;
        const savedSecret = resolveRequestSecret(request, secretKey);
        if (savedSecret) {
            await assertSavedSecretAllowedForUrl(request, {
                targetUrl: rawUrl,
                officialOrigin: getVertexApiHost(region),
                mode: guardMode,
            });
        }
        return;
    }

    const savedSecret = resolveRequestSecret(request, SECRET_KEYS.MAKERSUITE);
    if (savedSecret) {
        await assertSavedSecretAllowedForUrl(request, {
            targetUrl: rawUrl,
            officialOrigin: 'https://generativelanguage.googleapis.com',
            mode: guardMode,
        });
    }
}

export const router = express.Router();

router.post('/caption-image', async (request, response) => {
    try {
        const mimeType = request.body.image.split(';')[0].split(':')[1];
        const base64Data = request.body.image.split(',')[1];
        const model = request.body.model || 'gemini-2.0-flash';
        await assertGoogleSavedSecretAllowed(request, { mode: 'cc' });
        const { url, headers, apiName, safetySettings } = await getGoogleApiConfig(request, model);

        const body = {
            contents: [{
                role: 'user',
                parts: [
                    { text: request.body.prompt },
                    {
                        inlineData: {
                            mimeType: mimeType,
                            data: base64Data,
                        },
                    }],
            }],
            safetySettings: safetySettings,
        };

        console.debug(`${apiName} captioning request`, model, body);

        const result = await fetch(url, {
            body: JSON.stringify(body),
            method: 'POST',
            headers: headers,
        });

        if (!result.ok) {
            const error = await result.json();
            console.error(`${apiName} API returned error: ${result.status} ${result.statusText}`, error);
            return response.status(500).send({ error: true });
        }

        /** @type {any} */
        const data = await result.json();
        console.info(`${apiName} captioning response`, data);

        const candidates = data?.candidates;
        if (!candidates) {
            return response.status(500).send('No candidates found, image was most likely filtered.');
        }

        const caption = candidates[0].content.parts[0].text;
        if (!caption) {
            return response.status(500).send('No caption found');
        }

        return response.json({ caption });
    } catch (error) {
        console.error(error);
        if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) {
            return response.status(error.status).json({ error: error.message });
        }
        return response.status(500).send('Internal server error');
    }
});

router.post('/list-voices', (_, response) => {
    return response.json(languages);
});

router.post('/generate-voice', async (request, response) => {
    try {
        const text = request.body.text;
        const voice = request.body.voice ?? 'en';

        const result = await speak(text, { to: voice, forceBatch: false });
        const buffer = Array.isArray(result)
            ? Buffer.concat(result.map(x => new Uint8Array(Buffer.from(x.toString(), 'base64'))))
            : Buffer.from(result.toString(), 'base64');

        response.setHeader('Content-Type', 'audio/mpeg');
        return response.send(buffer);
    } catch (error) {
        console.error('Google Translate TTS generation failed', error);
        response.status(500).send('Internal server error');
    }
});

router.post('/list-native-voices', async (_, response) => {
    try {
        // Hardcoded Gemini native TTS voices from official documentation
        // Source: https://ai.google.dev/gemini-api/docs/speech-generation#voices
        const voices = [
            { name: 'Zephyr', voice_id: 'Zephyr', lang: 'en-US', description: 'Bright' },
            { name: 'Puck', voice_id: 'Puck', lang: 'en-US', description: 'Upbeat' },
            { name: 'Charon', voice_id: 'Charon', lang: 'en-US', description: 'Informative' },
            { name: 'Kore', voice_id: 'Kore', lang: 'en-US', description: 'Firm' },
            { name: 'Fenrir', voice_id: 'Fenrir', lang: 'en-US', description: 'Excitable' },
            { name: 'Leda', voice_id: 'Leda', lang: 'en-US', description: 'Youthful' },
            { name: 'Orus', voice_id: 'Orus', lang: 'en-US', description: 'Firm' },
            { name: 'Aoede', voice_id: 'Aoede', lang: 'en-US', description: 'Breezy' },
            { name: 'Callirhoe', voice_id: 'Callirhoe', lang: 'en-US', description: 'Easy-going' },
            { name: 'Autonoe', voice_id: 'Autonoe', lang: 'en-US', description: 'Bright' },
            { name: 'Enceladus', voice_id: 'Enceladus', lang: 'en-US', description: 'Breathy' },
            { name: 'Iapetus', voice_id: 'Iapetus', lang: 'en-US', description: 'Clear' },
            { name: 'Umbriel', voice_id: 'Umbriel', lang: 'en-US', description: 'Easy-going' },
            { name: 'Algieba', voice_id: 'Algieba', lang: 'en-US', description: 'Smooth' },
            { name: 'Despina', voice_id: 'Despina', lang: 'en-US', description: 'Smooth' },
            { name: 'Erinome', voice_id: 'Erinome', lang: 'en-US', description: 'Clear' },
            { name: 'Algenib', voice_id: 'Algenib', lang: 'en-US', description: 'Gravelly' },
            { name: 'Rasalgethi', voice_id: 'Rasalgethi', lang: 'en-US', description: 'Informative' },
            { name: 'Laomedeia', voice_id: 'Laomedeia', lang: 'en-US', description: 'Upbeat' },
            { name: 'Achernar', voice_id: 'Achernar', lang: 'en-US', description: 'Soft' },
            { name: 'Alnilam', voice_id: 'Alnilam', lang: 'en-US', description: 'Firm' },
            { name: 'Schedar', voice_id: 'Schedar', lang: 'en-US', description: 'Even' },
            { name: 'Gacrux', voice_id: 'Gacrux', lang: 'en-US', description: 'Mature' },
            { name: 'Pulcherrima', voice_id: 'Pulcherrima', lang: 'en-US', description: 'Forward' },
            { name: 'Achird', voice_id: 'Achird', lang: 'en-US', description: 'Friendly' },
            { name: 'Zubenelgenubi', voice_id: 'Zubenelgenubi', lang: 'en-US', description: 'Casual' },
            { name: 'Vindemiatrix', voice_id: 'Vindemiatrix', lang: 'en-US', description: 'Gentle' },
            { name: 'Sadachbia', voice_id: 'Sadachbia', lang: 'en-US', description: 'Lively' },
            { name: 'Sadaltager', voice_id: 'Sadaltager', lang: 'en-US', description: 'Knowledgeable' },
            { name: 'Sulafat', voice_id: 'Sulafat', lang: 'en-US', description: 'Warm' },
        ];
        return response.json({ voices });
    } catch (error) {
        console.error('Failed to return Google TTS voices:', error);
        response.sendStatus(500);
    }
});

router.post('/generate-native-tts', async (request, response) => {
    try {
        const { text, voice, model: configuredModel, api, reverse_proxy: reverseProxy, base_url: baseUrl } = request.body;
        const customRoute = reverseProxy || baseUrl;
        const model = resolveGoogleTtsModel(configuredModel, api, customRoute);
        await assertGoogleSavedSecretAllowed(request, { mode: 'tts' });
        const { url, headers, apiName, safetySettings } = await getGoogleApiConfig(request, model);

        console.debug(`${apiName} TTS request`, { model, text, voice });

        const requestBody = {
            contents: [{
                role: 'user',
                parts: [{ text: text }],
            }],
            generationConfig: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                    voiceConfig: {
                        prebuiltVoiceConfig: {
                            voiceName: voice,
                        },
                    },
                },
            },
            // Use Google's defaults for direct speech requests; leave custom routes unchanged.
            ...(!isGeminiDeveloperTts(api, customRoute) ? { safetySettings } : {}),
        };

        const result = await fetch(url, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify(requestBody),
        });

        if (!result.ok) {
            const errorText = await result.text();
            console.error(`${apiName} TTS API error: ${result.status} ${result.statusText}`, errorText);
            let errorMessage = 'TTS generation failed.';
            try {
                errorMessage = JSON.parse(errorText).error?.message || errorMessage;
            } catch {
                // Non-JSON error body from upstream or proxy
            }
            return response.status(result.status).json({ error: errorMessage });
        }

        /** @type {any} */
        const data = await result.json();
        const audioPart = data?.candidates?.[0]?.content?.parts?.[0];
        const audioData = audioPart?.inlineData?.data;
        const mimeType = audioPart?.inlineData?.mimeType;

        if (!audioData) {
            return response.status(500).json({ error: 'No audio data found in response' });
        }

        const audioBuffer = Buffer.from(audioData, 'base64');

        //If the audio is raw PCM, wrap it in a WAV header and send it.
        if (mimeType && mimeType.toLowerCase().includes('audio/l16')) {
            const rateMatch = mimeType.match(/rate=(\d+)/);
            const sampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;
            const pcmData = audioBuffer;

            // Create a complete, playable WAV file buffer.
            const wavBuffer = createCompleteWavFile(pcmData, sampleRate);

            // Send the WAV file directly to the browser. This is much faster.
            response.setHeader('Content-Type', 'audio/wav');
            return response.send(wavBuffer);
        }

        // Fallback for any other audio format Google might send in the future.
        response.setHeader('Content-Type', mimeType || 'application/octet-stream');
        response.send(audioBuffer);
    } catch (error) {
        console.error('Google TTS generation failed:', error);
        if (!response.headersSent) {
            const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
                ? error.status
                : 500;
            const message = status < 500 && error?.message
                ? error.message
                : 'Internal server error during TTS generation';
            return response.status(status).json({ error: message });
        }
        return response.end();
    }
});

router.post('/generate-image', async (req, res) => {
    const imageRequest = normalizeGoogleMediaRequest(req);
    try {
        await assertGoogleSavedSecretAllowed(imageRequest, { mode: 'media' });
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError || (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600)) {
            return res.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error('Google image generation guard failed:', error);
        return res.sendStatus(500);
    }
    return runLukerDispatch(imageRequest, res, {
        endpoint: 'sd/google',
        select: () => dispatchSdGoogleImage,
    });
});

router.post('/generate-video', async (request, response) => {
    const controller = new AbortController();
    const onResponseClose = () => {
        if (!response.writableEnded) {
            controller.abort();
        }
    };
    response.on('close', onResponseClose);

    try {
        const videoRequest = normalizeGoogleMediaRequest(request);
        let proxyAgent;
        try {
            proxyAgent = createRequestProxyAgent(videoRequest.body?.network_proxy);
        } catch (proxyErr) {
            throw Object.assign(new Error(proxyErr?.message || 'Invalid network proxy URL.'), { status: 400 });
        }
        const proxyFetch = createProxyBoundFetch(fetch, proxyAgent);
        const model = request.body.model || 'veo-3.1-generate-preview';
        await assertGoogleSavedSecretAllowed(videoRequest, { mode: 'media' });
        const { url, headers, apiName, baseUrl } = await getGoogleApiConfig(
            videoRequest,
            model,
            'predictLongRunning',
            { signal: controller.signal, fetchFn: proxyFetch },
        );
        const useVertexAi = request.body.api === 'vertexai';

        const isVeo3 = /veo-3/.test(model);
        const lowerBound = isVeo3 ? 4 : 5;
        const upperBound = isVeo3 ? 8 : 8;

        const requestBody = {
            instances: [{
                prompt: String(request.body.prompt || ''),
            }],
            parameters: {
                negativePrompt: String(request.body.negative_prompt || ''),
                durationSeconds: lodash.clamp(Number(request.body.seconds || 6), lowerBound, upperBound),
                aspectRatio: String(request.body.aspect_ratio || '16:9'),
                personGeneration: 'allow_all',
                seed: isVeo3 ? Number(request.body.seed ?? Math.floor(Math.random() * 1000000)) : undefined,
            },
        };

        console.debug(`${apiName} video generation request:`, model, requestBody);
        const videoJobResponse = await proxyFetch(url, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify(requestBody),
            signal: controller.signal,
        });

        if (!videoJobResponse.ok) {
            const errorText = await videoJobResponse.text();
            console.warn(`${apiName} video generation error: ${videoJobResponse.status} ${videoJobResponse.statusText}`, errorText);
            return response.status(500).send('Video generation request failed');
        }

        /** @type {any} */
        const videoJobData = await videoJobResponse.json();
        const videoJobName = videoJobData?.name;

        if (!videoJobName) {
            console.warn(`${apiName} video generation error: No job name found in response`);
            return response.status(500).send('No video job name found in response');
        }

        console.debug(`${apiName} video job name:`, videoJobName);

        let attempt = 0;
        while (true) {
            await abortableDelay(5000, controller.signal);
            attempt += 1;

            if (useVertexAi) {
                const { url: pollUrl, headers: pollHeaders } = await getGoogleApiConfig(
                    videoRequest,
                    model,
                    'fetchPredictOperation',
                    { signal: controller.signal, fetchFn: proxyFetch },
                );

                const pollResponse = await proxyFetch(pollUrl, {
                    method: 'POST',
                    headers: pollHeaders,
                    body: JSON.stringify({ operationName: videoJobName }),
                    signal: controller.signal,
                });

                if (!pollResponse.ok) {
                    const errorText = await pollResponse.text();
                    console.warn(`${apiName} video job status error: ${pollResponse.status} ${pollResponse.statusText}`, errorText);
                    return response.status(500).send('Video job status request failed');
                }

                /** @type {any} */
                const pollData = await pollResponse.json();
                const jobDone = pollData?.done;
                console.debug(`${apiName} video job status attempt ${attempt}: ${jobDone ? 'done' : 'running'}`);

                if (pollData?.error) {
                    console.warn(`${apiName} video generation error:`, pollData.error);
                    return response.status(500).send(pollData.error?.message || 'Video generation failed');
                }

                if (jobDone) {
                    const videoData = pollData?.response?.videos?.[0]?.bytesBase64Encoded;
                    if (!videoData) {
                        const pollDataLog = util.inspect(pollData, { depth: 5, colors: true, maxStringLength: 500 });
                        console.warn(`${apiName} video generation error: No video data found in response`, pollDataLog);
                        return response.status(500).send('No video data found in response');
                    }

                    return response.send({ video: videoData });
                }
            } else {
                const pollUrl = urlJoin(baseUrl, videoJobName);
                const pollResponse = await proxyFetch(pollUrl, {
                    method: 'GET',
                    headers: headers,
                    signal: controller.signal,
                });

                if (!pollResponse.ok) {
                    const errorText = await pollResponse.text();
                    console.warn(`${apiName} video job status error: ${pollResponse.status} ${pollResponse.statusText}`, errorText);
                    return response.status(500).send('Video job status request failed');
                }

                /** @type {any} */
                const pollData = await pollResponse.json();
                const jobDone = pollData?.done;
                console.debug(`${apiName} video job status attempt ${attempt}: ${jobDone ? 'done' : 'running'}`);

                if (pollData?.error) {
                    console.warn(`${apiName} video generation error:`, pollData.error);
                    return response.status(500).send(pollData.error?.message || 'Video generation failed');
                }

                if (jobDone) {
                    const videoUri = pollData?.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
                    console.debug(`${apiName} video URI:`, videoUri);

                    if (!videoUri) {
                        const pollDataLog = util.inspect(pollData, { depth: 5, colors: true, maxStringLength: 500 });
                        console.warn(`${apiName} video generation error: No video URI found in response`, pollDataLog);
                        return response.status(500).send('No video URI found in response');
                    }

                    const videoResponse = await fetchGeneratedMediaResponse(videoUri, url, null, {
                        fetchFn: proxyFetch,
                        sameHostHeaders: headers,
                        signal: controller.signal,
                        networkProxy: videoRequest.body?.network_proxy,
                    });

                    if (!videoResponse.ok) {
                        console.warn(`${apiName} video fetch error: ${videoResponse.status} ${videoResponse.statusText}`);
                        return response.status(500).send('Video fetch request failed');
                    }

                    const videoData = await videoResponse.arrayBuffer();
                    const videoBase64 = Buffer.from(videoData).toString('base64');

                    return response.send({ video: videoBase64 });
                }
            }
        }
    } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) {
            if (!response.writableEnded && !response.destroyed) {
                response.status(499).end();
            }
            return;
        }
        console.error('Google Video generation failed:', error);
        if (error instanceof ProbeError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) {
            return response.status(error.status).json({ error: error.message });
        }
        return response.sendStatus(500);
    } finally {
        response.off('close', onResponseClose);
    }
});
