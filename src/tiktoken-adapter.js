import { createRequire } from 'node:module';
import { HAS_WASM } from './runtime-capabilities.js';

const require = createRequire(import.meta.url);

// tiktoken's native binding touches the WebAssembly global during module
// init, so importing it under --jitless throws before any tokenizer exists.
// Defer requiring either implementation until the first tokenizer lookup so
// servers that never tokenize avoid loading WASM or the ~28 MB js-tiktoken
// BPE tables at startup. js-tiktoken's decode() returns a string, so the
// adapter re-encodes to bytes to match the native decode() contract.
let nativeTiktoken = null;
let jsTiktoken = null;

function getNativeTiktoken() {
    if (!nativeTiktoken) {
        nativeTiktoken = require('tiktoken');
    }
    return nativeTiktoken;
}

function getJsTiktoken() {
    if (!jsTiktoken) {
        jsTiktoken = require('js-tiktoken');
    }
    return jsTiktoken;
}

/**
 * Resolves a tiktoken model id to its canonical BPE encoding name (e.g.
 * `o200k_base`, `cl100k_base`, `p50k_base`, `p50k_edit`, `r50k_base`, `gpt2`).
 * @param {string} model tiktoken model id
 * @returns {string} canonical BPE encoding name
 */
export function getTiktokenEncodingName(model) {
    if (HAS_WASM) {
        return getNativeTiktoken().get_encoding_name_for_model(model);
    }
    return getJsTiktoken().getEncodingNameForModel(model);
}

/**
 * Creates a tokenizer for a canonical BPE encoding name with the native
 * tiktoken API surface: encode() yields token ids, decode() yields UTF-8 bytes.
 * @param {string} encodingName canonical BPE encoding name
 * @returns {{ encode: (text: string) => ArrayLike<number>, decode: (tokens: ArrayLike<number>) => Uint8Array }}
 */
export function createTiktokenTokenizerForEncoding(encodingName) {
    if (HAS_WASM) {
        return getNativeTiktoken().get_encoding(encodingName);
    }
    const encoding = getJsTiktoken().getEncoding(encodingName);
    const encoder = new TextEncoder();
    // js-tiktoken's decode() returns a string, so this re-encode is
    // byte-shape-compatible but not byte-value-exact for a token that splits
    // a multibyte character; consumers immediately TextDecoder-decode.
    return {
        encode: (text) => encoding.encode(text),
        decode: (tokens) => encoder.encode(encoding.decode(Array.from(tokens))),
    };
}

/**
 * Creates a tokenizer with the native tiktoken API surface: encode() yields
 * token ids, decode() yields UTF-8 bytes.
 * @param {string} model tiktoken model id
 * @returns {{ encode: (text: string) => ArrayLike<number>, decode: (tokens: ArrayLike<number>) => Uint8Array }}
 */
export function createTiktokenTokenizer(model) {
    return createTiktokenTokenizerForEncoding(getTiktokenEncodingName(model));
}
