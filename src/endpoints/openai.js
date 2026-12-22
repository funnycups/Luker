import fs from 'node:fs';
import { Buffer } from 'node:buffer';

import fetch from 'node-fetch';
import FormData from 'form-data';
import express from 'express';

import { CustomAuthError, redactCustomKey, resolveCustomAuth } from '../custom-auth.js';
import { getConfigValue, mergeObjectWithYaml, excludeKeysByYaml, trimV1, isValidHostLabel } from '../util.js';
import { redactError, redactText, sanitizeUrl } from '../util/redact.js';
import { setAdditionalHeadersByType } from '../additional-headers.js';
import { SECRET_KEYS, SecretResolutionError, parseRequestedSecretId, requireRequestSecret, resolveRequestSecret } from './secrets.js';
import { NANOGPT_HOST } from '../nanogpt-host.js';
import { AIMLAPI_HEADERS, OPENROUTER_HEADERS, SILICONFLOW_ENDPOINT, ZAI_ENDPOINT, POLLINATIONS_ENDPOINT } from '../constants.js';
import { assertHttpUpstreamUrl, isInvalidUrlError, resolveEndpointMode, resolveUpstreamEndpoint } from '../util/upstream-endpoint.js';
import { buildValidatedSubdomainUrl } from '../util/base-url.js';
import {
    ProbeError,
    abortableDelay,
    assertSavedSecretAllowedForUrl,
    isAbortError,
    resolveAlternateTargetUrl,
} from './backends/model-list-probe-utils.js';
import { runLukerDispatch } from '../luker-dispatch/runner.js';
import { dispatchSdOpenaiImage } from '../luker-dispatch/providers/sd/openai-image.js';
import { resolveSdSecret } from '../luker-dispatch/providers/sd/sd-auth.js';

export const router = express.Router();

const CLOUD_CAPTION_APIS = {
    openai: {
        source: 'openai',
        secretKey: SECRET_KEYS.OPENAI,
        officialOrigin: 'https://api.openai.com',
        getDefaultUrl: () => 'https://api.openai.com/v1',
    },
    xai: {
        source: 'xai',
        secretKey: SECRET_KEYS.XAI,
        officialOrigin: 'https://api.x.ai',
        getDefaultUrl: () => 'https://api.x.ai/v1',
    },
    mistral: {
        source: 'mistralai',
        secretKey: SECRET_KEYS.MISTRALAI,
        officialOrigin: 'https://api.mistral.ai',
        getDefaultUrl: () => 'https://api.mistral.ai/v1',
    },
    moonshot: {
        source: 'moonshot',
        secretKey: SECRET_KEYS.MOONSHOT,
        officialOrigin: 'https://api.moonshot.ai',
        getDefaultUrl: () => 'https://api.moonshot.ai/v1',
    },
    zai: {
        source: 'zai',
        secretKey: SECRET_KEYS.ZAI,
        officialOrigin: ['https://api.z.ai', 'https://open.bigmodel.cn'],
        getDefaultUrl: (body) => body?.zai_endpoint === ZAI_ENDPOINT.CODING
            ? 'https://api.z.ai/api/coding/paas/v4'
            : 'https://api.z.ai/api/paas/v4',
    },
    openrouter: {
        source: 'openrouter',
        secretKey: SECRET_KEYS.OPENROUTER,
        officialOrigin: 'https://openrouter.ai',
        getDefaultUrl: () => 'https://openrouter.ai/api/v1',
        extraHeaders: OPENROUTER_HEADERS,
    },
    aimlapi: {
        source: 'aimlapi',
        secretKey: SECRET_KEYS.AIMLAPI,
        officialOrigin: 'https://api.aimlapi.com',
        getDefaultUrl: () => 'https://api.aimlapi.com/v1',
        extraHeaders: AIMLAPI_HEADERS,
    },
    groq: {
        source: 'groq',
        secretKey: SECRET_KEYS.GROQ,
        officialOrigin: 'https://api.groq.com',
        getDefaultUrl: () => 'https://api.groq.com/openai/v1',
    },
    cohere: {
        source: 'cohere',
        secretKey: SECRET_KEYS.COHERE,
        officialOrigin: ['https://api.cohere.ai', 'https://api.cohere.com'],
        getDefaultUrl: () => 'https://api.cohere.ai/v2',
        endpointSuffix: '/chat',
    },
    pollinations: {
        source: 'pollinations',
        secretKey: SECRET_KEYS.POLLINATIONS,
        officialOrigin: 'https://gen.pollinations.ai',
        getDefaultUrl: (body) => body?.pollinations_endpoint === POLLINATIONS_ENDPOINT.ANONYMOUS
            ? 'https://text.pollinations.ai/v1'
            : 'https://gen.pollinations.ai/v1',
    },
    nanogpt: {
        source: 'nanogpt',
        secretKey: SECRET_KEYS.NANOGPT,
        officialOrigin: ['https://nano-gpt.com', 'https://api.nano-gpt.com'],
        getDefaultUrl: () => `${NANOGPT_HOST}/api/v1`,
    },
    chutes: {
        source: 'chutes',
        secretKey: SECRET_KEYS.CHUTES,
        officialOrigin: ['https://llm.chutes.ai', 'https://api.chutes.ai'],
        getDefaultUrl: () => 'https://llm.chutes.ai/v1',
    },
    electronhub: {
        source: 'electronhub',
        secretKey: SECRET_KEYS.ELECTRONHUB,
        officialOrigin: 'https://api.electronhub.ai',
        getDefaultUrl: () => 'https://api.electronhub.ai/v1',
    },
    workers_ai: {
        source: 'workers_ai',
        secretKey: SECRET_KEYS.WORKERS_AI,
        officialOrigin: 'https://api.cloudflare.com',
        getDefaultUrl: (body) => {
            const accountId = String(body?.workers_ai_account_id || '').trim();
            return accountId
                ? `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1`
                : '';
        },
    },
};

