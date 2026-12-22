import fetch from 'node-fetch';
import express from 'express';

import {
    TEXTGEN_TYPES,
} from '../../constants.js';
import { trimV1 } from '../../util.js';
import { setAdditionalHeaders } from '../../additional-headers.js';
import { SECRET_KEYS, SecretResolutionError, resolveRequestSecret } from '../secrets.js';
import { ProbeError, assertSavedSecretAllowedForUrl } from './model-list-probe-utils.js';
import { createHash } from 'node:crypto';
import { runLukerDispatch } from '../../luker-dispatch/runner.js';
import { createTextDispatchPipeline } from '../../luker-dispatch/text-pipeline.js';
import { dispatchTextCompletions, resolveApiServer } from '../../luker-dispatch/providers/text-completions/dispatch.js';

export { resolveApiServer };

export const router = express.Router();

const TEXTGEN_SECRET_GUARD_CONFIG = Object.freeze({
    [TEXTGEN_TYPES.MANCER]: { secretKey: SECRET_KEYS.MANCER, officialOrigin: 'https://neuro.mancer.tech' },
    [TEXTGEN_TYPES.VLLM]: { secretKey: SECRET_KEYS.VLLM, officialOrigin: '' },
    [TEXTGEN_TYPES.APHRODITE]: { secretKey: SECRET_KEYS.APHRODITE, officialOrigin: '' },
    [TEXTGEN_TYPES.TABBY]: { secretKey: SECRET_KEYS.TABBY, officialOrigin: '' },
    [TEXTGEN_TYPES.TOGETHERAI]: { secretKey: SECRET_KEYS.TOGETHERAI, officialOrigin: 'https://api.together.xyz' },
    [TEXTGEN_TYPES.OOBA]: { secretKey: SECRET_KEYS.OOBA, officialOrigin: '' },
    [TEXTGEN_TYPES.INFERMATICAI]: { secretKey: SECRET_KEYS.INFERMATICAI, officialOrigin: 'https://api.totalgpt.ai' },
    [TEXTGEN_TYPES.DREAMGEN]: { secretKey: SECRET_KEYS.DREAMGEN, officialOrigin: 'https://dreamgen.com' },
    [TEXTGEN_TYPES.OPENROUTER]: { secretKey: SECRET_KEYS.OPENROUTER, officialOrigin: 'https://openrouter.ai' },
    [TEXTGEN_TYPES.KOBOLDCPP]: { secretKey: SECRET_KEYS.KOBOLDCPP, officialOrigin: '' },
    [TEXTGEN_TYPES.LLAMACPP]: { secretKey: SECRET_KEYS.LLAMACPP, officialOrigin: '' },
    [TEXTGEN_TYPES.FEATHERLESS]: { secretKey: SECRET_KEYS.FEATHERLESS, officialOrigin: 'https://api.featherless.ai' },
    [TEXTGEN_TYPES.HUGGINGFACE]: { secretKey: SECRET_KEYS.HUGGINGFACE, officialOrigin: ['https://api-inference.huggingface.co', 'https://router.huggingface.co'] },
    [TEXTGEN_TYPES.GENERIC]: { secretKey: SECRET_KEYS.GENERIC, officialOrigin: '' },
});

async function guardTextGenSavedSecretUrl(request, rawServerUrl, apiType) {
    const trimmedUrl = typeof rawServerUrl === 'string' ? rawServerUrl.trim() : '';
    if (!trimmedUrl || !apiType || !Object.hasOwn(TEXTGEN_SECRET_GUARD_CONFIG, apiType)) {
        return;
    }
    const { secretKey, officialOrigin } = TEXTGEN_SECRET_GUARD_CONFIG[apiType];
    const secret = resolveRequestSecret(request, secretKey);
    if (!secret) {
        return;
    }
    const rewrittenUrl = trimmedUrl.includes('localhost')
        ? trimmedUrl.replace('localhost', '127.0.0.1')
        : '';
    await assertSavedSecretAllowedForUrl(request, {
        targetUrl: trimmedUrl,
        alternateTargetUrl: rewrittenUrl && rewrittenUrl !== trimmedUrl ? rewrittenUrl : '',
        officialOrigin,
        mode: 'cc',
    });
}

