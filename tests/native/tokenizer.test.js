import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { SentencePieceProcessor } from '@agnai/sentencepiece-js';

import { getNativeBinding, resetNativeBindingCache } from '../../src/native/binding.js';
import { getConfigFilePath, setConfigFilePath } from '../../src/util/config.js';
import { loadRequiredNativeBinding, REPO_ROOT } from './_addon.js';

const TIKTOKEN_ADAPTER_URL = pathToFileURL(path.join(REPO_ROOT, 'src/tiktoken-adapter.js')).href;
const TOKENIZERS_ENDPOINT_URL = pathToFileURL(path.join(REPO_ROOT, 'src/endpoints/tokenizers.js')).href;
const CONFIG_UTIL_URL = pathToFileURL(path.join(REPO_ROOT, 'src/util/config.js')).href;
const DEFAULT_CONFIG_PATH = path.join(REPO_ROOT, 'default/config.yaml');

const require = createRequire(import.meta.url);

const BPE_ENCODINGS = [
    'o200k_base',
    'cl100k_base',
    'p50k_base',
    'p50k_edit',
    'r50k_base',
    'gpt2',
];

const SENTENCEPIECE_MODELS = [
    'llama.model',
    'nerdstash.model',
    'nerdstash_v2.model',
    'mistral.model',
    'yi.model',
    'gemma.model',
    'jamba.model',
];

const PARITY_CORPUS = [
    '',
    ' ',
    '  ',
    '   ',
    '\n',
    '\r\n',
    '\r\n\r\n   \t  \n  hello',
    'Hello, world!',
    'I\'m you\'re he\'s she\'d we\'ve they\'ll don\'t IT\'S CAN\'T WON\'T WE\'RE THEY\'VE I\'M HE\'D',
    'ABC你好DEF',
    'ABC你好\'s DEF\'s',
    'CamelCaseWord PascalCaseHTMLParser ALLCAPS lower123 1234567890',
    '简体中文、繁體中文、日本語のひらがなとカタカナ、한국어 테스트!',
    'e\u0301 a\u0308 \u0301hello \u0301HELLO \u0301\u0302\u0303abc',
    '🚀✨👨‍👩‍👧‍👦🏳️‍🌈👩🏽‍💻 emoji + text',
    'https://example.com/a/b/c?x=1&y=2#frag // comment ///\n///',
    '   leading   middle   trailing   ',
    'a   b\t\tc\u00A0d\u0085e\u3000f\uFEFFg',
    'foo.bar() => { return [1, 2, 3]; }\n\tconst x = `template ${y}`;\r\n',
    '<|endoftext|> <|fim_prefix|> <|endofprompt|> <|im_start|> <|im_end|> <mask> <|system|>',
    'a'.repeat(350) + ' ' + 'hello'.repeat(80),
    '123456 7890 0.12345 -987654321',
    '▁already_escaped▁here  ▁  ',
    'hello<|im_start|>world<|im_end|>!<mask><|system|>end',
    ' \'s \'t \'re \'ve \'m \'ll \'d \'t\'ve',
    '?!@#$%^&*()_+-=[]{}|;:\',.<>/~`"\\',
    'Πλάτων Ἀθῆναι Αθήνα Привет мир مرحبا بالعالم हिन्दी தமிழ்',
];

