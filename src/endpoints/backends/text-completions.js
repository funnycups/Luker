import rawFetch from '../../net/fetch.js';
import express from 'express';

import {
    TEXTGEN_TYPES,
} from '../../constants.js';
import { trimV1 } from '../../util.js';
import { guardAbortedFetch } from '../../net/abort.js';
import { setAdditionalHeaders } from '../../additional-headers.js';
import { SecretResolutionError } from '../secrets.js';
import { createHash } from 'node:crypto';
import { runLukerDispatch } from '../../luker-dispatch/runner.js';
import { createTextDispatchPipeline } from '../../luker-dispatch/text-pipeline.js';
import { dispatchTextCompletions, resolveApiServer } from '../../luker-dispatch/providers/text-completions/dispatch.js';
import {
    ResponseBodyTooLargeError,
    createDisconnectAbortController,
    destroyResponseBody,
    isAbortError,
    readResponseJson,
    readResponseText,
} from '../../net/read-response-body.js';

const fetch = guardAbortedFetch(rawFetch);

export { resolveApiServer };

export const router = express.Router();

function handleTextCompletionsError(error, response, signal) {
    if (error instanceof SecretResolutionError) {
        return response.status(error.status).json({ error: error.message });
    }
    if (signal?.aborted || isAbortError(error)) {
        if (!response.headersSent && !response.writableEnded && !response.destroyed) {
            return response.status(499).end();
        }
        return undefined;
    }
    if (error instanceof ResponseBodyTooLargeError) {
        console.error(error);
        return response.status(error.status).json({ error: error.message });
    }
    console.error(error);
    return response.sendStatus(500);
}

//************** Ooba/OpenAI text completions API
router.post('/status', async function (request, response) {
    if (!request.body) return response.sendStatus(400);

    const apiServer = resolveApiServer(request.body.api_type, request.body.api_server);
    if (!apiServer) return response.sendStatus(400);
    request.body.api_server = apiServer;

    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        if (request.body.api_server.indexOf('localhost') !== -1) {
            request.body.api_server = request.body.api_server.replace('localhost', '127.0.0.1');
        }

        console.debug('Trying to connect to API', request.body);
        const baseUrl = trimV1(request.body.api_server);

        const args = {
            headers: { 'Content-Type': 'application/json' },
            signal,
        };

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
            destroyResponseBody(modelsReply);
            console.error('Models endpoint is offline.');
            return response.sendStatus(400);
        }

        /** @type {any} */
        let data = await readResponseJson(modelsReply, { signal });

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
                    const modelInfo = await readResponseJson(modelInfoReply, { signal });
                    console.debug('Ooba model info:', modelInfo);

                    const modelName = modelInfo?.model_name;
                    result = modelName || result;
                    response.setHeader('x-supports-tokenization', 'true');
                } else {
                    destroyResponseBody(modelInfoReply);
                }
            } catch (error) {
                if (signal.aborted || isAbortError(error) || error instanceof ResponseBodyTooLargeError) {
                    throw error;
                }
                console.error(`Failed to get Ooba model info: ${error}`);
            }
        } else if (apiType === TEXTGEN_TYPES.TABBY) {
            try {
                const modelInfoUrl = baseUrl + '/v1/model';
                const modelInfoReply = await fetch(modelInfoUrl, args);

                if (modelInfoReply.ok) {
                    /** @type {any} */
                    const modelInfo = await readResponseJson(modelInfoReply, { signal });
                    console.debug('Tabby model info:', modelInfo);

                    const modelName = modelInfo?.id;
                    result = modelName || result;
                } else {
                    destroyResponseBody(modelInfoReply);
                    // TabbyAPI returns an error 400 if a model isn't loaded

                    result = 'None';
                }
            } catch (error) {
                if (signal.aborted || isAbortError(error) || error instanceof ResponseBodyTooLargeError) {
                    throw error;
                }
                console.error(`Failed to get TabbyAPI model info: ${error}`);
            }
        }

        return response.send({ result, data: data.data });
    } catch (error) {
        return handleTextCompletionsError(error, response, signal);
    } finally {
        cleanup();
    }
});

router.post('/props', async function (request, response) {
    const apiServer = resolveApiServer(request.body?.api_type, request.body?.api_server);
    if (!apiServer) return response.sendStatus(400);

    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const baseUrl = trimV1(apiServer);
        const args = {
            headers: {},
            signal,
        };

        setAdditionalHeaders(request, args, baseUrl);

        const apiType = request.body.api_type;
        let propsUrl = baseUrl + '/props';
        if (apiType === TEXTGEN_TYPES.LLAMACPP && request.body.model) {
            propsUrl += `?model=${encodeURIComponent(request.body.model)}`;
            console.debug(`Querying llama-server props with model parameter: ${request.body.model}`);
        }
        const propsReply = await fetch(propsUrl, args);

        if (!propsReply.ok) {
            destroyResponseBody(propsReply);
            return response.sendStatus(400);
        }

        /** @type {any} */
        const props = await readResponseJson(propsReply, { signal });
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
        return handleTextCompletionsError(error, response, signal);
    } finally {
        cleanup();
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
router.post('/generate', (req, res) => {
    if (!req.body) return res.sendStatus(400);

    const apiServer = resolveApiServer(req.body.api_type, req.body.api_server);
    if (!apiServer) return res.sendStatus(400);
    req.body.api_server = apiServer;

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
    const { signal, cleanup } = createDisconnectAbortController(response);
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
            signal,
        };
        setAdditionalHeaders(withDefaultApiType(request, TEXTGEN_TYPES.OLLAMA), args, url);

        const fetchResponse = await fetch(`${url}/api/pull`, args);

        if (!fetchResponse.ok) {
            destroyResponseBody(fetchResponse);
            console.error('Download error:', fetchResponse.status, fetchResponse.statusText);
            return response.status(500).send({ error: true });
        }

        console.debug('Ollama pull response:', await readResponseJson(fetchResponse, { signal }));
        return response.send({ ok: true });
    } catch (error) {
        return handleTextCompletionsError(error, response, signal);
    } finally {
        cleanup();
    }
});