const DIRECT_CAPTION_SECRET_KEYS = Object.freeze({
    custom: SECRET_KEYS.CUSTOM,
    ooba: SECRET_KEYS.OOBA,
    koboldcpp: SECRET_KEYS.KOBOLDCPP,
    llamacpp: SECRET_KEYS.LLAMACPP,
    vllm: SECRET_KEYS.VLLM,
});

function cleanupUploadedFile(file) {
    if (!file?.path) return;
    try {
        fs.unlinkSync(file.path);
    } catch { /* best-effort temp file cleanup */ }
}

router.post('/caption-image', async (request, response) => {
    try {
        const customAuth = request.body.api === 'custom' ? resolveCustomAuth(request.user.directories, request.body, request.body.server_url) : undefined;
        let key = '';
        let headers = {};
        let bodyParams = {};
        let endpoint = null;
        let apiUrl = '';
        const api = request.body.api;
        const cloudConfig = Object.hasOwn(CLOUD_CAPTION_APIS, api) ? CLOUD_CAPTION_APIS[api] : null;

        if (cloudConfig) {
            const { mode, hasCustomUrl } = resolveEndpointMode(request.body);
            if (api === 'workers_ai' && !hasCustomUrl && !String(request.body.workers_ai_account_id || '').trim()) {
                return response.status(400).send({ error: 'Cloudflare Workers AI Account ID is required' });
            }
            const defaultUrl = cloudConfig.getDefaultUrl(request.body);
            const isAnonymousPollinations = api === 'pollinations'
                && mode === 'official'
                && request.body.pollinations_endpoint === POLLINATIONS_ENDPOINT.ANONYMOUS;
            const savedSecret = mode === 'reverse_proxy'
                ? ''
                : (isAnonymousPollinations ? 'anonymous' : resolveRequestSecret(request, cloudConfig.secretKey));
            try {
                endpoint = resolveUpstreamEndpoint({
                    source: cloudConfig.source,
                    body: request.body,
                    defaultUrl,
                    readSecret: () => savedSecret,
                });
                assertHttpUpstreamUrl(endpoint.url, 'upstream URL');
            } catch (error) {
                if (isInvalidUrlError(error)) {
                    return response.status(400).send({ error: 'invalid_url', message: error.message });
                }
                throw error;
            }
            key = endpoint.apiKey;
            const endpointSuffix = cloudConfig.endpointSuffix || '/chat/completions';
            apiUrl = `${endpoint.url}${endpointSuffix}`;
            if (cloudConfig.extraHeaders) {
                Object.assign(headers, cloudConfig.extraHeaders);
            }
            if (endpoint.mode === 'base_url' && key) {
                await assertSavedSecretAllowedForUrl(request, {
                    targetUrl: endpoint.rawUrl || endpoint.url,
                    alternateTargetUrl: resolveAlternateTargetUrl(endpoint.rawUrl, endpoint.url),
                    officialOrigin: cloudConfig.officialOrigin,
                    mode: 'cc',
                });
            }
        }

        const directSecretKey = Object.hasOwn(DIRECT_CAPTION_SECRET_KEYS, api) ? DIRECT_CAPTION_SECRET_KEYS[api] : null;
        if (directSecretKey) {
            if (api === 'custom' && customAuth) {
                key = customAuth.key;
            } else {
                key = resolveRequestSecret(request, directSecretKey);
            }
        }

        if (api === 'custom') {
            mergeObjectWithYaml(bodyParams, request.body.custom_include_body);
            mergeObjectWithYaml(headers, request.body.custom_include_headers);
        }

        if (api === 'ooba') {
            bodyParams.temperature = 0.1;
        }

        if (api === 'zai') {
            bodyParams.max_tokens = 4096; // default is 1024
        }

        if (api === 'pollinations') {
            bodyParams.seed = Math.floor(Math.random() * Math.pow(2, 32));
        }

        const noKeyTypes = ['custom', 'ooba', 'koboldcpp', 'vllm', 'llamacpp'];
        if (!key && !endpoint?.hasCustomUrl && !noKeyTypes.includes(request.body.api)) {
            console.warn('No key found for API', request.body.api);
            return response.sendStatus(400);
        }

        const body = {
            model: request.body.model,
            messages: [
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: request.body.prompt },
                        { type: 'image_url', image_url: { 'url': request.body.image } },
                    ],
                },
            ],
            ...bodyParams,
        };

        const captionSystemPrompt = getConfigValue('openai.captionSystemPrompt');
        if (captionSystemPrompt) {
            body.messages.unshift({
                role: 'system',
                content: captionSystemPrompt,
            });
        }

        if (request.body.api === 'custom') {
            excludeKeysByYaml(body, request.body.custom_exclude_body);
        }

        if (request.body.api === 'custom') {
            apiUrl = `${customAuth?.endpoint ?? request.body.server_url}/chat/completions`;
        }

        if (request.body.api === 'groq') {
            if (body.messages?.[0]?.role === 'system') {
                body.messages[0].role = 'user';
            }
        }

        // Convert video data URLs to video_url parts for OpenAI-compatible captioning endpoints
        if (/^data:video\/[a-z0-9.+-]+;base64,/i.test(String(request.body.image || ''))) {
            const message = body.messages.find(msg => Array.isArray(msg.content));
            if (message) {
                const imgContent = message.content.find(c => c.type === 'image_url');
                if (imgContent) {
                    imgContent.type = 'video_url';
                    imgContent.video_url = imgContent.image_url;
                    delete imgContent.image_url;
                }
            }
        }

        if (['koboldcpp', 'vllm', 'llamacpp', 'ooba'].includes(request.body.api)) {
            apiUrl = `${trimV1(request.body.server_url)}/v1/chat/completions`;
        }

        // The key for the selected API is set above; only add request overrides and client name headers here.
        setAdditionalHeadersByType(headers, null, apiUrl, request.user.directories, null);

        if (!customAuth && (request.body.api === 'custom' || ['koboldcpp', 'vllm', 'llamacpp', 'ooba'].includes(request.body.api)) && (key || headers.Authorization)) {
            const rawServerUrl = String(request.body.server_url || '').trim();
            await assertSavedSecretAllowedForUrl(request, {
                targetUrl: rawServerUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(rawServerUrl, apiUrl),
                officialOrigin: '',
                mode: 'cc',
            });
        }
        console.debug('Multimodal captioning request', redactCustomKey(customAuth, body));

        const requestHeaders = {
            'Content-Type': 'application/json',
            ...(customAuth
                ? customAuth.headers
                : (key ? { Authorization: `Bearer ${key}` } : {})),
            ...headers,
        };

        const result = await fetch(apiUrl, {
            method: 'POST',
            headers: requestHeaders,
            body: JSON.stringify(body),
            redirect: customAuth?.redirect,
        });

        if (!result.ok) {
            const text = await result.text();
            console.warn('Multimodal captioning request failed', result.statusText, redactCustomKey(customAuth, text));
            return response.status(500).send(redactCustomKey(customAuth, text));
        }

        /** @type {any} */
        const data = await result.json();
        console.info('Multimodal captioning response', redactCustomKey(customAuth, data));
        const caption = data?.choices?.[0]?.message?.content ?? data?.message?.content?.[0]?.text;

        if (!caption) {
            return response.status(500).send('No caption found');
        }

        return response.json({ caption });
    } catch (error) {
        if (error instanceof CustomAuthError) {
            return response.status(400).json({ error: { message: error.message, code: error.code } });
        }
        if (error instanceof ProbeError) {
            return response.status(error.status).json({ error: error.code, message: error.message });
        }
        if (error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: error.message });
        }
        console.error(error);
        response.status(500).send('Internal server error');
    }
});

