// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for ComfyUI. Extracted from
// src/endpoints/stable-diffusion.js:703-792 (`/generate`) plus the
// `waitForComfyCompletion` helper at :576-701.
//
// Consumes a DispatchContext and emits chunk/end/error events; never
// touches Express request/response or the request socket.
//
// Preserved from the legacy handler:
//   • Submit prompt to `${baseUrl}/prompt` with a generated clientId
//     (attached to promptBody.client_id) so the internal WebSocket can
//     receive execution status messages.
//   • Wait for completion via a WebSocket to `${wsBase}/ws?clientId=…`
//     with up to WS_MAX_RETRIES auto-reconnects; check
//     `${baseUrl}/history/${promptId}` on every open and fall back to
//     polling it on WS failure.
//   • On abort, fire-and-forget POST to `${baseUrl}/interrupt` and call
//     ctx.inspection.abort() (replaces the legacy request.socket poking).
//   • On success fetch `${baseUrl}/view?filename=…&subfolder=…&type=…`,
//     base64-encode, and emit `{format, data}` JSON.

import crypto from 'node:crypto';
import mime from 'mime-types';
import urlJoin from 'url-join';
import WebSocketLib from 'ws';
import { getBasicAuthHeader, tryParse } from '../../../util.js';
import { loadReferenceInputs } from '../../../media-input-loader.js';
import { extractImageMeta } from '../../../request-inspector.js';
import { abortableDelay } from '../../../endpoints/backends/model-list-probe-utils.js';
import { encodeMultipartFormData } from '../../../net/multipart.js';
import { handleSdDispatchError } from './sd-auth.js';
import path from 'node:path';

export async function uploadComfyReferences({ directories, baseUrl, auth, references, fetchFn, signal }) {
    const loadedRefs = await loadReferenceInputs(directories, references);
    if (loadedRefs.length === 0) {
        return [];
    }
    const cleanBase = String(baseUrl || '').trim();
    if (!cleanBase) {
        throw new Error('ComfyUI server URL is required to upload reference images.');
    }
    const uploadUrl = new URL(urlJoin(cleanBase, '/upload/image'));
    const authHeader = auth ? getBasicAuthHeader(auth) : '';
    const filenames = [];

    for (let i = 0; i < loadedRefs.length; i++) {
        const ref = loadedRefs[i];
        const ext = mime.extension(ref.mimeType) || 'png';
        const safeExt = ext === 'jpeg' ? 'jpg' : ext;
        const hashPrefix = String(ref.sha256 || i).slice(0, 12);
        const { body: multipartBody, headers: multipartHeaders } = encodeMultipartFormData([
            { name: 'overwrite', value: 'true' },
            {
                name: 'image',
                buffer: ref.buffer,
                filename: `luker_ref_${hashPrefix}.${safeExt}`,
                contentType: ref.mimeType,
            },
        ]);

        const headers = { ...multipartHeaders };
        if (authHeader) {
            headers['Authorization'] = authHeader;
        }

        const resp = await fetchFn(uploadUrl, {
            method: 'POST',
            headers,
            body: multipartBody,
            signal,
        });
        if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            throw new Error(`ComfyUI /upload/image failed (${resp.status}): ${errText}`);
        }
        const data = await resp.json();
        const remoteName = String(data?.name || '').trim();
        if (!remoteName) {
            throw new Error('ComfyUI /upload/image did not return a filename.');
        }
        const subfolder = String(data?.subfolder || '').trim().replace(/^\/+|\/+$/g, '');
        filenames.push(subfolder ? `${subfolder}/${remoteName}` : remoteName);
    }

    return filenames;
}

const POLL_INTERVAL_MS = 2000;
const POLL_RETRY_MAX = 3;
const WS_MAX_RETRIES = 3;
const WS_RETRY_DELAY_MS = 2000;
const WS_OPEN_TIMEOUT_MS = 5000;

/**
 * Wait for prompt completion using execution events or history polling.
 */