ollama.post('/caption-image', async function (request, response) {
    const { signal, cleanup } = createDisconnectAbortController(response);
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
            signal,
        };
        setAdditionalHeaders(withDefaultApiType(request, TEXTGEN_TYPES.OLLAMA), args, baseUrl);

        const fetchResponse = await fetch(`${baseUrl}/api/generate`, args);

        if (!fetchResponse.ok) {
            let errorText = '';
            try {
                errorText = await readResponseText(fetchResponse, { signal });
            } catch (err) {
                if (signal.aborted || isAbortError(err)) {
                    throw err;
                }
                destroyResponseBody(fetchResponse);
            }
            console.error('Ollama caption error:', fetchResponse.status, fetchResponse.statusText, errorText);
            return response.status(500).send({ error: true });
        }

        /** @type {any} */
        const data = await readResponseJson(fetchResponse, { signal });
        console.debug('Ollama caption response:', data);

        const caption = data?.response || '';

        if (!caption) {
            console.error('Ollama caption is empty.');
            return response.status(500).send({ error: true });
        }

        return response.send({ caption });
    } catch (error) {
        return handleTextCompletionsError(error, response, signal);
    } finally {
        cleanup();
    }
});

const llamacpp = express.Router();

llamacpp.post('/props', async function (request, response) {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        if (!request.body.server_url) {
            return response.sendStatus(400);
        }

        console.debug('LlamaCpp props request:', request.body);
        const baseUrl = trimV1(request.body.server_url);

        const args = {
            method: 'GET',
            headers: {},
            signal,
        };
        setAdditionalHeaders(withDefaultApiType(request, TEXTGEN_TYPES.LLAMACPP), args, baseUrl);

        const fetchResponse = await fetch(`${baseUrl}/props`, args);

        if (!fetchResponse.ok) {
            destroyResponseBody(fetchResponse);
            console.error('LlamaCpp props error:', fetchResponse.status, fetchResponse.statusText);
            return response.status(500).send({ error: true });
        }

        const data = await readResponseJson(fetchResponse, { signal });
        console.debug('LlamaCpp props response:', data);

        return response.send(data);
    } catch (error) {
        return handleTextCompletionsError(error, response, signal);
    } finally {
        cleanup();
    }
});

llamacpp.post('/slots', async function (request, response) {
    const { signal, cleanup } = createDisconnectAbortController(response);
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

        let fetchResponse;
        if (request.body.action === 'info') {
            const args = {
                method: 'GET',
                headers: {},
                signal,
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
                signal,
            };
            setAdditionalHeaders(typedRequest, args, baseUrl);
            fetchResponse = await fetch(`${baseUrl}/slots/${request.body.id_slot}?action=${request.body.action}`, args);
        }

        if (!fetchResponse.ok) {
            destroyResponseBody(fetchResponse);
            console.error('LlamaCpp slots error:', fetchResponse.status, fetchResponse.statusText);
            return response.status(500).send({ error: true });
        }

        const data = await readResponseJson(fetchResponse, { signal });
        console.debug('LlamaCpp slots response:', data);

        return response.send(data);
    } catch (error) {
        return handleTextCompletionsError(error, response, signal);
    } finally {
        cleanup();
    }
});

const tabby = express.Router();

tabby.post('/download', async function (request, response) {
    const { signal, cleanup } = createDisconnectAbortController(response);
    try {
        const apiServer = resolveApiServer(request.body.api_type, request.body.api_server);
        if (!apiServer) return response.sendStatus(400);

        const baseUrl = apiServer.replace(/\/$/, '');

        const args = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request.body),
            timeout: 0,
            signal,
        };

        setAdditionalHeaders(request, args, baseUrl);

        // Check key permissions
        const permissionResponse = await fetch(`${baseUrl}/v1/auth/permission`, {
            headers: args.headers,
            signal,
        });

        if (permissionResponse.ok) {
            /** @type {any} */
            const permissionJson = await readResponseJson(permissionResponse, { signal });

            if (permissionJson.permission !== 'admin') {
                return response.status(403).send({ error: true });
            }
        } else {
            destroyResponseBody(permissionResponse);
            console.error('API Permission error:', permissionResponse.status, permissionResponse.statusText);
            return response.status(500).send({ error: true });
        }

        const fetchResponse = await fetch(`${baseUrl}/v1/download`, args);

        if (!fetchResponse.ok) {
            destroyResponseBody(fetchResponse);
            console.error('Download error:', fetchResponse.status, fetchResponse.statusText);
            return response.status(500).send({ error: true });
        }
        destroyResponseBody(fetchResponse);

        return response.send({ ok: true });
    } catch (error) {
        return handleTextCompletionsError(error, response, signal);
    } finally {
        cleanup();
    }
});

router.use('/ollama', ollama);
router.use('/llamacpp', llamacpp);
router.use('/tabby', tabby);