router.post('/generate-voice', requireRequestSecret(SECRET_KEYS.OPENAI), async (request, response) => {
    try {
        const key = request.resolvedSecret;

        const requestBody = {
            input: request.body.text,
            response_format: 'mp3',
            voice: request.body.voice ?? 'alloy',
            speed: request.body.speed ?? 1,
            model: request.body.model ?? 'tts-1',
        };

        if (request.body.instructions) {
            requestBody.instructions = request.body.instructions;
        }

        console.debug('OpenAI TTS request', requestBody);

        const result = await fetch('https://api.openai.com/v1/audio/speech', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${key}`,
            },
            body: JSON.stringify(requestBody),
        });

        if (!result.ok) {
            const text = await result.text();
            console.warn('OpenAI request failed', result.statusText, text);
            return response.status(500).send(text);
        }

        const buffer = await result.arrayBuffer();
        response.setHeader('Content-Type', 'audio/mpeg');
        return response.send(Buffer.from(buffer));
    } catch (error) {
        console.error('OpenAI TTS generation failed', error);
        response.status(500).send('Internal server error');
    }
});

// ElectronHub TTS proxy
router.post('/electronhub/generate-voice', requireRequestSecret(SECRET_KEYS.ELECTRONHUB), async (request, response) => {
    try {
        const key = request.resolvedSecret;

        const requestBody = {
            input: request.body.input,
            voice: request.body.voice,
            speed: request.body.speed ?? 1,
            temperature: request.body.temperature ?? undefined,
            model: request.body.model || 'tts-1',
            response_format: 'mp3',
        };

        // Optional provider-specific params
        if (request.body.instructions) requestBody.instructions = request.body.instructions;
        if (request.body.speaker_transcript) requestBody.speaker_transcript = request.body.speaker_transcript;
        if (Number.isFinite(request.body.cfg_scale)) requestBody.cfg_scale = Number(request.body.cfg_scale);
        if (Number.isFinite(request.body.cfg_filter_top_k)) requestBody.cfg_filter_top_k = Number(request.body.cfg_filter_top_k);
        if (Number.isFinite(request.body.speech_rate)) requestBody.speech_rate = Number(request.body.speech_rate);
        if (Number.isFinite(request.body.pitch_adjustment)) requestBody.pitch_adjustment = Number(request.body.pitch_adjustment);
        if (request.body.emotional_style) requestBody.emotional_style = request.body.emotional_style;

        // Handle dynamic parameters sent from the frontend
        const knownParams = new Set(Object.keys(requestBody));
        for (const key in request.body) {
            if (!knownParams.has(key) && request.body[key] !== undefined) {
                requestBody[key] = request.body[key];
            }
        }

        // Clean undefineds
        Object.keys(requestBody).forEach(k => requestBody[k] === undefined && delete requestBody[k]);

        console.debug('ElectronHub TTS request', requestBody);

        const result = await fetch('https://api.electronhub.ai/v1/audio/speech', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${key}`,
            },
            body: JSON.stringify(requestBody),
        });

        if (!result.ok) {
            const text = await result.text();
            console.warn('ElectronHub TTS request failed', result.statusText, text);
            return response.status(500).send(text);
        }

        const contentType = result.headers.get('content-type') || 'audio/mpeg';
        const buffer = await result.arrayBuffer();
        response.setHeader('Content-Type', contentType);
        return response.send(Buffer.from(buffer));
    } catch (error) {
        console.error('ElectronHub TTS generation failed', error);
        response.status(500).send('Internal server error');
    }
});

