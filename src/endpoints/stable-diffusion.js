import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import rawFetch from 'node-fetch';
import { guardAbortedFetch } from '../util/node-fetch.js';

const fetch = guardAbortedFetch(rawFetch);
import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import urlJoin from 'url-join';

import { delay, getBasicAuthHeader } from '../util.js';
import { requireRequestSecret, SECRET_KEYS, SecretResolutionError } from './secrets.js';
import { NANOGPT_HOST } from '../nanogpt-host.js';
import { getFileNameValidationFunction } from '../middleware/validateFileName.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';
import { ProbeError, abortableDelay, assertSavedSecretAllowedForUrl, isAbortError } from './backends/model-list-probe-utils.js';
import { runLukerDispatch } from '../luker-dispatch/runner.js';
import { dispatchSdWebui } from '../luker-dispatch/providers/sd/webui.js';
import { dispatchSdComfy, uploadComfyReferences } from '../luker-dispatch/providers/sd/comfy.js';
import { dispatchSdTogether } from '../luker-dispatch/providers/sd/together.js';
import { dispatchSdDrawthings } from '../luker-dispatch/providers/sd/drawthings.js';
import { dispatchSdPollinations } from '../luker-dispatch/providers/sd/pollinations.js';
import { dispatchSdStability } from '../luker-dispatch/providers/sd/stability.js';
import { dispatchSdComfyRunPod } from '../luker-dispatch/providers/sd/comfyrunpod.js';
import { dispatchSdCpp } from '../luker-dispatch/providers/sd/sdcpp.js';
import { dispatchSdHuggingface } from '../luker-dispatch/providers/sd/huggingface.js';
import { dispatchSdElectronHub } from '../luker-dispatch/providers/sd/electronhub.js';
import { dispatchSdChutes } from '../luker-dispatch/providers/sd/chutes.js';
import { dispatchSdNanoGpt } from '../luker-dispatch/providers/sd/nanogpt.js';
import { dispatchSdBfl } from '../luker-dispatch/providers/sd/bfl.js';
import { dispatchSdFalai } from '../luker-dispatch/providers/sd/falai.js';
import { dispatchSdXai } from '../luker-dispatch/providers/sd/xai.js';
import { dispatchSdAimlapi } from '../luker-dispatch/providers/sd/aimlapi.js';
import { dispatchSdCustomOpenai, isWebUrl } from '../luker-dispatch/providers/sd/custom-openai.js';
import { fetchGeneratedMediaResponse } from '../luker-dispatch/providers/sd/download-image.js';
import { dispatchSdZai } from '../luker-dispatch/providers/sd/zai.js';
import { dispatchSdWorkersai } from '../luker-dispatch/providers/sd/workersai.js';
import { dispatchSdMinimax } from '../luker-dispatch/providers/sd/minimax.js';
import { dispatchSdChatImage } from '../luker-dispatch/providers/sd/chat-image.js';
import { normalizeModelsUrl, resolveSdApiUrl, resolveSdSecret } from '../luker-dispatch/providers/sd/sd-auth.js';
import { createProxyBoundFetch, createRequestProxyAgent } from '../request-proxy.js';
import { fetchComfyObjectInfo, inspectComfyNodes, searchComfyObjectInfo } from '../comfy-object-info.js';
import { assertTransientMediaRead, trackTransientOperation } from '../transient-sessions.js';

/**
 * Gets the comfy workflows.
 * @param {import('../users.js').UserDirectoryList} directories
 * @returns {string[]} List of comfy workflows
 */
function getComfyWorkflows(directories) {
    return fs
        .readdirSync(directories.comfyWorkflows)
        .filter(file => file[0] !== '.' && file.toLowerCase().endsWith('.json'))
        .sort(Intl.Collator().compare);
}

export const router = express.Router();

async function guardSdSavedSecretUrl(request, primaryKeys, { officialOrigin = '', includeAllChatKeys = false } = {}) {
    if (String(request.body?.reverse_proxy || '').trim()) {
        return;
    }
    const rawUrl = resolveSdApiUrl(request.body);
    if (!rawUrl) {
        return;
    }
    const key = resolveSdSecret(
        { body: request.body, user: request.user },
        primaryKeys,
        { allowEmpty: true, includeAllChatKeys },
    );
    if (!key) {
        return;
    }
    await assertSavedSecretAllowedForUrl(request, {
        targetUrl: rawUrl,
        officialOrigin,
        mode: 'media',
    });
}

async function runGuardedSdDispatch(req, res, { endpoint, select, primaryKeys, officialOrigin = '', includeAllChatKeys = false }) {
    try {
        await guardSdSavedSecretUrl(req, primaryKeys, { officialOrigin, includeAllChatKeys });
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return res.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error(error);
        return res.sendStatus(500);
    }
    return runLukerDispatch(req, res, { endpoint, select });
}