async function waitForComfyCompletion(baseUrl, promptId, clientId, signal, ctxFetch, WebSocketCtor = WebSocketLib, authHeader = '') {
    const parsedBase = new URL(baseUrl);
    const wsProtocol = parsedBase.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProtocol}//${parsedBase.host}/ws?clientId=${clientId}`;
    const historyUrl = new URL(urlJoin(baseUrl, `/history/${promptId}`));

    async function isInHistory() {
        const result = await ctxFetch(historyUrl, {
            signal,
            ...(authHeader ? { headers: { 'Authorization': authHeader } } : {}),
        });
        if (!result.ok) throw new Error(`HTTP ${result.status}`);
        /** @type {any} */
        const history = await result.json();
        return Boolean(history[promptId]);
    }

    for (let attempt = 0; attempt <= WS_MAX_RETRIES; attempt++) {
        if (signal?.aborted) throw new Error('Aborted');

        try {
            const ws = new WebSocketCtor(wsUrl);

            const result = await new Promise((resolve, reject) => {
                function cleanup() {
                    clearTimeout(openTimeout);
                    signal?.removeEventListener('abort', onAbort);
                }
                function fail(error) {
                    cleanup();
                    ws.close();
                    reject(error);
                }
                function onAbort() {
                    fail(new Error('Aborted'));
                }
                const openTimeout = setTimeout(() => {
                    cleanup();
                    ws.terminate();
                    reject(new Error('WS open timeout'));
                }, WS_OPEN_TIMEOUT_MS);
                function done() {
                    cleanup();
                    ws.close();
                    resolve('done');
                }
                ws.on('open', () => {
                    clearTimeout(openTimeout);
                    // ComfyUI does not replay events, so the job may have ended before this socket opened.
                    isInHistory().then((finished) => finished && done(), (error) => {
                        console.debug(`[ComfyUI] History check failed: ${error.message}`);
                    });
                    if (attempt > 0) {
                        console.debug(`[ComfyUI] WebSocket reconnected (attempt ${attempt + 1})`);
                    } else {
                        console.debug('[ComfyUI] WebSocket connected, waiting for completion...');
                    }
                });

                if (signal) {
                    signal.addEventListener('abort', onAbort, { once: true });
                }

                ws.on('message', (rawData) => {
                    if (typeof rawData !== 'string' && !Buffer.isBuffer(rawData)) return;
                    let msg;
                    try { msg = JSON.parse(rawData.toString()); } catch { return; }

                    if (msg.type === 'executing' && msg.data?.prompt_id === promptId && msg.data?.node === null) {
                        done();
                    } else if (msg.type === 'execution_error' && msg.data?.prompt_id === promptId) {
                        const d = msg.data;
                        fail(new Error(`ComfyUI generation failed.\n\n${d.node_type || 'Unknown'} [${d.node_id || '?'}] ${d.exception_type || 'Error'}: ${d.exception_message || 'Unknown error'}`));
                    }
                });

                ws.on('error', fail);
                ws.on('close', (code) => {
                    cleanup();
                    reject(new Error(`ComfyUI WebSocket closed (code: ${code})`));
                });
            });

            if (result === 'done') return;
        } catch (wsError) {
            const isRetryable = wsError.message?.includes('WebSocket closed') || wsError.message?.includes('WS open timeout');
            if (!isRetryable || wsError.message === 'Aborted') {
                throw wsError;
            }

            if (attempt < WS_MAX_RETRIES) {
                console.debug(`[ComfyUI] WebSocket dropped (${wsError.message}), retrying in ${WS_RETRY_DELAY_MS}ms (${attempt + 1}/${WS_MAX_RETRIES})...`);
                await abortableDelay(WS_RETRY_DELAY_MS, signal);
            } else {
                console.debug(`[ComfyUI] WebSocket failed after ${WS_MAX_RETRIES + 1} attempts, falling back to polling`);
            }
        }
    }

    // Polling fallback
    console.debug('[ComfyUI] Using polling fallback (2s interval)...');

    while (!signal?.aborted) {
        let lastError = null;
        for (let retry = 0; retry < POLL_RETRY_MAX; retry++) {
            try {
                if (await isInHistory()) return;
                break;
            } catch (err) {
                lastError = err;
                if (err.name === 'AbortError' || signal?.aborted) throw err;
                if (retry < POLL_RETRY_MAX - 1) await abortableDelay(500, signal);
            }
        }
        if (lastError && lastError.name !== 'AbortError') {
            console.warn(`[ComfyUI] Poll attempt failed: ${lastError.message}, will retry...`);
        }
        await abortableDelay(POLL_INTERVAL_MS, signal);
    }
    throw new Error('Aborted');
}

/**
 * @param {object} ctx DispatchContext
 * @returns {Promise<void>}
 */