// ElectronHub model list
router.post('/electronhub/models', requireRequestSecret(SECRET_KEYS.ELECTRONHUB), async (request, response) => {
    try {
        const key = request.resolvedSecret;

        const result = await fetch('https://api.electronhub.ai/v1/models', {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${key}`,
            },
        });

        if (!result.ok) {
            const text = await result.text();
            console.warn('ElectronHub models request failed', result.statusText, text);
            return response.status(500).send(text);
        }
        /** @type {any} */
        const data = await result.json();
        const models = data && Array.isArray(data.data) ? data.data : [];
        return response.json(models);
    } catch (error) {
        console.error('ElectronHub models fetch failed', error);
        response.status(500).send('Internal server error');
    }
});

// Chutes TTS
router.post('/chutes/generate-voice', requireRequestSecret(SECRET_KEYS.CHUTES), async (request, response) => {
    try {
        const key = request.resolvedSecret;

        const requestBody = {
            text: request.body.input,
            voice: request.body.voice || 'af_heart',
            speed: request.body.speed || 1,
        };

        console.debug('Chutes TTS request', requestBody);

        const result = await fetch('https://chutes-kokoro.chutes.ai/speak', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${key}`,
            },
            body: JSON.stringify(requestBody),
        });

        if (!result.ok) {
            const text = await result.text();
            console.warn('Chutes TTS request failed', result.statusText, text);
            return response.status(500).send(text);
        }

        const contentType = result.headers.get('content-type') || 'audio/mpeg';
        const buffer = await result.arrayBuffer();
        response.setHeader('Content-Type', contentType);
        return response.send(Buffer.from(buffer));
    } catch (error) {
        console.error('Chutes TTS generation failed', error);
        response.status(500).send('Internal server error');
    }
});

