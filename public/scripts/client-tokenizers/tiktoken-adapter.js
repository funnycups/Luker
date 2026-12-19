// public/scripts/client-tokenizers/tiktoken-adapter.js
//
// Runs tiktoken/lite (Rust -> WASM) in a dedicated module worker
// (workers/tiktoken-worker.js), matching sentencepiece-adapter.js.
// If Web Workers or WASM are unavailable or the worker fails, this adapter
// rejects so client-tokenizers/index.js returns null and tokenizers.js routes
// through the server endpoint — never loading a second tokenizer copy onto the
// renderer main thread.

import { resolvePublicAssetUrl } from '../util/asset-url.js';

// ---- Worker bridge -------------------------------------------------------

let workerInstance = null;
let workerDisabled = false;
let workerSequence = 0;
const workerPending = new Map();

function ensureWorker() {
    if (workerDisabled || typeof Worker === 'undefined') return null;
    if (workerInstance) return workerInstance;

    try {
        workerInstance = new Worker(
            resolvePublicAssetUrl('scripts/workers/tiktoken-worker.js'),
            { type: 'module' },
        );
    } catch (error) {
        console.error('[tiktoken-adapter] Failed to spawn worker; tiktoken counts will route through the server', error);
        workerDisabled = true;
        workerInstance = null;
        return null;
    }

    workerInstance.addEventListener('message', (event) => {
        const id = Number(event?.data?.id);
        if (!Number.isInteger(id)) return;
        const pending = workerPending.get(id);
        if (!pending) return;
        workerPending.delete(id);
        if (event.data?.ok) {
            pending.resolve(event.data.result);
        } else {
            pending.reject(new Error(String(event.data?.error || 'tiktoken worker failed')));
        }
    });

    workerInstance.addEventListener('error', (event) => {
        console.error('[tiktoken-adapter] Worker crashed; tiktoken counts will route through the server', event?.error || event);
        const crashErr = event?.error || new Error('tiktoken worker crashed');
        for (const [, pending] of workerPending) {
            pending.reject(crashErr);
        }
        workerPending.clear();
        try { workerInstance?.terminate(); } catch { /* ignore */ }
        workerInstance = null;
        workerDisabled = true;
    });

    return workerInstance;
}

function callWorker(op, payload) {
    const worker = ensureWorker();
    if (!worker) return Promise.reject(new Error('tiktoken worker unavailable'));

    return new Promise((resolve, reject) => {
        const id = ++workerSequence;
        workerPending.set(id, { resolve, reject });
        try {
            worker.postMessage({ id, op, ...payload });
        } catch (error) {
            workerPending.delete(id);
            reject(error);
        }
    });
}

// ---- Public surface ------------------------------------------------------

export function countMessages(model, messages) {
    return callWorker('countMessages', { model, messages });
}

export function countBatch(model, messages) {
    return callWorker('countBatch', { model, messages });
}

export function countText(model, text) {
    return callWorker('countText', { model, text });
}

export function encode(model, text) {
    return callWorker('encode', { model, text });
}

export function decode(model, ids) {
    return callWorker('decode', { model, ids });
}

// Catch-all. tiktoken cl100k_base is what src/endpoints/tokenizers.js falls
// back to when its own getTokenizerModel() keyword table misses (see the
// generic branch at src/endpoints/tokenizers.js:996-1023 — same 3/1/3 padding,
// same encoding via getTiktokenTokenizer('gpt-3.5-turbo')). Handling the
// unknown case here keeps count-batch strictly a "client tokenizer threw"
// fallback instead of a "model name not in our keyword list" fallback, so
// ordinary sync counting for OpenAI-compatible providers stays local.
//
// Order matters in index.js's ADAPTERS: webTokenizer and sentencepiece must
// come first so canonical keys ('qwen2', 'claude', 'llama3', …) hit their
// accurate adapter; tiktoken is last so it only takes what nobody else claimed.
export function supports(model) {
    return typeof model === 'string' && model.length > 0;
}
