// Module worker that runs tiktoken/lite (Rust -> WASM) off the main thread.
//
// Loads the 1.0 MB lite WASM binary once and fetches individual BPE rank JSON
// files from /lib/tokenizers/tiktoken/encoders/<encoding>.json on demand —
// matching the server adapter (src/tiktoken-adapter.js) and avoiding the pure-JS
// O(n^2) bytePairMerge and ~126 MB heap overhead of js-tiktoken.
//
// Uses encode_ordinary() so literal special token markers in prompts (e.g.
// <|endoftext|>, <|im_start|>) tokenize as ordinary text instead of throwing.
//
// Wire protocol mirrors tokenizer-worker.js / sentencepiece-worker.js:
//   in:  { id, op: 'countMessages', model, messages }
//        { id, op: 'countBatch',    model, messages }
//        { id, op: 'countText',     model, text }
//        { id, op: 'encode',        model, text }
//        { id, op: 'decode',        model, ids }
//   out: { id, ok: true, result }  or  { id, ok: false, error }

const TIKTOKEN_BG_URL = '/lib/tokenizers/tiktoken/lite/tiktoken_bg.js';
const TIKTOKEN_WASM_URL = '/lib/tokenizers/tiktoken/lite/tiktoken_bg.wasm';
const ENCODER_JSON_URL = encodingName => `/lib/tokenizers/tiktoken/encoders/${encodingName}.json`;

const textDecoder = new TextDecoder('utf-8');

let wasmInitPromise = null;
const encoderCache = new Map(); // encodingName -> Promise<Tiktoken>

function initWasm() {
    if (wasmInitPromise) return wasmInitPromise;
    wasmInitPromise = (async () => {
        const bg = await import(TIKTOKEN_BG_URL);
        const res = await fetch(TIKTOKEN_WASM_URL);
        if (!res.ok) {
            throw new Error(`tiktoken WASM fetch failed: ${TIKTOKEN_WASM_URL} -> ${res.status}`);
        }
        const imports = { './tiktoken_bg.js': bg };
        let instance;
        const contentType = res.headers.get('content-type') || '';
        if (typeof WebAssembly.instantiateStreaming === 'function' && contentType.includes('application/wasm')) {
            ({ instance } = await WebAssembly.instantiateStreaming(res, imports));
        } else {
            const bytes = await res.arrayBuffer();
            ({ instance } = await WebAssembly.instantiate(bytes, imports));
        }
        bg.__wbg_set_wasm(instance.exports);
        return bg;
    })();
    wasmInitPromise.catch(() => { wasmInitPromise = null; });
    return wasmInitPromise;
}

// Mirrors tiktoken/model_to_encoding.json across all 6 BPE encodings.
function modelToEncoding(model) {
    if (!model) return 'cl100k_base';
    if (model === 'gpt2') return 'gpt2';
    if (model === 'text-davinci-edit-001' || model === 'code-davinci-edit-001') return 'p50k_edit';
    if (
        model === 'text-davinci-002' || model === 'text-davinci-003'
        || model === 'davinci-codex' || model === 'cushman-codex'
        || model.startsWith('code-davinci-') || model.startsWith('code-cushman-')
    ) {
        return 'p50k_base';
    }
    if (
        model === 'text-davinci-001' || model === 'text-curie-001' || model === 'text-babbage-001' || model === 'text-ada-001'
        || model === 'davinci' || model === 'curie' || model === 'babbage' || model === 'ada'
        || model.startsWith('text-similarity-') || model.startsWith('text-search-') || model.startsWith('code-search-')
    ) {
        return 'r50k_base';
    }
    if (
        model.startsWith('gpt-4o') || model.startsWith('chatgpt-4o')
        || model.startsWith('gpt-4.1') || model.startsWith('gpt-4.5')
        || model.startsWith('o1') || model.startsWith('o3') || model.startsWith('o4')
        || model.startsWith('gpt-5') || model.startsWith('gpt-6')
    ) {
        return 'o200k_base';
    }
    if (model.startsWith('gpt-4') || model.startsWith('gpt-3.5') || model.startsWith('gpt-35-')) return 'cl100k_base';
    return 'cl100k_base';
}

function getEncoder(encodingName) {
    if (encoderCache.has(encodingName)) return encoderCache.get(encodingName);
    const promise = (async () => {
        const [bg, specRes] = await Promise.all([
            initWasm(),
            fetch(ENCODER_JSON_URL(encodingName)),
        ]);
        if (!specRes.ok) {
            throw new Error(`tiktoken encoder fetch failed: ${encodingName} -> ${specRes.status}`);
        }
        const spec = await specRes.json();
        return new bg.Tiktoken(spec.bpe_ranks, spec.special_tokens, spec.pat_str);
    })();
    encoderCache.set(encodingName, promise);
    promise.catch(() => encoderCache.delete(encodingName));
    return promise;
}

// Mirrors src/endpoints/tokenizers.js (countOpenAIMessagesTokenCount tiktoken branch).
function countMessagesWithEncoder(enc, model, messages) {
    const tokensPerName = model.includes('gpt-3.5-turbo-0301') ? -1 : 1;
    const tokensPerMessage = model.includes('gpt-3.5-turbo-0301') ? 4 : 3;
    const tokensPadding = 3;
    let n = 0;
    for (const msg of messages) {
        n += tokensPerMessage;
        for (const [k, v] of Object.entries(msg)) {
            n += enc.encode_ordinary(String(v ?? '')).length;
            if (k === 'name') n += tokensPerName;
        }
    }
    n += tokensPadding;
    if (model.includes('gpt-3.5-turbo-0301')) n += 9;
    return n;
}

async function handleCountMessages(model, messages) {
    const enc = await getEncoder(modelToEncoding(model));
    return countMessagesWithEncoder(enc, model, messages);
}

async function handleCountBatch(model, messages) {
    const enc = await getEncoder(modelToEncoding(model));
    return messages.map(msg => countMessagesWithEncoder(enc, model, [msg]));
}

async function handleCountText(model, text) {
    const enc = await getEncoder(modelToEncoding(model));
    return enc.encode_ordinary(String(text ?? '')).length;
}

async function handleEncode(model, text) {
    const enc = await getEncoder(modelToEncoding(model));
    return Array.from(enc.encode_ordinary(String(text ?? '')));
}

async function handleDecode(model, ids) {
    const enc = await getEncoder(modelToEncoding(model));
    return textDecoder.decode(enc.decode(new Uint32Array(ids)));
}

self.addEventListener('message', async (event) => {
    const data = event?.data;
    const id = Number(data?.id);
    if (!Number.isInteger(id)) return;

    try {
        let result;
        switch (data?.op) {
            case 'countMessages':
                result = await handleCountMessages(data.model, data.messages || []);
                break;
            case 'countBatch':
                result = await handleCountBatch(data.model, data.messages || []);
                break;
            case 'countText':
                result = await handleCountText(data.model, data.text);
                break;
            case 'encode':
                result = await handleEncode(data.model, data.text);
                break;
            case 'decode':
                result = await handleDecode(data.model, data.ids);
                break;
            default:
                throw new Error(`Unknown tiktoken-worker op: ${data?.op}`);
        }
        self.postMessage({ id, ok: true, result });
    } catch (error) {
        self.postMessage({ id, ok: false, error: String(error?.message || error) });
    }
});