router.post('/chutes/models/embedding', requireRequestSecret(SECRET_KEYS.CHUTES), async (request, response) => {
    try {
        const key = request.resolvedSecret;

        const result = await fetch('https://api.chutes.ai/chutes/?template=embedding&include_public=true&limit=999', {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${key}`,
            },
        });

        if (!result.ok) {
            const text = await result.text();
            console.warn('Chutes embedding models request failed', result.statusText, text);
            return response.status(500).send(text);
        }

        /** @type {any} */
        const data = await result.json();

        if (!Array.isArray(data?.items)) {
            console.warn('Chutes embedding models response invalid', data);
            return response.sendStatus(500);
        }
        return response.json(data.items);
    } catch (error) {
        console.error('Chutes embedding models fetch failed', error);
        response.sendStatus(500);
    }
});

router.post('/nanogpt/models/embedding', requireRequestSecret(SECRET_KEYS.NANOGPT), async (request, response) => {
    try {
        const key = request.resolvedSecret;

        const result = await fetch(`${NANOGPT_HOST}/api/v1/embedding-models`, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${key}`,
                'Accept-Encoding': 'identity',
            },
        });

        if (!result.ok) {
            const text = await result.text();
            console.warn('NanoGPT embedding models request failed', result.statusText, text);
            return response.status(500).send(text);
        }

        /** @type {any} */
        const data = await result.json();

        if (!Array.isArray(data?.data)) {
            console.warn('NanoGPT embedding models response invalid', data);
            return response.sendStatus(500);
        }
        return response.json(data.data);
    } catch (error) {
        console.error('NanoGPT embedding models fetch failed', error);
        response.sendStatus(500);
    }
});