//************** Ooba/OpenAI text completions API
router.post('/status', async function (request, response) {
    if (!request.body) return response.sendStatus(400);

    const apiServer = resolveApiServer(request.body.api_type, request.body.api_server);
    if (!apiServer) return response.sendStatus(400);
    request.body.api_server = apiServer;

    try {
        const rawApiServer = apiServer;
        if (request.body.api_server.indexOf('localhost') !== -1) {
            request.body.api_server = request.body.api_server.replace('localhost', '127.0.0.1');
        }

        console.debug('Trying to connect to API', request.body);
        const baseUrl = trimV1(request.body.api_server);

        const args = {
            headers: { 'Content-Type': 'application/json' },
        };

        await guardTextGenSavedSecretUrl(request, rawApiServer, request.body.api_type);
        setAdditionalHeaders(request, args, baseUrl);

        const apiType = request.body.api_type;
        let url = baseUrl;
        let result = '';

        switch (apiType) {
            case TEXTGEN_TYPES.GENERIC:
            case TEXTGEN_TYPES.OOBA:
            case TEXTGEN_TYPES.VLLM:
            case TEXTGEN_TYPES.APHRODITE:
            case TEXTGEN_TYPES.KOBOLDCPP:
            case TEXTGEN_TYPES.LLAMACPP:
            case TEXTGEN_TYPES.INFERMATICAI:
            case TEXTGEN_TYPES.OPENROUTER:
            case TEXTGEN_TYPES.FEATHERLESS:
                url += '/v1/models';
                break;
            case TEXTGEN_TYPES.DREAMGEN:
                url += '/api/openai/v1/models';
                break;
            case TEXTGEN_TYPES.MANCER:
                url += '/oai/v1/models';
                break;
            case TEXTGEN_TYPES.TABBY:
                url += '/v1/model/list';
                break;
            case TEXTGEN_TYPES.TOGETHERAI:
                url += '/api/models?&info';
                break;
            case TEXTGEN_TYPES.OLLAMA:
                url += '/api/tags';
                break;
            case TEXTGEN_TYPES.HUGGINGFACE:
                url += '/info';
                break;
        }

        const modelsReply = await fetch(url, args);
        const isPossiblyLmStudio = modelsReply.headers.get('x-powered-by') === 'Express';

        if (!modelsReply.ok) {
            console.error('Models endpoint is offline.');
            return response.sendStatus(400);
        }

        /** @type {any} */
        let data = await modelsReply.json();

        // Rewrap to OAI-like response
        if (apiType === TEXTGEN_TYPES.TOGETHERAI && Array.isArray(data)) {
            data = { data: data.map(x => ({ id: x.name, ...x })) };
        }

        if (apiType === TEXTGEN_TYPES.OLLAMA && Array.isArray(data.models)) {
            data = { data: data.models.map(x => ({ id: x.name, ...x })) };
        }

        if (apiType === TEXTGEN_TYPES.HUGGINGFACE) {
            data = { data: [] };
        }

        if (!Array.isArray(data.data)) {
            console.error('Models response is not an array.');
            return response.sendStatus(400);
        }

        const modelIds = data.data.map(x => x.id);
        console.info('Models available:', modelIds);

        // Set result to the first model ID
        result = modelIds[0] || 'Valid';

        if (apiType === TEXTGEN_TYPES.OOBA && !isPossiblyLmStudio) {
            try {
                const modelInfoUrl = baseUrl + '/v1/internal/model/info';
                const modelInfoReply = await fetch(modelInfoUrl, args);

                if (modelInfoReply.ok) {
                    /** @type {any} */
                    const modelInfo = await modelInfoReply.json();
                    console.debug('Ooba model info:', modelInfo);

                    const modelName = modelInfo?.model_name;
                    result = modelName || result;
                    response.setHeader('x-supports-tokenization', 'true');
                }
            } catch (error) {
                console.error(`Failed to get Ooba model info: ${error}`);
            }
        } else if (apiType === TEXTGEN_TYPES.TABBY) {
            try {
                const modelInfoUrl = baseUrl + '/v1/model';
                const modelInfoReply = await fetch(modelInfoUrl, args);

                if (modelInfoReply.ok) {
                    /** @type {any} */
                    const modelInfo = await modelInfoReply.json();
                    console.debug('Tabby model info:', modelInfo);

                    const modelName = modelInfo?.id;
                    result = modelName || result;
                } else {
                    // TabbyAPI returns an error 400 if a model isn't loaded

                    result = 'None';
                }
            } catch (error) {
                console.error(`Failed to get TabbyAPI model info: ${error}`);
            }
        }

        return response.send({ result, data: data.data });
    } catch (error) {
        if (error instanceof ProbeError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        if (error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: error.message });
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/props', async function (request, response) {
    const apiServer = resolveApiServer(request.body?.api_type, request.body?.api_server);
    if (!apiServer) return response.sendStatus(400);

    try {
        const baseUrl = trimV1(apiServer);
        const args = {
            headers: {},
        };

        await guardTextGenSavedSecretUrl(request, apiServer, request.body.api_type);
        setAdditionalHeaders(request, args, baseUrl);

        const apiType = request.body.api_type;
        let propsUrl = baseUrl + '/props';
        if (apiType === TEXTGEN_TYPES.LLAMACPP && request.body.model) {
            propsUrl += `?model=${encodeURIComponent(request.body.model)}`;
            console.debug(`Querying llama-server props with model parameter: ${request.body.model}`);
        }
        const propsReply = await fetch(propsUrl, args);

        if (!propsReply.ok) {
            return response.sendStatus(400);
        }

        /** @type {any} */
        const props = await propsReply.json();
        // TEMPORARY: llama.cpp's /props endpoint has a bug which replaces the last newline with a \0
        if (apiType === TEXTGEN_TYPES.LLAMACPP && props.chat_template && props.chat_template.endsWith('\u0000')) {
            props.chat_template = props.chat_template.slice(0, -1) + '\n';
        }
        if (typeof props.chat_template === 'string') {
            props.chat_template_hash = createHash('sha256').update(props.chat_template).digest('hex');
        }
        console.debug(`Model properties: ${JSON.stringify(props)}`);
        return response.send(props);
    } catch (error) {
        if (error instanceof ProbeError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        if (error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: error.message });
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

/**
 * Text-completions `/generate` — delegates all provider-specific work to
 * {@link dispatchTextCompletions} via {@link runLukerDispatch}. The legacy
 * inline switch/case cascade (URL suffix + per-api_type body pickBy +
 * fetch/stream/error tail + KOBOLDCPP abort side-channel + Ollama NDJSON
 * reshape) now lives in
 * src/luker-dispatch/providers/text-completions/dispatch.js.
 *
 * Runner contract: caller must set `x-luker-request-id` header. Runner
 * creates the generation job, hands the request to dispatch, and streams
 * emitted chunks/end/error events out via the standard job replay path.
 */
router.post('/generate', async (req, res) => {
    if (!req.body) return res.sendStatus(400);

    const apiServer = resolveApiServer(req.body.api_type, req.body.api_server);
    if (!apiServer) return res.sendStatus(400);
    req.body.api_server = apiServer;

    try {
        await guardTextGenSavedSecretUrl(req, apiServer, req.body.api_type);
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return res.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error(error);
        return res.sendStatus(500);
    }
    return runLukerDispatch(req, res, {
        endpoint: 'text-completions',
        select: () => dispatchTextCompletions,
        pipeline: createTextDispatchPipeline({ endpoint: 'text-completions' }),
    });
});

function withDefaultApiType(request, defaultApiType) {
    if (request?.body?.api_type) {
        return request;
    }
    return Object.assign(Object.create(request), {
        body: { ...(request?.body || {}), api_type: defaultApiType },
    });
}

const ollama = express.Router();

ollama.post('/download', async function (request, response) {
    try {
        if (!request.body.name || !request.body.api_server) return response.sendStatus(400);

        const name = request.body.name;
        const url = String(request.body.api_server).replace(/\/$/, '');
        console.debug('Pulling Ollama model:', name);

        const args = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: name,
                stream: false,
            }),
        };
        setAdditionalHeaders(withDefaultApiType(request, TEXTGEN_TYPES.OLLAMA), args, url);

        const fetchResponse = await fetch(`${url}/api/pull`, args);

        if (!fetchResponse.ok) {
            console.error('Download error:', fetchResponse.status, fetchResponse.statusText);
            return response.status(500).send({ error: true });
        }

        console.debug('Ollama pull response:', await fetchResponse.json());
        return response.send({ ok: true });
    } catch (error) {
        if (error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: error.message });
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

ollama.post('/caption-image', async function (request, response) {
    try {
        if (!request.body.server_url || !request.body.model) {
            return response.sendStatus(400);
        }

        console.debug('Ollama caption request:', request.body);
        const baseUrl = trimV1(request.body.server_url);

        const args = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: request.body.model,
                prompt: request.body.prompt,
                images: [request.body.image],
                stream: false,
            }),
        };
        setAdditionalHeaders(withDefaultApiType(request, TEXTGEN_TYPES.OLLAMA), args, baseUrl);

        const fetchResponse = await fetch(`${baseUrl}/api/generate`, args);

        if (!fetchResponse.ok) {
            const errorText = await fetchResponse.text();
            console.error('Ollama caption error:', fetchResponse.status, fetchResponse.statusText, errorText);
            return response.status(500).send({ error: true });
        }

        /** @type {any} */
        const data = await fetchResponse.json();
        console.debug('Ollama caption response:', data);

        const caption = data?.response || '';

        if (!caption) {
            console.error('Ollama caption is empty.');
            return response.status(500).send({ error: true });
        }

        return response.send({ caption });
    } catch (error) {
        if (error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: error.message });
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

const llamacpp = express.Router();

llamacpp.post('/props', async function (request, response) {
    try {
        if (!request.body.server_url) {
            return response.sendStatus(400);
        }

        console.debug('LlamaCpp props request:', request.body);
        const baseUrl = trimV1(request.body.server_url);

        const args = {
            method: 'GET',
            headers: {},
        };
        await guardTextGenSavedSecretUrl(request, request.body.server_url, TEXTGEN_TYPES.LLAMACPP);
        setAdditionalHeaders(withDefaultApiType(request, TEXTGEN_TYPES.LLAMACPP), args, baseUrl);

        const fetchResponse = await fetch(`${baseUrl}/props`, args);

        if (!fetchResponse.ok) {
            console.error('LlamaCpp props error:', fetchResponse.status, fetchResponse.statusText);
            return response.status(500).send({ error: true });
        }

        const data = await fetchResponse.json();
        console.debug('LlamaCpp props response:', data);

        return response.send(data);
    } catch (error) {
        if (error instanceof ProbeError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        if (error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: error.message });
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

llamacpp.post('/slots', async function (request, response) {
    try {
        if (!request.body.server_url) {
            return response.sendStatus(400);
        }
        if (!/^(erase|info|restore|save)$/.test(request.body.action)) {
            return response.sendStatus(400);
        }

        console.debug('LlamaCpp slots request:', request.body);
        const baseUrl = trimV1(request.body.server_url);
        const typedRequest = withDefaultApiType(request, TEXTGEN_TYPES.LLAMACPP);
        await guardTextGenSavedSecretUrl(typedRequest, request.body.server_url, TEXTGEN_TYPES.LLAMACPP);

        let fetchResponse;
        if (request.body.action === 'info') {
            const args = {
                method: 'GET',
                headers: {},
            };
            setAdditionalHeaders(typedRequest, args, baseUrl);
            fetchResponse = await fetch(`${baseUrl}/slots`, args);
        } else {
            if (!/^\d+$/.test(request.body.id_slot)) {
                return response.sendStatus(400);
            }
            if (request.body.action !== 'erase' && !request.body.filename) {
                return response.sendStatus(400);
            }

            const args = {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    filename: request.body.action !== 'erase' ? `${request.body.filename}` : undefined,
                }),
            };
            setAdditionalHeaders(typedRequest, args, baseUrl);
            fetchResponse = await fetch(`${baseUrl}/slots/${request.body.id_slot}?action=${request.body.action}`, args);
        }

        if (!fetchResponse.ok) {
            console.error('LlamaCpp slots error:', fetchResponse.status, fetchResponse.statusText);
            return response.status(500).send({ error: true });
        }

        const data = await fetchResponse.json();
        console.debug('LlamaCpp slots response:', data);

        return response.send(data);
    } catch (error) {
        if (error instanceof ProbeError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        if (error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: error.message });
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

const tabby = express.Router();

tabby.post('/download', async function (request, response) {
    try {
        const apiServer = resolveApiServer(request.body.api_type, request.body.api_server);
        if (!apiServer) return response.sendStatus(400);

        const baseUrl = apiServer.replace(/\/$/, '');

        const args = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request.body),
            timeout: 0,
        };

        await guardTextGenSavedSecretUrl(request, apiServer, request.body.api_type || TEXTGEN_TYPES.TABBY);
        setAdditionalHeaders(request, args, baseUrl);

        // Check key permissions
        const permissionResponse = await fetch(`${baseUrl}/v1/auth/permission`, {
            headers: args.headers,
        });

        if (permissionResponse.ok) {
            /** @type {any} */
            const permissionJson = await permissionResponse.json();

            if (permissionJson.permission !== 'admin') {
                return response.status(403).send({ error: true });
            }
        } else {
            console.error('API Permission error:', permissionResponse.status, permissionResponse.statusText);
            return response.status(500).send({ error: true });
        }

        const fetchResponse = await fetch(`${baseUrl}/v1/download`, args);

        if (!fetchResponse.ok) {
            console.error('Download error:', fetchResponse.status, fetchResponse.statusText);
            return response.status(500).send({ error: true });
        }

        return response.send({ ok: true });
    } catch (error) {
        if (error instanceof ProbeError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        if (error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: error.message });
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

router.use('/ollama', ollama);
router.use('/llamacpp', llamacpp);
router.use('/tabby', tabby);