describe('native C++20 tokenizer engine parity', () => {
    /** @type {string} */
    let addonPath;
    /** @type {Record<string, any>} */
    let nativeBinding;
    let prevAddonEnv;
    let prevDisableEnv;

    beforeAll(() => {
        prevAddonEnv = process.env.LUKER_NATIVE_ADDON;
        prevDisableEnv = process.env.LUKER_NATIVE_DISABLE;
        const loaded = loadRequiredNativeBinding();
        addonPath = loaded.addonPath;
        nativeBinding = loaded.binding;
        process.env.LUKER_NATIVE_ADDON = addonPath;
        delete process.env.LUKER_NATIVE_DISABLE;
        resetNativeBindingCache();
    });

    afterAll(() => {
        nativeBinding = null;
        if (prevAddonEnv === undefined) delete process.env.LUKER_NATIVE_ADDON;
        else process.env.LUKER_NATIVE_ADDON = prevAddonEnv;
        if (prevDisableEnv === undefined) delete process.env.LUKER_NATIVE_DISABLE;
        else process.env.LUKER_NATIVE_DISABLE = prevDisableEnv;
        resetNativeBindingCache();
    });

    test.each(BPE_ENCODINGS)(
        'BPE encoding %s matches WASM tiktoken/lite token-for-token and byte-for-byte',
        (encodingName) => {
            expect(nativeBinding.capabilities.tokenizer).toBe(true);

            const { Tiktoken } = require('tiktoken/lite');
            const spec = require(`tiktoken/encoders/${encodingName}.json`);
            const wasm = new Tiktoken(spec.bpe_ranks, spec.special_tokens, spec.pat_str);
            const cpp = nativeBinding.tokenizer.createBpeTokenizer(
                encodingName,
                spec.bpe_ranks,
                spec.special_tokens,
                spec.pat_str,
            );

            try {
                for (const text of PARITY_CORPUS) {
                    const wasmIds = Array.from(wasm.encode_ordinary(text));
                    const cppIds = Array.from(cpp.encode_ordinary(text));
                    expect(cppIds).toEqual(wasmIds);
                    expect(cpp.count_ordinary(text)).toBe(wasmIds.length);

                    const wasmBytes = Buffer.from(wasm.decode(new Uint32Array(wasmIds)));
                    const cppBytes = Buffer.from(cpp.decode(new Uint32Array(cppIds)));
                    expect(cppBytes.equals(wasmBytes)).toBe(true);
                }

                // Exact byte-level decoding for individual tokens that split a multibyte UTF-8 sequence.
                const emojiIds = Array.from(cpp.encode_ordinary('🚀中文'));
                for (const id of emojiIds) {
                    const wasmSingle = Buffer.from(wasm.decode(new Uint32Array([id])));
                    const cppSingle = Buffer.from(cpp.decode(new Uint32Array([id])));
                    expect(cppSingle.equals(wasmSingle)).toBe(true);
                }

                // Special token allow/disallow policies.
                const specialSample = 'alpha <|endoftext|> beta <|endoftext|> gamma';
                expect(Array.from(cpp.encode(specialSample, 'all', [])))
                    .toEqual(Array.from(wasm.encode(specialSample, 'all', [])));
                expect(Array.from(cpp.encode(specialSample, ['<|endoftext|>'], [])))
                    .toEqual(Array.from(wasm.encode(specialSample, ['<|endoftext|>'], [])));
                expect(Array.from(cpp.encode(specialSample, new Set(['<|endoftext|>']), new Set())))
                    .toEqual(Array.from(wasm.encode(specialSample, ['<|endoftext|>'], [])));
                expect(Array.from(cpp.encode(specialSample, [], [])))
                    .toEqual(Array.from(wasm.encode(specialSample, [], [])));
                expect(() => cpp.encode(specialSample, [], 'all')).toThrow(/disallowed special token/i);
                expect(() => cpp.encode(specialSample)).toThrow(/disallowed special token/i);
            } finally {
                wasm.free();
                cpp.free();
            }
        },
    );

    test.each(SENTENCEPIECE_MODELS)(
        'SentencePiece model %s matches @agnai/sentencepiece-js across encodeIds, encodePieces, and decodeIds',
        async (modelFile) => {
            const modelPath = path.join(REPO_ROOT, 'src/tokenizers', modelFile);
            const wasm = new SentencePieceProcessor();
            await wasm.load(modelPath);
            const cpp = nativeBinding.tokenizer.createSentencePieceTokenizer(modelPath);

            try {
                for (const text of PARITY_CORPUS) {
                    const wasmIds = wasm.encodeIds(text);
                    const cppIds = cpp.encodeIds(text);
                    expect(cppIds).toEqual(wasmIds);
                    expect(cpp.countIds(text)).toBe(wasmIds.length);
                    expect(cpp.encodePieces(text)).toEqual(wasm.encodePieces(text));
                    expect(cpp.decodeIds(cppIds)).toBe(wasm.decodeIds(wasmIds));
                }

                // Single-ID decode parity matches createSentencepieceDecodingHandler().
                const sampleIds = wasm.encodeIds('Hello, 世界!   foo\nbar  🚀');
                const wasmSingle = sampleIds.map((id) => wasm.decodeIds([id]));
                const cppSingle = sampleIds.map((id) => cpp.decodeIds([id]));
                expect(cppSingle).toEqual(wasmSingle);
            } finally {
                cpp.free();
            }
        },
    );

    test('runs all 6 BPE encodings and all 7 SentencePiece models under --jitless', () => {
        const script = `
            if (typeof WebAssembly !== 'undefined') {
                throw new Error('Expected --jitless environment without WebAssembly');
            }
            const { setConfigFilePath } = await import(${JSON.stringify(CONFIG_UTIL_URL)});
            setConfigFilePath(${JSON.stringify(DEFAULT_CONFIG_PATH)});
            const adapter = await import(${JSON.stringify(TIKTOKEN_ADAPTER_URL)});
            const endpoint = await import(${JSON.stringify(TOKENIZERS_ENDPOINT_URL)});

            const sample = 'Hello 世界! 🚀 I\\'m testing --jitless native tokenization.';
            const bpeCounts = {};
            for (const enc of ${JSON.stringify(BPE_ENCODINGS)}) {
                const tok = adapter.createTiktokenTokenizerForEncoding(enc);
                const ids = Array.from(tok.encode(sample));
                const decoded = new TextDecoder().decode(tok.decode(new Uint32Array(ids)));
                if (decoded !== sample) {
                    throw new Error('Round-trip decode mismatch for ' + enc);
                }
                if (tok.count_ordinary(sample) !== ids.length) {
                    throw new Error('count_ordinary mismatch for ' + enc);
                }
                bpeCounts[enc] = ids.length;
            }

            const spCounts = {};
            for (const name of ['llama', 'nerdstash', 'nerdstash_v2', 'mistral', 'yi', 'gemma', 'jamba']) {
                const holder = endpoint.getSentencepiceTokenizer(name);
                const inst = await holder.get();
                if (!inst) {
                    throw new Error('Failed to load native SentencePiece model: ' + name);
                }
                const ids = inst.encodeIds(sample);
                const pieces = inst.encodePieces(sample);
                const decoded = inst.decodeIds(ids);
                if (ids.length === 0 || pieces.length !== ids.length || decoded !== sample) {
                    throw new Error('SentencePiece verification failed for ' + name);
                }
                spCounts[name] = ids.length;
            }

            console.log(JSON.stringify({ bpeCounts, spCounts }));
        `;

        const childEnv = { ...process.env, LUKER_NATIVE_ADDON: addonPath };
        delete childEnv.LUKER_NATIVE_DISABLE;

        const stdout = execFileSync(process.execPath, ['--jitless', '--input-type=module', '-e', script], {
            cwd: REPO_ROOT,
            env: childEnv,
            encoding: 'utf8',
        });

        const payload = JSON.parse(stdout.trim().split('\n').pop());
        for (const enc of BPE_ENCODINGS) {
            expect(payload.bpeCounts[enc]).toBeGreaterThan(0);
        }
        for (const name of ['llama', 'nerdstash', 'nerdstash_v2', 'mistral', 'yi', 'gemma', 'jamba']) {
            expect(payload.spCounts[name]).toBeGreaterThan(0);
        }
    });

    test('Express tokenizer routes encode, decode, and count via native C++20 engines', async () => {
        process.env.LUKER_NATIVE_ADDON = addonPath;
        delete process.env.LUKER_NATIVE_DISABLE;
        resetNativeBindingCache();
        expect(getNativeBinding()?.capabilities?.tokenizer).toBe(true);

        if (!getConfigFilePath()) {
            setConfigFilePath(DEFAULT_CONFIG_PATH);
        }
        const { router: tokenizersRouter } = await import('../../src/endpoints/tokenizers.js');
        const app = express();
        app.use(express.json());
        app.use('/api/tokenizers', tokenizersRouter);

        const sample = 'Hello, 世界! 🚀';

        const oaiEnc = await request(app)
            .post('/api/tokenizers/openai/encode?model=gpt-4o')
            .send({ text: sample })
            .expect(200);
        expect(oaiEnc.body.count).toBeGreaterThan(0);
        expect(oaiEnc.body.ids).toHaveLength(oaiEnc.body.count);

        const oaiDec = await request(app)
            .post('/api/tokenizers/openai/decode?model=gpt-4o')
            .send({ ids: oaiEnc.body.ids })
            .expect(200);
        expect(oaiDec.body.text).toBe(sample);

        const oaiCount = await request(app)
            .post('/api/tokenizers/openai/count?model=gpt-4o')
            .send([{ role: 'user', content: sample }])
            .expect(200);
        expect(oaiCount.body.token_count).toBeGreaterThan(oaiEnc.body.count);

        const spEnc = await request(app)
            .post('/api/tokenizers/llama/encode')
            .send({ text: sample })
            .expect(200);
        expect(spEnc.body.count).toBeGreaterThan(0);
        expect(spEnc.body.chunks).toHaveLength(spEnc.body.count);

        const spDec = await request(app)
            .post('/api/tokenizers/llama/decode')
            .send({ ids: spEnc.body.ids })
            .expect(200);
        const wasmLlama = new SentencePieceProcessor();
        await wasmLlama.load(path.join(REPO_ROOT, 'src/tokenizers/llama.model'));
        const expectedChunks = spEnc.body.ids.map((id) => wasmLlama.decodeIds([id]));
        expect(spDec.body.chunks).toEqual(expectedChunks);
        expect(spDec.body.text).toBe(expectedChunks.join(''));
    });
});