router.post('/siliconflow/models/embedding', requireRequestSecret(SECRET_KEYS.SILICONFLOW), async (request, response) => {
    try {
        const key = request.resolvedSecret;

        const apiUrl = request.body.siliconflow_endpoint === SILICONFLOW_ENDPOINT.CN
            ? 'https://api.siliconflow.cn/v1/models?type=text&sub_type=embedding'
            : 'https://api.siliconflow.com/v1/models?type=text&sub_type=embedding';

        const result = await fetch(apiUrl, {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${key}`,
            },
        });

        if (!result.ok) {
            const text = await result.text();
            console.warn('SiliconFlow embedding models request failed', result.statusText, text);
            return response.status(500).send(text);
        }

        /** @type {any} */
        const data = await result.json();

        if (!Array.isArray(data?.data)) {
            console.warn('SiliconFlow embedding models response invalid', data);
            return response.sendStatus(500);
        }

        return response.json(data.data);
    } catch (error) {
        console.error('SiliconFlow embedding models fetch failed', error);
        response.sendStatus(500);
    }
});

router.post('/workers-ai/models/embedding', requireRequestSecret(SECRET_KEYS.WORKERS_AI), async (request, response) => {
    try {
        const key = request.resolvedSecret;

        const accountId = String(request.body.workers_ai_account_id || '').trim();
        if (!accountId) {
            console.warn('No Workers AI account ID found');
            return response.sendStatus(400);
        }

        const apiUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/models/search?task=Text+Embeddings&per_page=100`;
        const result = await fetch(apiUrl, {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${key}`,
            },
        });

        if (!result.ok) {
            const text = await result.text();
            console.warn('Workers AI embedding models request failed', result.statusText, text);
            return response.status(500).send(text);
        }

        /** @type {any} */
        const data = await result.json();

        if (!Array.isArray(data?.result)) {
            console.warn('Workers AI embedding models response invalid', data);
            return response.sendStatus(500);
        }

        return response.json(data.result.map(m => ({ ...m, id: m.name })));
    } catch (error) {
        console.error('Workers AI embedding models fetch failed', error);
        response.sendStatus(500);
    }
});

router.post('/generate-image', async (request, response) => {
    try {
        if (!String(request.body?.reverse_proxy || '').trim()) {
            const rawUrl = String(request.body?.api_url || '').trim()
                || String(request.body?.base_url || '').trim();
            if (rawUrl) {
                const key = resolveSdSecret(
                    { body: request.body, user: request.user },
                    parseRequestedSecretId(request)
                        ? [SECRET_KEYS.OPENAI, SECRET_KEYS.OPENAI_RESPONSES]
                        : [SECRET_KEYS.OPENAI],
                    { allowEmpty: true },
                );
                if (key) {
                    await assertSavedSecretAllowedForUrl(request, {
                        targetUrl: rawUrl,
                        officialOrigin: 'https://api.openai.com',
                        mode: 'media',
                    });
                }
            }
        }
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error('OpenAI image secret URL guard failed:', redactError(error));
        return response.sendStatus(500);
    }
    return runLukerDispatch(request, response, {
        endpoint: 'sd/openai',
        select: () => dispatchSdOpenaiImage,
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
        const hasReverseProxy = Boolean(String(request.body?.reverse_proxy || '').trim());
        const hasBaseUrl = Boolean(String(request.body?.base_url || '').trim());
        const rawApiUrl = String(request.body?.api_url || '').trim();
        const normalizedBody = (!hasReverseProxy && !hasBaseUrl && rawApiUrl)
            ? { ...request.body, base_url: rawApiUrl }
            : (request.body || {});
        let endpoint;
        try {
            endpoint = resolveUpstreamEndpoint({
                source: 'openai',
                body: normalizedBody,
                defaultUrl: 'https://api.openai.com/v1',
                readSecret: () => resolveSdSecret(
                    { body: normalizedBody, user: request.user },
                    parseRequestedSecretId({ body: normalizedBody })
                        ? [SECRET_KEYS.OPENAI, SECRET_KEYS.OPENAI_RESPONSES]
                        : [SECRET_KEYS.OPENAI],
                    { allowEmpty: true },
                ),
            });
            assertHttpUpstreamUrl(endpoint.url, 'upstream URL');
        } catch (error) {
            if (isInvalidUrlError(error)) {
                return response.status(400).json({ error: 'invalid_url', message: error.message });
            }
            throw error;
        }

        const key = endpoint.apiKey;
        if (endpoint.mode === 'official' && !key) {
            return response.status(400).json({ error: 'No API key configured.' });
        }
        if (endpoint.mode === 'base_url' && key) {
            await assertSavedSecretAllowedForUrl(request, {
                targetUrl: endpoint.rawUrl || endpoint.url,
                alternateTargetUrl: resolveAlternateTargetUrl(endpoint.rawUrl, endpoint.url),
                officialOrigin: 'https://api.openai.com',
                mode: 'media',
            });
        }
        const videosBaseUrl = `${endpoint.url.replace(/\/+$/, '')}/videos`;
        const authHeaders = key ? { 'Authorization': `Bearer ${key}` } : {};

        console.debug('OpenAI video generation request', request.body);

        const videoJobResponse = await fetch(videosBaseUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...authHeaders,
            },
            body: JSON.stringify({
                prompt: request.body.prompt,
                model: request.body.model || 'sora-2',
                size: request.body.size || '720x1280',
                seconds: request.body.seconds || '8',
            }),
            signal: controller.signal,
        });

        if (!videoJobResponse.ok) {
            const text = await videoJobResponse.text();
            console.warn('OpenAI video generation request failed', videoJobResponse.statusText, text);
            return response.status(500).send(text);
        }

        /** @type {any} */
        const videoJob = await videoJobResponse.json();

        if (!videoJob || !videoJob.id) {
            console.warn('OpenAI video generation returned no job ID', videoJob);
            return response.status(500).send('No video job ID returned');
        }

        // Poll until upstream reaches a terminal state or the caller disconnects.
        let attempt = 0;
        while (true) {
            await abortableDelay(5000, controller.signal);
            attempt += 1;
            console.debug(`Polling OpenAI video job ${videoJob.id}, attempt ${attempt}`);

            const pollResponse = await fetch(`${videosBaseUrl}/${encodeURIComponent(videoJob.id)}`, {
                method: 'GET',
                headers: {
                    ...authHeaders,
                },
                signal: controller.signal,
            });

            if (!pollResponse.ok) {
                const text = await pollResponse.text();
                console.warn('OpenAI video job polling failed', pollResponse.statusText, text);
                return response.status(500).send(text);
            }

            /** @type {any} */
            const pollResult = await pollResponse.json();
            console.debug(`OpenAI video job status: ${pollResult.status}, progress: ${pollResult.progress}`);

            if (pollResult.status === 'failed' || pollResult.status === 'cancelled') {
                console.warn('OpenAI video generation failed', pollResult);
                return response.status(500).send('Video generation failed');
            }

            if (pollResult.status === 'completed') {
                const contentResponse = await fetch(`${videosBaseUrl}/${encodeURIComponent(videoJob.id)}/content`, {
                    method: 'GET',
                    headers: {
                        ...authHeaders,
                    },
                    signal: controller.signal,
                });

                if (!contentResponse.ok) {
                    const text = await contentResponse.text();
                    console.warn('OpenAI video content fetch failed', contentResponse.statusText, text);
                    return response.status(500).send(text);
                }

                const contentBuffer = await contentResponse.arrayBuffer();
                return response.send({ format: 'mp4', data: Buffer.from(contentBuffer).toString('base64') });
            }
        }
    } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) {
            if (!response.writableEnded && !response.destroyed) {
                response.status(499).end();
            }
            return;
        }
        if (error instanceof ProbeError) {
            return response.status(error.status).json({ error: error.code, message: error.message });
        }
        if (error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: error.message });
        }
        console.error('OpenAI video generation failed', error);
        response.status(500).send('Internal server error');
    } finally {
        response.off('close', onResponseClose);
    }
});

const custom = express.Router();

function buildOpenAiCompatibleTtsRequestBody(body) {
    return {
        input: body.input ?? '',
        response_format: body.response_format ?? 'mp3',
        voice: body.voice ?? 'alloy',
        speed: body.speed ?? 1,
        model: body.model ?? 'tts-1',
    };
}

async function readResponseTextSafely(result, context) {
    try {
        return await result.text();
    } catch (error) {
        console.error(`${context}: Failed to read response body`, error);
        return '';
    }
}

custom.post('/generate-voice', async (request, response) => {
    const { provider_endpoint } = request.body;
    const requestBody = buildOpenAiCompatibleTtsRequestBody(request.body);

    try {
        const key = resolveRequestSecret(request, SECRET_KEYS.CUSTOM_OPENAI_TTS, { required: false });

        if (!provider_endpoint) {
            console.warn('No OpenAI-compatible TTS provider endpoint provided');
            return response.sendStatus(400);
        }

        if (key) {
            await assertSavedSecretAllowedForUrl(request, {
                targetUrl: provider_endpoint,
                officialOrigin: '',
                mode: 'tts',
            });
        }

        const safeEndpoint = sanitizeUrl(provider_endpoint);
        console.debug('OpenAI-compatible TTS request', {
            provider_endpoint: safeEndpoint,
            requestBody,
        });

        const result = await fetch(provider_endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${key ?? ''}`,
            },
            body: JSON.stringify(requestBody),
            redirect: 'manual',
        });

        if (result.status >= 300 && result.status < 400) {
            const location = result.headers.get('location');
            const safeLocation = location ? sanitizeUrl(location) : location;
            console.warn('OpenAI-compatible TTS provider returned redirect', {
                provider_endpoint: safeEndpoint,
                location: safeLocation,
                status: result.status,
                statusText: result.statusText,
                requestBody,
            });

            const redirectMessage = safeLocation
                ? `TTS provider returned redirect ${result.status} to ${safeLocation}. Use the final /audio/speech endpoint URL.`
                : `TTS provider returned redirect ${result.status}. Use the final /audio/speech endpoint URL.`;
            return response.status(502).send(redirectMessage);
        }

        if (!result.ok) {
            const text = redactText(await readResponseTextSafely(result, 'OpenAI-compatible TTS'));
            console.warn('OpenAI-compatible TTS request failed', {
                provider_endpoint: safeEndpoint,
                status: result.status,
                statusText: result.statusText,
                requestBody,
                responseBody: text,
            });
            const statusCode = result.status >= 400 && result.status <= 599 ? result.status : 500;
            return response.status(statusCode).send(text || `TTS Generation Failed: ${result.status} ${result.statusText}`);
        }

        const buffer = await result.arrayBuffer();
        response.setHeader('Content-Type', result.headers.get('content-type') || 'audio/mpeg');
        return response.send(Buffer.from(buffer));
    } catch (error) {
        if (error instanceof ProbeError) {
            return response.status(error.status).json({ error: error.code, message: error.message });
        }
        if (error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: error.message });
        }
        const safeError = redactError(error);
        console.error('OpenAI-compatible TTS generation failed', {
            provider_endpoint: sanitizeUrl(provider_endpoint),
            requestBody,
            error: safeError,
        });
        response.status(500).send(`TTS Generation Failed: ${safeError?.message || 'Internal server error'}`);
    }
});

