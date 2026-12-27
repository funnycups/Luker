import { createRequire } from 'node:module';
import { HAS_WASM } from './runtime-capabilities.js';
import { getNativeBinding } from './native/binding.js';

const require = createRequire(import.meta.url);

// tiktoken/lite's native binding touches the WebAssembly global during module
// init, so importing it under --jitless throws before any tokenizer exists.
// Defer requiring either implementation until the first tokenizer lookup so
// servers that never tokenize avoid loading WASM or BPE rank tables at startup.
// Both paths load individual rank JSONs from `tiktoken/encoders/<name>.json`
// instead of the full 5.3 MB bundled WASM or the 5.4 MB all-encodings
// js-tiktoken bundle. js-tiktoken's decode() returns a string, so the adapter
// re-encodes to bytes to match the native decode() contract.
const ALLOWED_ENCODINGS = new Set([
    'cl100k_base',
    'o200k_base',
    'p50k_base',
    'p50k_edit',
    'r50k_base',
    'gpt2',
]);

let modelToEncoding = null;
let nativeTiktokenLite = null;
let jsTiktokenLite = null;

function getModelToEncoding() {
    if (!modelToEncoding) {
        modelToEncoding = require('tiktoken/model_to_encoding.json');
    }
    return modelToEncoding;
}

function getNativeTiktokenLite() {
    if (!nativeTiktokenLite) {
        nativeTiktokenLite = require('tiktoken/lite');
    }
    return nativeTiktokenLite;
}

function getJsTiktokenLite() {
    if (!jsTiktokenLite) {
        jsTiktokenLite = require('js-tiktoken/lite');
    }
    return jsTiktokenLite;
}

function loadEncodingSpec(encodingName) {
    if (!ALLOWED_ENCODINGS.has(encodingName)) {
        throw new Error(`Unknown tiktoken encoding: ${encodingName}`);
    }
    return require(`tiktoken/encoders/${encodingName}.json`);
}

/**
 * Resolves a tiktoken model id to its canonical BPE encoding name (e.g.
 * `o200k_base`, `cl100k_base`, `p50k_base`, `p50k_edit`, `r50k_base`, `gpt2`).
 * @param {string} model tiktoken model id
 * @returns {string} canonical BPE encoding name
 */
export function getTiktokenEncodingName(model) {
    const map = getModelToEncoding();
    const encodingName = Object.hasOwn(map, model) ? map[model] : null;
    if (!encodingName) {
        throw new Error(`Unknown model: ${model}`);
    }
    return encodingName;
}

/**
 * Creates a tokenizer for a canonical BPE encoding name with the native
 * tiktoken API surface: encode() yields token ids (treating special token
 * literals as ordinary text by default so prompts containing `<|endoftext|>`
 * never throw), decode() yields UTF-8 bytes.
 * @param {string} encodingName canonical BPE encoding name
 * @returns {{ encode: (text: string, allowedSpecial?: any, disallowedSpecial?: any) => ArrayLike<number>, encode_ordinary: (text: string) => ArrayLike<number>, count_ordinary?: (text: string) => number, decode: (tokens: ArrayLike<number>) => Uint8Array, free: () => void }}
 */
export function createTiktokenTokenizerForEncoding(encodingName) {
    const spec = loadEncodingSpec(encodingName);
    const nativeTokenizer = getNativeBinding()?.tokenizer;
    if (nativeTokenizer && typeof nativeTokenizer.createBpeTokenizer === 'function') {
        const instance = nativeTokenizer.createBpeTokenizer(
            encodingName,
            spec.bpe_ranks,
            spec.special_tokens,
            spec.pat_str,
        );
        return {
            encode: (text, allowedSpecial, disallowedSpecial) => (
                allowedSpecial === undefined && disallowedSpecial === undefined
                    ? instance.encode_ordinary(text)
                    : instance.encode(text, allowedSpecial, disallowedSpecial)
            ),
            encode_ordinary: (text) => instance.encode_ordinary(text),
            count_ordinary: (text) => instance.count_ordinary(text),
            decode: (tokens) => instance.decode(tokens),
            free: () => instance.free(),
        };
    }
    if (HAS_WASM) {
        const { Tiktoken } = getNativeTiktokenLite();
        const instance = new Tiktoken(spec.bpe_ranks, spec.special_tokens, spec.pat_str);
        return {
            encode: (text, allowedSpecial, disallowedSpecial) => (
                allowedSpecial === undefined && disallowedSpecial === undefined
                    ? instance.encode_ordinary(text)
                    : instance.encode(text, allowedSpecial, disallowedSpecial)
            ),
            encode_ordinary: (text) => instance.encode_ordinary(text),
            decode: (tokens) => instance.decode(tokens),
            free: () => instance.free(),
        };
    }
    const { Tiktoken } = getJsTiktokenLite();
    const encoding = new Tiktoken(spec);
    const encoder = new TextEncoder();
    // js-tiktoken's decode() returns a string, so this re-encode is
    // byte-shape-compatible but not byte-value-exact for a token that splits
    // a multibyte character; consumers immediately TextDecoder-decode.
    return {
        encode: (text, allowedSpecial, disallowedSpecial) => (
            allowedSpecial === undefined && disallowedSpecial === undefined
                ? encoding.encode(text, [], [])
                : encoding.encode(text, allowedSpecial, disallowedSpecial)
        ),
        encode_ordinary: (text) => encoding.encode(text, [], []),
        decode: (tokens) => encoder.encode(encoding.decode(Array.from(tokens))),
        free: () => {},
    };
}

/**
 * Creates a tokenizer with the native tiktoken API surface: encode() yields
 * token ids, decode() yields UTF-8 bytes.
 * @param {string} model tiktoken model id
 * @returns {{ encode: (text: string, allowedSpecial?: any, disallowedSpecial?: any) => ArrayLike<number>, encode_ordinary: (text: string) => ArrayLike<number>, decode: (tokens: ArrayLike<number>) => Uint8Array, free: () => void }}
 */
export function createTiktokenTokenizer(model) {
    return createTiktokenTokenizerForEncoding(getTiktokenEncodingName(model));
}