export async function dispatchSdComfy(ctx) {
    const body = ctx.body || {};
    ctx.inspection.startImage(extractImageMeta('comfyui', body));

    let settled = false;
    let onAbort = null;

    try {
        const clientId = crypto.randomUUID();
        const baseUrl = body.url;
        const authHeader = body.auth ? getBasicAuthHeader(body.auth) : '';

        const promptUrl = new URL(urlJoin(baseUrl, '/prompt'));
        const promptBody = JSON.parse(body.prompt);
        promptBody.client_id = clientId;
        ctx.inspection.attach(promptUrl, body.auth || '');

        // Wire explicit abort signal -> POST /interrupt + inspection abort
        // BEFORE submitting /prompt so early cancellation still interrupts the
        // remote GPU job once baseUrl is known.
        onAbort = () => {
            if (!settled) {
                try {
                    const interruptUrl = new URL(urlJoin(baseUrl, '/interrupt'));
                    ctx.fetch(interruptUrl, {
                        method: 'POST',
                        ...(authHeader ? { headers: { 'Authorization': authHeader } } : {}),
                    }).catch(() => {});
                } catch { /* ignore */ }
                try { ctx.inspection.abort(); } catch { /* ignore */ }
            }
        };
        if (ctx.signal.aborted) {
            onAbort();
        } else {
            ctx.signal.addEventListener('abort', onAbort, { once: true });
        }

        const promptResult = await ctx.fetch(promptUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(authHeader ? { 'Authorization': authHeader } : {}),
            },
            body: JSON.stringify(promptBody),
            signal: ctx.signal,
        });

        // Architectural contract: every dispatch emits a single head frame
        // immediately after the upstream fetch resolves, regardless of
        // status. The WebSocket delivery layer (ws-delivery) uses head to
        // release the client-side `await headPromise`; without it the
        // client hangs on subscribe races with setImmediate dispatch.
        // Only the initial /prompt fetch emits head; the /history and
        // /view image-download fetches, the /interrupt fire-and-forget,
        // and the internal ComfyUI WebSocket are all internal.
        ctx.emit.head({ status: promptResult.status, headers: promptResult.headers });

        if (!promptResult.ok) {
            const text = await promptResult.text().catch(() => '');
            const err = new Error('ComfyUI returned an error.');
            err.cause = tryParse(text);
            // Surface upstream status + body to the client via chunk + end
            // (head already emitted above). Client sees
            // Response.status=<upstream> and Response.body readable so
            // callers can do `await response.text()` or
            // `await response.json()` for structured error inspection.
            ctx.inspection.failImage(err, promptResult.status ?? 500);
            if (text) {
                ctx.emit.chunk(new TextEncoder().encode(text));
            }
            ctx.emit.end();
            return;
        }

        /** @type {any} */
        const promptData = await promptResult.json();
        const promptId = promptData.prompt_id;

        await waitForComfyCompletion(baseUrl, promptId, clientId, ctx.signal, ctx.fetch, ctx.WebSocket, authHeader);
        settled = true;

        const historyUrl = new URL(urlJoin(baseUrl, `/history/${promptId}`));
        const historyResult = await ctx.fetch(historyUrl, {
            signal: ctx.signal,
            ...(authHeader ? { headers: { 'Authorization': authHeader } } : {}),
        });
        if (!historyResult.ok) {
            throw new Error('ComfyUI returned an error fetching history.');
        }
        /** @type {any} */
        const historyData = await historyResult.json();
        const historyItem = historyData[promptId];
        if (!historyItem) {
            throw new Error('ComfyUI history item not found after execution.');
        }

        if (historyItem.status?.status_str === 'error') {
            const errorMessages = historyItem.status?.messages
                ?.filter(it => it[0] === 'execution_error')
                .map(it => it[1])
                .map(it => `${it.node_type} [${it.node_id}] ${it.exception_type}: ${it.exception_message}`)
                .join('\n') || '';
            throw new Error(`ComfyUI generation did not succeed.\n\n${errorMessages}`.trim());
        }

        const outputs = Object.keys(historyItem.outputs).map(it => historyItem.outputs[it]);
        console.debug('ComfyUI outputs:', outputs);
        const imgInfo = outputs.map(it => it.images).filter(Array.isArray).flat()[0]
            ?? outputs.map(it => it.gifs).filter(Array.isArray).flat()[0];
        if (!imgInfo) {
            throw new Error('ComfyUI did not return any recognizable outputs.');
        }
        const imgUrl = new URL(urlJoin(baseUrl, '/view'));
        imgUrl.searchParams.set('filename', String(imgInfo.filename ?? ''));
        imgUrl.searchParams.set('subfolder', String(imgInfo.subfolder ?? ''));
        imgUrl.searchParams.set('type', String(imgInfo.type ?? ''));
        const imgResponse = await ctx.fetch(imgUrl, {
            signal: ctx.signal,
            ...(authHeader ? { headers: { 'Authorization': authHeader } } : {}),
        });
        if (!imgResponse.ok) {
            throw new Error('ComfyUI returned an error.');
        }
        const format = path.extname(imgInfo.filename).slice(1).toLowerCase() || 'png';
        const imgBuffer = await imgResponse.arrayBuffer();
        const imageData = Buffer.from(imgBuffer).toString('base64');
        ctx.inspection.completeImage({ format, sizeBytes: imgBuffer.byteLength, data: imageData });

        const payload = { format, data: imageData };
        const encoder = new TextEncoder();
        ctx.emit.chunk(encoder.encode(JSON.stringify(payload)));
        ctx.emit.end();
    } catch (error) {
        handleSdDispatchError(ctx, error, 'ComfyUI error');
    } finally {
        if (onAbort) {
            ctx.signal?.removeEventListener?.('abort', onAbort);
        }
    }
}