router.use('/custom', custom);

/**
 * Creates a transcribe-audio endpoint handler for a given provider.
 * @param {object} config - Provider configuration
 * @param {string} config.secretKey - The SECRET_KEYS enum value for the provider
 * @param {string} config.apiUrl - The transcription API endpoint URL
 * @param {string} config.providerName - Display name for logging
 * @returns {import('express').RequestHandler} Express request handler
 */
function createTranscribeHandler({ secretKey, apiUrl, providerName }) {
    return async (request, response) => {
        try {
            const key = resolveRequestSecret(request, secretKey, { required: true });

            if (!request.file) {
                console.warn('No audio file found');
                return response.sendStatus(400);
            }

            console.info(`Processing audio file with ${providerName}`, request.file.path);
            const formData = new FormData();
            formData.append('file', fs.createReadStream(request.file.path), { filename: 'audio.wav', contentType: 'audio/wav' });
            formData.append('model', request.body.model);

            if (request.body.language) {
                formData.append('language', request.body.language);
            }

            const result = await fetch(apiUrl, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${key}`,
                    ...formData.getHeaders(),
                },
                body: formData,
            });

            if (!result.ok) {
                const text = await result.text();
                console.warn(`${providerName} request failed`, result.statusText, text);
                return response.status(500).send(text);
            }

            fs.unlinkSync(request.file.path);
            const data = await result.json();
            console.debug(`${providerName} transcription response`, data);
            return response.json(data);
        } catch (error) {
            if (error instanceof SecretResolutionError) {
                cleanupUploadedFile(request.file);
                return response.status(error.status).json({ error: error.message });
            }
            console.error(`${providerName} transcription failed`, error);
            response.status(500).send('Internal server error');
        }
    };
}

router.post('/transcribe-audio', createTranscribeHandler({
    secretKey: SECRET_KEYS.OPENAI,
    apiUrl: 'https://api.openai.com/v1/audio/transcriptions',
    providerName: 'OpenAI',
}));

router.post('/groq/transcribe-audio', createTranscribeHandler({
    secretKey: SECRET_KEYS.GROQ,
    apiUrl: 'https://api.groq.com/openai/v1/audio/transcriptions',
    providerName: 'Groq',
}));

router.post('/mistral/transcribe-audio', createTranscribeHandler({
    secretKey: SECRET_KEYS.MISTRALAI,
    apiUrl: 'https://api.mistral.ai/v1/audio/transcriptions',
    providerName: 'MistralAI',
}));

router.post('/zai/transcribe-audio', createTranscribeHandler({
    secretKey: SECRET_KEYS.ZAI,
    apiUrl: 'https://api.z.ai/api/paas/v4/audio/transcriptions',
    providerName: 'Z.AI',
}));

router.post('/chutes/transcribe-audio', async (request, response) => {
    try {
        const key = resolveRequestSecret(request, SECRET_KEYS.CHUTES, { required: true });

        if (!request.file) {
            console.warn('No audio file found');
            return response.sendStatus(400);
        }

        if (!isValidHostLabel(request.body?.model)) {
            console.warn('Chutes transcription model is not valid');
            cleanupUploadedFile(request.file);
            return response.sendStatus(400);
        }

        const apiUrl = buildValidatedSubdomainUrl({
            subdomain: request.body?.model,
            suffix: '.chutes.ai',
            path: '/transcribe',
            allowMultipleLabels: false,
            fieldName: 'Chutes model',
        });

        console.info('Processing audio file with Chutes', request.file.path);
        const audioBase64 = fs.readFileSync(request.file.path).toString('base64');

        const result = await fetch(apiUrl, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${key}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                audio_b64: audioBase64,
            }),
        });

        if (!result.ok) {
            const text = await result.text();
            console.warn('Chutes request failed', result.statusText, text);
            return response.status(500).send(text);
        }

        fs.unlinkSync(request.file.path);
        const data = await result.json();
        console.debug('Chutes transcription response', data);

        if (!Array.isArray(data)) {
            console.warn('Chutes transcription response invalid', data);
            return response.sendStatus(500);
        }

        const fullText = data.map(chunk => chunk.text || '').join('').trim();
        return response.json({ text: fullText });
    } catch (error) {
        if (error instanceof SecretResolutionError || error?.status === 400) {
            cleanupUploadedFile(request.file);
            return response.status(error.status).json({ error: error.message });
        }
        console.error('Chutes transcription failed', error);
        response.status(500).send('Internal server error');
    }
});