router.post('/ping', async (request, response) => {
    try {
        const url = new URL(request.body.url);
        url.pathname = '/sdapi/v1/options';

        const result = await fetch(url, {
            method: 'GET',
            headers: {
                'Authorization': getBasicAuthHeader(request.body.auth),
            },
        });

        if (!result.ok) {
            throw new Error('SD WebUI returned an error.');
        }

        return response.sendStatus(200);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/upscalers', async (request, response) => {
    try {
        async function getUpscalerModels() {
            const url = new URL(request.body.url);
            url.pathname = '/sdapi/v1/upscalers';

            const result = await fetch(url, {
                method: 'GET',
                headers: {
                    'Authorization': getBasicAuthHeader(request.body.auth),
                },
            });

            if (!result.ok) {
                throw new Error('SD WebUI returned an error.');
            }

            /** @type {any} */
            const data = await result.json();
            return data.map(x => x.name);
        }

        async function getLatentUpscalers() {
            const url = new URL(request.body.url);
            url.pathname = '/sdapi/v1/latent-upscale-modes';

            const result = await fetch(url, {
                method: 'GET',
                headers: {
                    'Authorization': getBasicAuthHeader(request.body.auth),
                },
            });

            if (!result.ok) {
                throw new Error('SD WebUI returned an error.');
            }

            /** @type {any} */
            const data = await result.json();
            return data.map(x => x.name);
        }

        const [upscalers, latentUpscalers] = await Promise.all([getUpscalerModels(), getLatentUpscalers()]);

        // 0 = None, then Latent Upscalers, then Upscalers
        upscalers.splice(1, 0, ...latentUpscalers);

        return response.send(upscalers);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/vaes', async (request, response) => {
    try {
        const autoUrl = new URL(request.body.url);
        autoUrl.pathname = '/sdapi/v1/sd-vae';
        const forgeUrl = new URL(request.body.url);
        forgeUrl.pathname = '/sdapi/v1/sd-modules';

        const requestInit = {
            method: 'GET',
            headers: {
                'Authorization': getBasicAuthHeader(request.body.auth),
            },
        };
        const results = await Promise.allSettled([
            fetch(autoUrl, requestInit).then(r => r.ok ? r.json() : Promise.reject(r.statusText)),
            fetch(forgeUrl, requestInit).then(r => r.ok ? r.json() : Promise.reject(r.statusText)),
        ]);

        const data = results.find(r => r.status === 'fulfilled')?.value;

        if (!Array.isArray(data)) {
            throw new Error('SD WebUI returned an error.');
        }

        const names = data.map(x => x.model_name);
        return response.send(names);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/samplers', async (request, response) => {
    try {
        const url = new URL(request.body.url);
        url.pathname = '/sdapi/v1/samplers';

        const result = await fetch(url, {
            method: 'GET',
            headers: {
                'Authorization': getBasicAuthHeader(request.body.auth),
            },
        });

        if (!result.ok) {
            throw new Error('SD WebUI returned an error.');
        }

        /** @type {any} */
        const data = await result.json();
        const names = data.map(x => x.name);
        return response.send(names);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/schedulers', async (request, response) => {
    try {
        const url = new URL(request.body.url);
        url.pathname = '/sdapi/v1/schedulers';

        const result = await fetch(url, {
            method: 'GET',
            headers: {
                'Authorization': getBasicAuthHeader(request.body.auth),
            },
        });

        if (!result.ok) {
            throw new Error('SD WebUI returned an error.');
        }

        /** @type {any} */
        const data = await result.json();
        const names = data.map(x => x.name);
        return response.send(names);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/models', async (request, response) => {
    try {
        const url = new URL(request.body.url);
        url.pathname = '/sdapi/v1/sd-models';

        const result = await fetch(url, {
            method: 'GET',
            headers: {
                'Authorization': getBasicAuthHeader(request.body.auth),
            },
        });

        if (!result.ok) {
            throw new Error('SD WebUI returned an error.');
        }

        /** @type {any} */
        const data = await result.json();
        const models = data.map(x => ({ value: x.title, text: x.title }));
        return response.send(models);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/get-model', async (request, response) => {
    try {
        const url = new URL(request.body.url);
        url.pathname = '/sdapi/v1/options';

        const result = await fetch(url, {
            method: 'GET',
            headers: {
                'Authorization': getBasicAuthHeader(request.body.auth),
            },
        });
        /** @type {any} */
        const data = await result.json();
        return response.send(data.sd_model_checkpoint);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/set-model', async (request, response) => {
    try {
        async function getProgress() {
            const url = new URL(request.body.url);
            url.pathname = '/sdapi/v1/progress';

            const result = await fetch(url, {
                method: 'GET',
                headers: {
                    'Authorization': getBasicAuthHeader(request.body.auth),
                },
            });
            return await result.json();
        }

        const url = new URL(request.body.url);
        url.pathname = '/sdapi/v1/options';

        const options = {
            sd_model_checkpoint: request.body.model,
        };

        const result = await fetch(url, {
            method: 'POST',
            body: JSON.stringify(options),
            headers: {
                'Content-Type': 'application/json',
                'Authorization': getBasicAuthHeader(request.body.auth),
            },
        });

        if (!result.ok) {
            throw new Error('SD WebUI returned an error.');
        }

        const MAX_ATTEMPTS = 10;
        const CHECK_INTERVAL = 2000;

        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            /** @type {any} */
            const progressState = await getProgress();

            const progress = progressState.progress;
            const jobCount = progressState.state.job_count;
            if (progress === 0.0 && jobCount === 0) {
                break;
            }

            console.info(`Waiting for SD WebUI to finish model loading... Progress: ${progress}; Job count: ${jobCount}`);
            await delay(CHECK_INTERVAL);
        }

        return response.sendStatus(200);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/generate', (req, res) => runLukerDispatch(req, res, {
    endpoint: 'sd/webui',
    select: () => dispatchSdWebui,
}));

router.post('/sd-next/upscalers', async (request, response) => {
    try {
        const url = new URL(request.body.url);
        url.pathname = '/sdapi/v1/upscalers';

        const result = await fetch(url, {
            method: 'GET',
            headers: {
                'Authorization': getBasicAuthHeader(request.body.auth),
            },
        });

        if (!result.ok) {
            throw new Error('SD WebUI returned an error.');
        }

        // Vlad doesn't provide Latent Upscalers in the API, so we have to hardcode them here
        const latentUpscalers = ['Latent', 'Latent (antialiased)', 'Latent (bicubic)', 'Latent (bicubic antialiased)', 'Latent (nearest)', 'Latent (nearest-exact)'];

        /** @type {any} */
        const data = await result.json();
        const names = data.map(x => x.name);

        // 0 = None, then Latent Upscalers, then Upscalers
        names.splice(1, 0, ...latentUpscalers);

        return response.send(names);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

const comfy = express.Router();

/**
 * Creates an AbortController that aborts if the HTTP response closes before finishing.
 * @param {express.Response} response Express response object.
 * @returns {{ signal: AbortSignal, cleanup: () => void }}
 */
function createResponseAbortController(response) {
    const controller = new AbortController();
    const onClose = () => {
        if (!response.writableEnded) {
            controller.abort();
        }
    };
    response.on('close', onClose);
    return {
        signal: controller.signal,
        cleanup: () => response.off('close', onClose),
    };
}

/**
 * Fetches ComfyUI `/object_info/{nodeClass}` metadata for a single node class.
 * @param {string} baseUrl ComfyUI server base URL.
 * @param {string} nodeClass ComfyUI node class name.
 * @param {AbortSignal} signal Abort signal tied to client connection.
 * @returns {Promise<any>} Parsed node dictionary (`{ [nodeClass]: ... }` or `{}`).
 */
async function fetchComfyNodeObjectInfo(baseUrl, nodeClass, signal) {
    const url = new URL(urlJoin(baseUrl, `/object_info/${encodeURIComponent(nodeClass)}`));
    const result = await fetch(url, { signal });
    if (!result.ok) {
        throw new Error(`ComfyUI returned an error (${result.status}) for /object_info/${nodeClass}.`);
    }
    return await result.json();
}

comfy.post('/ping', async (request, response) => {
    const { signal, cleanup } = createResponseAbortController(response);
    try {
        const url = new URL(urlJoin(request.body.url, '/system_stats'));

        const result = await fetch(url, { signal });
        if (!result.ok) {
            throw new Error('ComfyUI returned an error.');
        }

        return response.sendStatus(200);
    } catch (error) {
        if (response.headersSent || response.writableEnded) {
            return;
        }
        console.error(error);
        return response.sendStatus(500);
    } finally {
        cleanup();
    }
});

comfy.post('/samplers', async (request, response) => {
    const { signal, cleanup } = createResponseAbortController(response);
    try {
        const data = await fetchComfyNodeObjectInfo(request.body.url, 'KSampler', signal);
        return response.send(data.KSampler.input.required.sampler_name[0]);
    } catch (error) {
        if (response.headersSent || response.writableEnded) {
            return;
        }
        console.error(error);
        return response.sendStatus(500);
    } finally {
        cleanup();
    }
});

comfy.post('/models', async (request, response) => {
    const { signal, cleanup } = createResponseAbortController(response);
    try {
        const [ckptData, unetData, ggufData] = await Promise.all([
            fetchComfyNodeObjectInfo(request.body.url, 'CheckpointLoaderSimple', signal),
            fetchComfyNodeObjectInfo(request.body.url, 'UNETLoader', signal),
            fetchComfyNodeObjectInfo(request.body.url, 'UnetLoaderGGUF', signal),
        ]);

        const ckpts = ckptData.CheckpointLoaderSimple.input.required.ckpt_name[0].map(it => ({ value: it, text: it })) || [];
        const unets = unetData.UNETLoader.input.required.unet_name[0].map(it => ({ value: it, text: `UNet: ${it}` })) || [];

        // load list of GGUF unets from diffusion_models if the loader node is available
        const ggufs = ggufData.UnetLoaderGGUF?.input?.required?.unet_name?.[0]?.map(it => ({ value: it, text: `GGUF: ${it}` })) || [];
        const models = [...ckpts, ...unets, ...ggufs];

        // make the display names of the models somewhat presentable
        models.forEach(it => it.text = it.text.replace(/\.[^.]*$/, '').replace(/_/g, ' '));

        return response.send(models);
    } catch (error) {
        if (response.headersSent || response.writableEnded) {
            return;
        }
        console.error(error);
        return response.sendStatus(500);
    } finally {
        cleanup();
    }
});

comfy.post('/loras', async (request, response) => {
    const { signal, cleanup } = createResponseAbortController(response);
    try {
        const data = await fetchComfyNodeObjectInfo(request.body.url, 'LoraLoader', signal);
        const loraNames = data.LoraLoader?.input?.required?.lora_name?.[0];
        if (loraNames === undefined) {
            return response.send([]);
        }
        if (!Array.isArray(loraNames)) {
            throw new TypeError(`Expected LoraLoader.input.required.lora_name[0] to be an array, received ${typeof loraNames}`);
        }
        return response.send(loraNames);
    } catch (error) {
        if (response.headersSent || response.writableEnded) {
            return;
        }
        console.error(error);
        return response.sendStatus(500);
    } finally {
        cleanup();
    }
});

comfy.post('/schedulers', async (request, response) => {
    const { signal, cleanup } = createResponseAbortController(response);
    try {
        const data = await fetchComfyNodeObjectInfo(request.body.url, 'KSampler', signal);
        return response.send(data.KSampler.input.required.scheduler[0]);
    } catch (error) {
        if (response.headersSent || response.writableEnded) {
            return;
        }
        console.error(error);
        return response.sendStatus(500);
    } finally {
        cleanup();
    }
});

comfy.post('/vaes', async (request, response) => {
    const { signal, cleanup } = createResponseAbortController(response);
    try {
        const data = await fetchComfyNodeObjectInfo(request.body.url, 'VAELoader', signal);
        return response.send(data.VAELoader.input.required.vae_name[0]);
    } catch (error) {
        if (response.headersSent || response.writableEnded) {
            return;
        }
        console.error(error);
        return response.sendStatus(500);
    } finally {
        cleanup();
    }
});

comfy.post('/object-info/search', async (request, response) => {
    try {
        const info = await fetchComfyObjectInfo({
            baseUrl: request.body?.url,
            auth: request.body?.auth,
            networkProxy: request.body?.network_proxy,
            refresh: Boolean(request.body?.refresh),
        });
        const result = searchComfyObjectInfo(info, {
            query: request.body?.query,
            category: request.body?.category,
        });
        return response.json(result);
    } catch (error) {
        console.error('ComfyUI object_info search failed:', error);
        return response.status(error?.statusCode || 502).json({ error: String(error?.message || error) });
    }
});

comfy.post('/object-info/node', async (request, response) => {
    try {
        const classTypes = request.body?.class_types;
        if (!Array.isArray(classTypes) || classTypes.length === 0) {
            return response.status(400).json({ error: 'class_types must be a non-empty array of ComfyUI node class names.' });
        }
        const info = await fetchComfyObjectInfo({
            baseUrl: request.body?.url,
            auth: request.body?.auth,
            networkProxy: request.body?.network_proxy,
            refresh: Boolean(request.body?.refresh),
        });
        const result = inspectComfyNodes(info, classTypes);
        return response.json(result);
    } catch (error) {
        console.error('ComfyUI object_info node inspect failed:', error);
        return response.status(error?.statusCode || 502).json({ error: String(error?.message || error) });
    }
});

comfy.post('/workflows', async (request, response) => {
    try {
        const data = getComfyWorkflows(request.user.directories);
        return response.send(data);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

comfy.post('/workflow', async (request, response) => {
    try {
        const fileName = sanitize(String(request.body.file_name || ''));
        if (!fileName) {
            return response.status(400).send('Workflow file name is required');
        }
        const filePath = path.join(request.user.directories.comfyWorkflows, fileName);
        if (!fs.existsSync(filePath)) {
            return response.status(404).send('Workflow not found');
        }
        const data = fs.readFileSync(filePath, { encoding: 'utf-8' });
        return response.send(JSON.stringify(data));
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

comfy.post('/save-workflow', async (request, response, next) => {
    try {
        assertWritable();
        const filePath = path.join(request.user.directories.comfyWorkflows, sanitize(String(request.body.file_name)));
        writeFileAtomicSync(filePath, request.body.workflow, 'utf8');
        const data = getComfyWorkflows(request.user.directories);
        return response.send(data);
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

comfy.post('/delete-workflow', async (request, response, next) => {
    try {
        assertWritable();
        const filePath = path.join(request.user.directories.comfyWorkflows, sanitize(String(request.body.file_name)));
        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
        }
        return response.sendStatus(200);
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

comfy.post('/rename-workflow', getFileNameValidationFunction('old_name'), getFileNameValidationFunction('new_name'), async (request, response, next) => {
    try {
        assertWritable();
        const oldName = sanitize(String(request.body.old_name));
        const newName = sanitize(String(request.body.new_name));

        if (path.extname(oldName).toLowerCase() !== '.json' || path.extname(newName).toLowerCase() !== '.json') {
            return response.status(400).send('Only JSON workflow files are allowed');
        }

        const oldPath = path.join(request.user.directories.comfyWorkflows, oldName);
        const newPath = path.join(request.user.directories.comfyWorkflows, newName);

        if (!fs.existsSync(oldPath)) {
            return response.status(404).send('Workflow not found');
        }

        if (fs.existsSync(newPath)) {
            return response.status(409).send('A workflow with that name already exists');
        }

        fs.renameSync(oldPath, newPath);
        return response.sendStatus(204);
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('ComfyUI workflow rename failed', error);
        return response.sendStatus(500);
    }
});

comfy.post('/upload-references', async (request, response) => {
    try {
        const refs = Array.isArray(request.body?.references) ? request.body.references : [];
        let transientSession = null;
        for (const entry of refs) {
            if (entry && typeof entry.imagePath === 'string' && entry.imagePath.trim()) {
                const owned = assertTransientMediaRead(request, entry.imagePath);
                if (owned) transientSession = owned;
            }
        }
        const proxyFetch = createProxyBoundFetch(fetch, createRequestProxyAgent(request.body?.network_proxy));
        const uploadPromise = uploadComfyReferences({
            directories: request.user?.directories,
            baseUrl: request.body?.url,
            auth: request.body?.auth,
            references: request.body?.references,
            fetchFn: proxyFetch,
        });
        const filenames = transientSession
            ? await trackTransientOperation(transientSession, uploadPromise)
            : await uploadPromise;
        return response.json({ filenames });
    } catch (error) {
        console.error('ComfyUI reference upload failed:', error);
        return response.status(error?.status || 400).send(String(error?.message || error));
    }
});

comfy.post('/generate', (req, res) => runLukerDispatch(req, res, {
    endpoint: 'sd/comfy',
    select: () => dispatchSdComfy,
}));

const comfyRunPod = express.Router();

comfyRunPod.post('/ping', requireRequestSecret(SECRET_KEYS.COMFY_RUNPOD), async (request, response) => {
    try {
        const key = request.resolvedSecret;
        const rawUrl = String(request.body?.url || '').trim();
        await assertSavedSecretAllowedForUrl(request, {
            targetUrl: rawUrl,
            officialOrigin: 'https://api.runpod.ai',
            mode: 'media',
        });

        const url = new URL(urlJoin(rawUrl, '/health'));

        const result = await fetch(url, {
            method: 'GET',
            headers: { 'Authorization': `Bearer ${key}` },
        });
        if (!result.ok) {
            throw new Error('ComfyUI returned an error.');
        }
        /** @type {any} */
        const data = await result.json();
        if (data.workers.ready <= 0) {
            console.warn(`No workers reported as ready. ${result}`);
        }

        return response.sendStatus(200);
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

comfyRunPod.post('/generate', async (req, res) => {
    try {
        const rawUrl = String(req.body?.url || '').trim();
        const key = resolveSdSecret({ body: req.body, user: req.user }, SECRET_KEYS.COMFY_RUNPOD, { allowEmpty: true });
        if (rawUrl && key) {
            await assertSavedSecretAllowedForUrl(req, {
                targetUrl: rawUrl,
                officialOrigin: 'https://api.runpod.ai',
                mode: 'media',
            });
        }
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return res.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error(error);
        return res.sendStatus(500);
    }
    return runLukerDispatch(req, res, {
        endpoint: 'sd/comfyrunpod',
        select: () => dispatchSdComfyRunPod,
    });
});

const together = express.Router();

together.post('/models', requireRequestSecret(SECRET_KEYS.TOGETHERAI), async (request, response) => {
    try {
        const key = request.resolvedSecret;

        const modelsResponse = await fetch('https://api.together.xyz/api/models', {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${key}`,
            },
        });

        if (!modelsResponse.ok) {
            console.warn('TogetherAI returned an error.');
            return response.sendStatus(500);
        }

        const data = await modelsResponse.json();

        if (!Array.isArray(data)) {
            console.warn('TogetherAI returned invalid data.');
            return response.sendStatus(500);
        }

        const models = data
            .filter(x => x.type === 'image')
            .map(x => ({ value: x.id, text: x.display_name }));

        return response.send(models);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

together.post('/generate', (req, res) => runLukerDispatch(req, res, {
    endpoint: 'sd/together',
    select: () => dispatchSdTogether,
}));

const sdcpp = express.Router();

sdcpp.post('/ping', async (request, response) => {
    try {
        const url = new URL(urlJoin(request.body.url, '/v1/images/generations'));

        const result = await fetch(url, { method: 'OPTIONS' });
        if (!result.ok) {
            throw new Error('stable-diffusion.cpp server returned an error.');
        }

        return response.sendStatus(200);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

sdcpp.post('/models', async (request, response) => {
    try {
        const url = new URL(urlJoin(request.body.url, '/v1/models'));

        const result = await fetch(url);
        if (!result.ok) {
            throw new Error('stable-diffusion.cpp server returned an error.');
        }

        const data = await result.json();
        return response.send(data);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

sdcpp.post('/generate', (req, res) => runLukerDispatch(req, res, {
    endpoint: 'sd/sdcpp',
    select: () => dispatchSdCpp,
}));

const drawthings = express.Router();

drawthings.post('/ping', async (request, response) => {
    try {
        const url = new URL(request.body.url);
        url.pathname = '/';

        const result = await fetch(url, {
            method: 'HEAD',
        });

        if (!result.ok) {
            throw new Error('SD DrawThings API returned an error.');
        }

        return response.sendStatus(200);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

drawthings.post('/get-model', async (request, response) => {
    try {
        const url = new URL(request.body.url);
        url.pathname = '/';

        const result = await fetch(url, {
            method: 'GET',
        });

        /** @type {any} */
        const data = await result.json();

        return response.send(data.model);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

drawthings.post('/get-upscaler', async (request, response) => {
    try {
        const url = new URL(request.body.url);
        url.pathname = '/';

        const result = await fetch(url, {
            method: 'GET',
        });

        /** @type {any} */
        const data = await result.json();

        return response.send(data.upscaler);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

drawthings.post('/generate', (req, res) => runLukerDispatch(req, res, {
    endpoint: 'sd/drawthings',
    select: () => dispatchSdDrawthings,
}));

const pollinations = express.Router();

pollinations.post('/models', async (request, response) => {
    try {
        await guardSdSavedSecretUrl(request, [SECRET_KEYS.POLLINATIONS], { officialOrigin: 'https://gen.pollinations.ai' });
        const customApiUrl = resolveSdApiUrl(request.body);
        const key = resolveSdSecret({ body: request.body, user: request.user }, [SECRET_KEYS.POLLINATIONS], { allowEmpty: true });
        const proxyFetch = createProxyBoundFetch(fetch, createRequestProxyAgent(request.body?.network_proxy));
        const modelsUrl = customApiUrl
            ? normalizeModelsUrl(customApiUrl)
            : 'https://gen.pollinations.ai/image/models';
        const result = await proxyFetch(modelsUrl, {
            method: 'GET',
            headers: key ? { 'Authorization': `Bearer ${key}` } : {},
        });

        if (!result.ok) {
            console.warn('Pollinations returned an error.', result.status, result.statusText);
            throw new Error('Pollinations request failed.');
        }

        const data = await result.json();
        const items = Array.isArray(data) ? data : (Array.isArray(data?.data) ? data.data : null);

        if (!items) {
            console.warn('Pollinations returned invalid data.');
            throw new Error('Pollinations request failed.');
        }

        const models = items
            .map(x => String(x?.name || x?.id || '').trim())
            .filter(Boolean)
            .map(name => ({ value: name, text: name }));
        return response.send(models);
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

pollinations.post('/generate', (req, res) => runGuardedSdDispatch(req, res, {
    endpoint: 'sd/pollinations',
    select: () => dispatchSdPollinations,
    primaryKeys: [SECRET_KEYS.POLLINATIONS],
    officialOrigin: 'https://gen.pollinations.ai',
}));

const stability = express.Router();

stability.post('/generate', (req, res) => runLukerDispatch(req, res, {
    endpoint: 'sd/stability',
    select: () => dispatchSdStability,
}));

const huggingface = express.Router();

huggingface.post('/generate', (req, res) => runLukerDispatch(req, res, {
    endpoint: 'sd/huggingface',
    select: () => dispatchSdHuggingface,
}));

const electronhub = express.Router();

electronhub.post('/models', async (request, response) => {
    try {
        await guardSdSavedSecretUrl(request, [SECRET_KEYS.ELECTRONHUB], { officialOrigin: 'https://api.electronhub.ai' });
        const customApiUrl = resolveSdApiUrl(request.body);
        const key = resolveSdSecret({ body: request.body, user: request.user }, [SECRET_KEYS.ELECTRONHUB], { allowEmpty: Boolean(customApiUrl) });
        const proxyFetch = createProxyBoundFetch(fetch, createRequestProxyAgent(request.body?.network_proxy));
        const modelsUrl = normalizeModelsUrl(customApiUrl || 'https://api.electronhub.ai/v1');

        const modelsResponse = await proxyFetch(modelsUrl, {
            method: 'GET',
            headers: {
                ...(key ? { 'Authorization': `Bearer ${key}` } : {}),
                'Content-Type': 'application/json',
            },
        });

        if (!modelsResponse.ok) {
            console.warn('Electron Hub returned an error.');
            return response.sendStatus(500);
        }

        /** @type {any} */
        const data = await modelsResponse.json();

        if (!Array.isArray(data?.data)) {
            console.warn('Electron Hub returned invalid data.');
            return response.sendStatus(500);
        }

        const models = data.data
            .filter(x => x && Array.isArray(x.endpoints) && x.endpoints.includes('/v1/images/generations'))
            .map(x => ({ ...x, value: x.id, text: x.name }));
        return response.send(models);
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error(error);
        return response.status(400).send(String(error?.message || error));
    }
});

electronhub.post('/generate', (req, res) => runGuardedSdDispatch(req, res, {
    endpoint: 'sd/electronhub',
    select: () => dispatchSdElectronHub,
    primaryKeys: [SECRET_KEYS.ELECTRONHUB],
    officialOrigin: 'https://api.electronhub.ai',
}));

electronhub.post('/sizes', async (request, response) => {
    try {
        const proxyFetch = createProxyBoundFetch(fetch, createRequestProxyAgent(request.body?.network_proxy));
        const modelsUrl = normalizeModelsUrl(resolveSdApiUrl(request.body) || 'https://api.electronhub.ai/v1');
        const result = await proxyFetch(`${modelsUrl}/${request.body.model}`, {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json',
            },
        });

        if (!result.ok) {
            console.warn('Electron Hub returned an error.');
            return response.sendStatus(500);
        }

        /** @type {any} */
        const data = await result.json();

        const sizes = data.sizes;

        if (!sizes) {
            console.warn('Electron Hub returned invalid data.');
            return response.sendStatus(500);
        }

        return response.send({ sizes });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

const chutes = express.Router();

chutes.post('/models', async (request, response) => {
    try {
        await guardSdSavedSecretUrl(request, [SECRET_KEYS.CHUTES], {
            officialOrigin: ['https://image.chutes.ai', 'https://api.chutes.ai'],
        });
        const customApiUrl = resolveSdApiUrl(request.body);
        const key = resolveSdSecret(
            { body: request.body, user: request.user },
            [SECRET_KEYS.CHUTES],
            { allowEmpty: Boolean(customApiUrl) },
        );
        const proxyFetch = createProxyBoundFetch(fetch, createRequestProxyAgent(request.body?.network_proxy));
        const modelsUrl = customApiUrl
            ? normalizeModelsUrl(customApiUrl)
            : 'https://api.chutes.ai/chutes/?template=diffusion&include_public=true&limit=999';

        const modelsResponse = await proxyFetch(modelsUrl, {
            method: 'GET',
            headers: {
                ...(key ? { 'Authorization': `Bearer ${key}` } : {}),
                'Content-Type': 'application/json',
            },
        });

        if (!modelsResponse.ok) {
            console.warn('Chutes returned an error.');
            return response.sendStatus(500);
        }

        const data = await modelsResponse.json();
        const items = Array.isArray(data?.items)
            ? data.items
            : (Array.isArray(data?.data) ? data.data : []);
        const models = items
            .map(x => {
                const name = String(x?.name || x?.slug || x?.id || '').trim();
                const id = String(x?.name || x?.id || x?.slug || '').trim();
                return id ? { value: id, text: name || id } : null;
            })
            .filter(Boolean)
            .sort((a, b) => a.text.localeCompare(b.text));
        return response.send(models);
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error(error);
        return response.status(400).send(String(error?.message || error));
    }
});

chutes.post('/generate', (req, res) => runGuardedSdDispatch(req, res, {
    endpoint: 'sd/chutes',
    select: () => dispatchSdChutes,
    primaryKeys: [SECRET_KEYS.CHUTES],
    officialOrigin: ['https://image.chutes.ai', 'https://api.chutes.ai'],
}));

const nanogpt = express.Router();

nanogpt.post('/models', async (request, response) => {
    try {
        await guardSdSavedSecretUrl(request, [SECRET_KEYS.NANOGPT], { officialOrigin: ['https://nano-gpt.com', 'https://api.nano-gpt.com'] });
        const customApiUrl = resolveSdApiUrl(request.body);
        const key = resolveSdSecret({ body: request.body, user: request.user }, [SECRET_KEYS.NANOGPT], { allowEmpty: Boolean(customApiUrl) });
        const proxyFetch = createProxyBoundFetch(fetch, createRequestProxyAgent(request.body?.network_proxy));
        const rawBase = customApiUrl.replace(/\/+$/, '').replace(/\/v1(?:\/chat\/completions)?$/i, '');
        const modelsUrl = rawBase ? (rawBase.endsWith('/api') ? `${rawBase}/models` : `${rawBase}/api/models`) : `${NANOGPT_HOST}/api/models`;

        const modelsResponse = await proxyFetch(modelsUrl, {
            method: 'GET',
            headers: {
                ...(key ? { 'x-api-key': key } : {}),
                'Content-Type': 'application/json',
            },
        });

        if (!modelsResponse.ok) {
            console.warn('NanoGPT returned an error.');
            return response.sendStatus(500);
        }

        /** @type {any} */
        const data = await modelsResponse.json();
        const imageModels = data?.models?.image;

        if (!imageModels || typeof imageModels !== 'object') {
            console.warn('NanoGPT returned invalid data.');
            return response.sendStatus(500);
        }

        const models = Object.values(imageModels).map(x => ({ value: x.model, text: x.name }));
        return response.send(models);
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error(error);
        return response.status(400).send(String(error?.message || error));
    }
});

nanogpt.post('/generate', (req, res) => runGuardedSdDispatch(req, res, {
    endpoint: 'sd/nanogpt',
    select: () => dispatchSdNanoGpt,
    primaryKeys: [SECRET_KEYS.NANOGPT],
    officialOrigin: ['https://nano-gpt.com', 'https://api.nano-gpt.com'],
}));

const bfl = express.Router();

bfl.post('/generate', (req, res) => runGuardedSdDispatch(req, res, {
    endpoint: 'sd/bfl',
    select: () => dispatchSdBfl,
    primaryKeys: [SECRET_KEYS.BFL],
    officialOrigin: ['https://api.bfl.ai', 'https://api.us1.bfl.ai', 'https://api.eu1.bfl.ai'],
}));

const falai = express.Router();

falai.post('/models', async (_request, response) => {
    try {
        const modelsUrl = new URL('https://fal.ai/api/models?categories=text-to-image');
        let page = 1;
        /** @type {any} */
        let modelsResponse;
        let models = [];

        do {
            modelsUrl.searchParams.set('page', page.toString());
            const result = await fetch(modelsUrl);

            if (!result.ok) {
                console.warn('FAL.AI returned an error.', result.status, result.statusText);
                throw new Error('FAL.AI request failed.');
            }

            modelsResponse = await result.json();
            if (!('items' in modelsResponse) || !Array.isArray(modelsResponse.items)) {
                console.warn('FAL.AI returned invalid data.');
                throw new Error('FAL.AI request failed.');
            }

            models = models.concat(
                modelsResponse.items.filter(
                    x => (
                        !x.title.toLowerCase().includes('inpainting') &&
                        !x.title.toLowerCase().includes('control') &&
                        !x.title.toLowerCase().includes('upscale') &&
                        !x.title.toLowerCase().includes('lora')
                    ),
                ),
            );

            page = modelsResponse.page + 1;
        } while (modelsResponse != null && page < modelsResponse.pages);

        const modelOptions = models
            .sort((a, b) => a.title.localeCompare(b.title))
            .map(x => ({ value: x.modelUrl.split('fal-ai/')[1], text: x.title }))
            .map(x => ({ ...x, text: `${x.text} (${x.value})` }));
        return response.send(modelOptions);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

falai.post('/generate', (req, res) => runGuardedSdDispatch(req, res, {
    endpoint: 'sd/falai',
    select: () => dispatchSdFalai,
    primaryKeys: [SECRET_KEYS.FALAI],
    officialOrigin: ['https://queue.fal.run', 'https://fal.run'],
}));

const xai = express.Router();

xai.post('/generate', (req, res) => runGuardedSdDispatch(req, res, {
    endpoint: 'sd/xai',
    select: () => dispatchSdXai,
    primaryKeys: [SECRET_KEYS.XAI],
    officialOrigin: 'https://api.x.ai',
}));

const aimlapi = express.Router();

aimlapi.post('/models', async (request, response) => {
    try {
        await guardSdSavedSecretUrl(request, [SECRET_KEYS.AIMLAPI], { officialOrigin: 'https://api.aimlapi.com' });
        const customApiUrl = resolveSdApiUrl(request.body);
        const key = resolveSdSecret({ body: request.body, user: request.user }, [SECRET_KEYS.AIMLAPI], { allowEmpty: Boolean(customApiUrl) });
        const proxyFetch = createProxyBoundFetch(fetch, createRequestProxyAgent(request.body?.network_proxy));
        const modelsUrl = normalizeModelsUrl(customApiUrl || 'https://api.aimlapi.com/v1');

        const modelsResponse = await proxyFetch(modelsUrl, {
            method: 'GET',
            headers: {
                ...(key ? { Authorization: `Bearer ${key}` } : {}),
            },
        });

        if (!modelsResponse.ok) {
            console.warn('AI/ML API returned an error.');
            return response.sendStatus(500);
        }

        /** @type {any} */
        const data = await modelsResponse.json();
        const models = (data.data || [])
            .filter(model =>
                model.type === 'image' &&
                model.id !== 'triposr' &&
                model.id !== 'flux/dev/image-to-image',
            )
            .map(model => ({
                value: model.id,
                text: model.info?.name || model.id,
            }));

        return response.send({ data: models });
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error(error);
        return response.status(400).send(String(error?.message || error));
    }
});

aimlapi.post('/generate-image', (req, res) => runGuardedSdDispatch(req, res, {
    endpoint: 'sd/aimlapi',
    select: () => dispatchSdAimlapi,
    primaryKeys: [SECRET_KEYS.AIMLAPI],
    officialOrigin: 'https://api.aimlapi.com',
}));

const customOpenai = express.Router();

customOpenai.post('/models', async (request, response) => {
    try {
        const url = resolveSdApiUrl(request.body) || String(request.body?.url || '').trim();

        if (!isWebUrl(url)) {
            console.warn('Custom OpenAI-compatible endpoint: invalid URL.');
            return response.sendStatus(400);
        }

        const key = resolveSdSecret({ body: request.body, user: request.user }, [SECRET_KEYS.CUSTOM_OPENAI_SD], {
            allowEmpty: true,
            includeAllChatKeys: true,
        });
        if (key && !String(request.body?.reverse_proxy || '').trim()) {
            await assertSavedSecretAllowedForUrl(request, {
                targetUrl: url,
                officialOrigin: '',
                mode: 'media',
            });
        }
        const proxyFetch = createProxyBoundFetch(fetch, createRequestProxyAgent(request.body?.network_proxy));

        const modelsResponse = await proxyFetch(urlJoin(url, '/models'), {
            method: 'GET',
            headers: key ? { Authorization: `Bearer ${key}` } : {},
        });

        if (!modelsResponse.ok) {
            console.warn('Custom OpenAI-compatible endpoint returned an error while listing models.');
            return response.sendStatus(500);
        }

        /** @type {any} */
        const data = await modelsResponse.json();
        const models = (data.data || [])
            .filter(model => !model.type || model.type === 'image')
            .map(model => ({ value: model.id, text: model.name || model.id }));

        return response.send({ data: models });
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

customOpenai.post('/generate', async (req, res) => {
    try {
        const url = resolveSdApiUrl(req.body) || String(req.body?.url || '').trim();
        if (!isWebUrl(url)) {
            console.warn('Custom OpenAI-compatible endpoint: invalid URL.');
            return res.sendStatus(400);
        }
        if (!String(req.body?.reverse_proxy || '').trim()) {
            const key = resolveSdSecret({ body: req.body, user: req.user }, [SECRET_KEYS.CUSTOM_OPENAI_SD], {
                allowEmpty: true,
                includeAllChatKeys: true,
            });
            if (key) {
                await assertSavedSecretAllowedForUrl(req, {
                    targetUrl: url,
                    officialOrigin: '',
                    mode: 'media',
                });
            }
        }
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return res.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error(error);
        return res.sendStatus(500);
    }
    return runLukerDispatch(req, res, {
        endpoint: 'sd/custom_openai',
        select: () => dispatchSdCustomOpenai,
    });
});

const zai = express.Router();

zai.post('/generate', (req, res) => runGuardedSdDispatch(req, res, {
    endpoint: 'sd/zai',
    select: () => dispatchSdZai,
    primaryKeys: [SECRET_KEYS.ZAI],
    officialOrigin: ['https://api.z.ai', 'https://open.bigmodel.cn'],
}));

function resolveZaiVideoBaseUrl(rawApiUrl) {
    const trimmed = String(rawApiUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) {
        return 'https://api.z.ai/api/paas/v4';
    }
    return trimmed
        .replace(/\/videos\/generations$/i, '')
        .replace(/\/images\/generations$/i, '')
        .replace(/\/chat\/completions$/i, '');
}

zai.post('/generate-video', async (request, response) => {
    const controller = new AbortController();
    const onResponseClose = () => {
        if (!response.writableEnded) {
            controller.abort();
        }
    };
    response.on('close', onResponseClose);

    try {
        await guardSdSavedSecretUrl(request, [SECRET_KEYS.ZAI], {
            officialOrigin: ['https://api.z.ai', 'https://open.bigmodel.cn'],
        });
        const customApiUrl = resolveSdApiUrl(request.body);
        const key = resolveSdSecret({ body: request.body, user: request.user }, [SECRET_KEYS.ZAI], {
            allowEmpty: Boolean(customApiUrl),
        });
        const proxyFetch = createProxyBoundFetch(fetch, createRequestProxyAgent(request.body?.network_proxy));
        const videoBaseUrl = resolveZaiVideoBaseUrl(customApiUrl);
        const generateUrl = `${videoBaseUrl}/videos/generations`;

        console.debug('Z.AI video request:', request.body);

        const generateResponse = await proxyFetch(generateUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(key ? { 'Authorization': `Bearer ${key}` } : {}),
            },
            body: JSON.stringify({
                prompt: request.body.prompt,
                model: request.body.model,
                quality: request.body.quality,
                size: request.body.size,
                aspect_ratio: request.body.aspect_ratio,
            }),
            signal: controller.signal,
        });

        if (!generateResponse.ok) {
            const text = await generateResponse.text();
            console.warn('Z.AI returned an error.', text);
            return response.sendStatus(500);
        }

        /** @type {any} */
        const data = await generateResponse.json();
        console.debug('Z.AI video response:', data);

        // Poll until upstream reaches a terminal state or the caller disconnects.
        let attempt = 0;
        while (true) {
            await abortableDelay(5000, controller.signal);
            attempt += 1;
            console.debug(`Polling Z.AI video job ${data.id}, attempt ${attempt}`);

            const pollResponse = await proxyFetch(`${videoBaseUrl}/async-result/${data.id}`, {
                method: 'GET',
                headers: {
                    ...(key ? { 'Authorization': `Bearer ${key}` } : {}),
                },
                signal: controller.signal,
            });

            if (!pollResponse.ok) {
                const text = await pollResponse.text();
                console.warn('Z.AI video job polling failed', pollResponse.statusText, text);
                return response.status(500).send(text);
            }

            /** @type {any} */
            const pollResult = await pollResponse.json();
            console.debug(`Z.AI video job status: ${pollResult.task_status}`);

            if (pollResult.task_status === 'FAIL') {
                console.warn('Z.AI video generation failed', pollResult);
                return response.status(500).send('Video generation failed');
            }

            if (pollResult.task_status === 'SUCCESS') {
                console.debug('Z.AI video generation succeeded', pollResult);
                const url = pollResult?.video_result?.[0]?.url;

                if (!url || !isWebUrl(url)) {
                    console.warn('Z.AI returned an invalid video URL.');
                    return response.sendStatus(500);
                }

                const contentResponse = await fetchGeneratedMediaResponse(url, generateUrl, null, {
                    fetchFn: proxyFetch,
                    signal: controller.signal,
                    networkProxy: request.body?.network_proxy,
                });
                if (!contentResponse.ok) {
                    const text = await contentResponse.text();
                    console.warn('Z.AI video content fetch failed', contentResponse.statusText, text);
                    return response.status(500).send(text);
                }

                const contentBuffer = await contentResponse.arrayBuffer();
                return response.send({ format: 'mp4', video: Buffer.from(contentBuffer).toString('base64') });
            }
        }
    } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) {
            console.info('Z.AI video generation aborted by client');
            if (!response.writableEnded && !response.destroyed) {
                response.status(499).end();
            }
            return;
        }
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error(error);
        return response.sendStatus(500);
    } finally {
        response.off('close', onResponseClose);
    }
});

const workersai = express.Router();

function resolveWorkersAiModelsUrl(customApiUrl, accountId) {
    const trimmed = String(customApiUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) {
        const url = new URL(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/models/search`);
        url.searchParams.set('task', 'Text-to-Image');
        url.searchParams.set('per_page', '1000');
        return url.toString();
    }
    const stripped = trimmed
        .replace(/\/ai\/run(?:\/.*)?$/i, '/ai')
        .replace(/\/ai\/v1(?:\/.*)?$/i, '/ai')
        .replace(/\/v1\/chat\/completions$/i, '/v1')
        .replace(/\/v1\/images\/generations$/i, '/v1');
    if (/\/ai\/models\/search$/i.test(stripped)) {
        const url = new URL(stripped);
        url.searchParams.set('task', 'Text-to-Image');
        url.searchParams.set('per_page', '1000');
        return url.toString();
    }
    if (/\/accounts\/[^/]+\/ai$/i.test(stripped)) {
        const url = new URL(`${stripped}/models/search`);
        url.searchParams.set('task', 'Text-to-Image');
        url.searchParams.set('per_page', '1000');
        return url.toString();
    }
    if (/\/accounts\/[^/]+$/i.test(stripped)) {
        const url = new URL(`${stripped}/ai/models/search`);
        url.searchParams.set('task', 'Text-to-Image');
        url.searchParams.set('per_page', '1000');
        return url.toString();
    }
    if (accountId) {
        const clientBase = /\/client\/v4$/i.test(stripped) ? stripped : `${stripped}/client/v4`;
        const url = new URL(`${clientBase}/accounts/${encodeURIComponent(accountId)}/ai/models/search`);
        url.searchParams.set('task', 'Text-to-Image');
        url.searchParams.set('per_page', '1000');
        return url.toString();
    }
    return normalizeModelsUrl(stripped);
}

workersai.post('/models', async (request, response) => {
    try {
        await guardSdSavedSecretUrl(request, [SECRET_KEYS.WORKERS_AI], {
            officialOrigin: 'https://api.cloudflare.com',
        });
        const customApiUrl = resolveSdApiUrl(request.body);
        const key = resolveSdSecret(
            { body: request.body, user: request.user },
            [SECRET_KEYS.WORKERS_AI],
            { allowEmpty: Boolean(customApiUrl) },
        );

        const accountId = String(request.body.account_id || '').trim();
        if (!accountId && !customApiUrl) {
            console.warn('Cloudflare Workers AI Account ID not found.');
            return response.sendStatus(400);
        }

        const apiUrl = resolveWorkersAiModelsUrl(customApiUrl, accountId);
        const proxyFetch = createProxyBoundFetch(fetch, createRequestProxyAgent(request.body?.network_proxy));
        const result = await proxyFetch(apiUrl, {
            method: 'GET',
            headers: key ? { 'Authorization': `Bearer ${key}` } : {},
        });

        if (!result.ok) {
            console.warn('Cloudflare Workers AI returned an error.', result.statusText);
            return response.sendStatus(500);
        }

        /** @type {any} */
        const data = await result.json();
        const items = Array.isArray(data?.result)
            ? data.result
            : (Array.isArray(data?.data) ? data.data : null);

        if ((data?.success === false) || !Array.isArray(items)) {
            console.warn('Cloudflare Workers AI returned invalid data.');
            return response.sendStatus(500);
        }

        const models = items
            .map(x => String(x?.name || x?.id || '').trim())
            .filter(Boolean)
            .map(name => ({ value: name, text: name }));
        return response.send(models);
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

workersai.post('/generate', (req, res) => runGuardedSdDispatch(req, res, {
    endpoint: 'sd/workersai',
    select: () => dispatchSdWorkersai,
    primaryKeys: [SECRET_KEYS.WORKERS_AI],
    officialOrigin: 'https://api.cloudflare.com',
}));

const minimax = express.Router();

minimax.post('/generate', (req, res) => runGuardedSdDispatch(req, res, {
    endpoint: 'sd/minimax',
    select: () => dispatchSdMinimax,
    primaryKeys: [SECRET_KEYS.MINIMAX],
    officialOrigin: ['https://api.minimax.io', 'https://api.minimaxi.com'],
}));

const chatImage = express.Router();

chatImage.post('/models', async (request, response) => {
    try {
        await guardSdSavedSecretUrl(request, [SECRET_KEYS.CUSTOM], {
            officialOrigin: 'https://api.openai.com',
            includeAllChatKeys: true,
        });
        const key = resolveSdSecret({ body: request.body, user: request.user }, [SECRET_KEYS.CUSTOM], {
            allowEmpty: true,
            includeAllChatKeys: true,
        });
        const modelsUrl = normalizeModelsUrl(resolveSdApiUrl(request.body) || 'https://api.openai.com/v1');
        const proxyFetch = createProxyBoundFetch(fetch, createRequestProxyAgent(request.body?.network_proxy));
        const headers = {};
        if (key) {
            headers['Authorization'] = `Bearer ${key}`;
        }
        const result = await proxyFetch(modelsUrl, { method: 'GET', headers });
        if (!result.ok) {
            return response.status(result.status).send(await result.text());
        }
        const data = await result.json();
        const items = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
        const models = items
            .map(entry => String(entry?.id || entry?.name || '').trim())
            .filter(Boolean)
            .map(id => ({ value: id, text: id }));
        return response.send(models);
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return response.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error('Chat image models fetch failed:', error);
        return response.status(400).send(String(error?.message || error));
    }
});

chatImage.post('/generate', (req, res) => runGuardedSdDispatch(req, res, {
    endpoint: 'sd/chat_image',
    select: () => dispatchSdChatImage,
    primaryKeys: [SECRET_KEYS.CUSTOM],
    officialOrigin: 'https://api.openai.com',
    includeAllChatKeys: true,
}));

router.use('/comfy', comfy);
router.use('/comfyrunpod', comfyRunPod);
router.use('/together', together);
router.use('/sdcpp', sdcpp);
router.use('/drawthings', drawthings);
router.use('/pollinations', pollinations);
router.use('/stability', stability);
router.use('/huggingface', huggingface);
router.use('/chutes', chutes);
router.use('/electronhub', electronhub);
router.use('/nanogpt', nanogpt);
router.use('/bfl', bfl);
router.use('/falai', falai);
router.use('/xai', xai);
router.use('/aimlapi', aimlapi);
router.use('/custom-openai', customOpenai);
router.use('/zai', zai);
router.use('/workersai', workersai);
router.use('/minimax', minimax);
router.use('/chat-image', chatImage);
