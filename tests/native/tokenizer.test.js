import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { types as nodeTypes } from 'node:util';

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { SentencePieceProcessor } from '@agnai/sentencepiece-js';
import { Tokenizer as WebTokenizerWasm } from '@agnai/web-tokenizers';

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

const HF_BPE_MODELS = [
    'claude.json',
    'command-r.json',
    'command-a.json',
    'deepseek.json',
    'llama3.json',
    'nemo.json',
    'qwen2.json',
];

const HF_EXTRA_CORPUS = [
    '<|begin_of_text|>Hello<|eot_id|><|start_header_id|>user<|end_header_id|>',
    '<｜begin▁of▁sentence｜><｜User｜>你好世界<｜Assistant｜><think>step 1</think>',
    '<BOS_TOKEN><|START_OF_TURN_TOKEN|><|USER_TOKEN|>Hi 42!<|END_OF_TURN_TOKEN|>',
    '<s>[INST]hello[/INST]</s>',
    '<|im_start|>system\nYou are helpful.<|im_end|>\n<|endoftext|>',
    'EOT\u0004<EOT>test',
    '\u0065\u0301 \ufb01 \u00b2 \u212b \u3371 \uac00 \u1100\u1161 \u1100\u1161\u11a8',
    'a\u0323\u0302 a\u0302\u0323 \u0300\u0301\u0302\u0303',
    'foo/bar//baz///\n/qux',
    'a!b@c#d$e%f^g&h*i(j)k_l+m=n[o]p{q}r|s\\t;u:v\'w"x,y.z<A>B?C/D~E`F',
    '日本語テスト漢字ひらがなカタカナ1234567890一二三四五',
    'MixedCAPSAndLowerCase XMLHttpRequest iPhone16ProMax',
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

    test.each(HF_BPE_MODELS)(
        'HuggingFace BPE model %s matches @agnai/web-tokenizers across encode, count, and decode',
        async (modelFile) => {
            const modelPath = path.join(REPO_ROOT, 'src/tokenizers', modelFile);
            const jsonBytes = await fs.promises.readFile(modelPath);
            const wasm = await WebTokenizerWasm.fromJSON(jsonBytes);
            const cpp = nativeBinding.tokenizer.createHfBpeTokenizer(modelPath);

            try {
                for (const text of [...PARITY_CORPUS, ...HF_EXTRA_CORPUS]) {
                    const wasmIds = Array.from(wasm.encode(text));
                    const cppIds = Array.from(cpp.encode(text));
                    expect(cppIds).toEqual(wasmIds);
                    expect(cpp.count(text)).toBe(wasmIds.length);
                    expect(cpp.decode(new Int32Array(cppIds))).toBe(wasm.decode(new Int32Array(wasmIds)));
                }

                // Single-token decode parity (drives getWebTokenizersChunks).
                const sampleIds = Array.from(wasm.encode('Hello, 世界! 🚀 e\u0301 12345'));
                for (let i = 0; i < sampleIds.length; i++) {
                    const slice = new Int32Array([sampleIds[i]]);
                    expect(cpp.decode(slice)).toBe(wasm.decode(slice));
                }
            } finally {
                cpp.free();
            }
        },
    );

    test('HF BPE synthetic contract matches @agnai/web-tokenizers on add_prefix_space, normalized added_tokens, single_word, and decoder parity', async () => {
        const direct = new Set();
        for (let b = 33; b <= 126; b++) direct.add(b);
        for (let b = 161; b <= 172; b++) direct.add(b);
        for (let b = 174; b <= 255; b++) direct.add(b);
        let extra = 256;
        const vocab = {};
        for (let b = 0; b < 256; b++) {
            const cp = direct.has(b) ? b : extra++;
            vocab[String.fromCodePoint(cp)] = b;
        }
        vocab['\u0120\''] = 256;
        vocab['\u0120a'] = 257;
        vocab['\u0120\'s'] = 258;
        vocab['\u0120<'] = 259;

        const spec = {
            version: '1.0',
            normalizer: { type: 'NFKC' },
            pre_tokenizer: { type: 'ByteLevel', add_prefix_space: true, trim_offsets: true, use_regex: true },
            decoder: { type: 'ByteLevel', add_prefix_space: true, trim_offsets: true, use_regex: true },
            added_tokens: [
                { id: 260, content: '<\uff5cUser\uff5c>', single_word: false, lstrip: false, rstrip: false, normalized: true, special: false },
                { id: 261, content: 'TOK', single_word: true, lstrip: false, rstrip: false, normalized: false, special: false },
                { id: 262, content: 'caf\u00e9_sp', single_word: false, lstrip: false, rstrip: false, normalized: false, special: true },
                { id: 263, content: '\u0120hello', single_word: false, lstrip: false, rstrip: false, normalized: false, special: false },
            ],
            model: {
                type: 'BPE',
                vocab,
                merges: ['\u0120 \'', '\u0120 a', '\u0120\' s', '\u0120 <'],
            },
        };
        const payload = Buffer.from(JSON.stringify(spec));
        const wasm = await WebTokenizerWasm.fromJSON(payload);
        const cpp = nativeBinding.tokenizer.createHfBpeTokenizer(payload);
        try {
            const samples = [
                '\'s a',
                '<\uff5cUser\uff5c> <|User|> TOK TOK\u0301 \u00b2TOK \u200dTOK',
                'caf\u00e9_sp \u0120hello',
            ];
            for (const text of samples) {
                const wIds = Array.from(wasm.encode(text));
                const cIds = Array.from(cpp.encode(text));
                expect(cIds).toEqual(wIds);
                expect(cpp.count(text)).toBe(wIds.length);
                expect(cpp.decode(new Int32Array(cIds))).toBe(wasm.decode(new Int32Array(wIds)));
            }
            for (const id of [260, 261, 262, 263]) {
                const slice = new Int32Array([id]);
                expect(cpp.decode(slice)).toBe(wasm.decode(slice));
            }
        } finally {
            cpp.free();
        }

        // Unsupported valid HF tokenizer (Unigram + null pre_tokenizer) exposes LUKER_TOKENIZER_UNSUPPORTED.
        const unigramBuf = Buffer.from(JSON.stringify({
            version: '1.0',
            normalizer: null,
            pre_tokenizer: null,
            decoder: { type: 'Metaspace' },
            model: { type: 'Unigram', vocab: [['a', 0.0]] },
        }));
        let caught = null;
        try {
            nativeBinding.tokenizer.createHfBpeTokenizer(unigramBuf);
        } catch (err) {
            caught = err;
        }
        expect(caught?.code).toBe('LUKER_TOKENIZER_UNSUPPORTED');

        // Type-tagged N-API handles reject cross-instance method calls with TypeError.
        const { Tiktoken } = require('tiktoken/lite');
        void Tiktoken;
        const clSpec = require('tiktoken/encoders/cl100k_base.json');
        const bpeInst = nativeBinding.tokenizer.createBpeTokenizer('cl100k_base', clSpec.bpe_ranks, clSpec.special_tokens, clSpec.pat_str);
        const spInst = nativeBinding.tokenizer.createSentencePieceTokenizer(path.join(REPO_ROOT, 'src/tokenizers/llama.model'));
        try {
            let crossErr = null;
            try {
                bpeInst.encode_ordinary.call(spInst, 'hello');
            } catch (err) {
                crossErr = err;
            }
            expect(nodeTypes.isNativeError(crossErr)).toBe(true);
            expect(crossErr.name).toBe('TypeError');
        } finally {
            bpeInst.free();
            spInst.free();
        }
    });

    test('SentencePiece without byte_fallback matches @agnai/sentencepiece-js on unknown piece merging and rejects WORD/CHAR models with LUKER_TOKENIZER_UNSUPPORTED', async () => {
        const varint = (v) => {
            const out = [];
            let cur = v;
            while (cur >= 0x80) {
                out.push((cur & 0x7f) | 0x80);
                cur = Math.floor(cur / 128);
            }
            out.push(cur);
            return out;
        };
        const tag = (f, w) => varint((f << 3) | w);
        const strField = (f, s) => {
            const b = Buffer.from(s, 'utf8');
            return [...tag(f, 2), ...varint(b.length), ...b];
        };
        const bytesField = (f, arr) => [...tag(f, 2), ...varint(arr.length), ...arr];
        const floatField = (f, val) => {
            const b = Buffer.alloc(4);
            b.writeFloatLE(val, 0);
            return [...tag(f, 5), ...b];
        };
        const varintField = (f, v) => [...tag(f, 0), ...varint(v)];
        const piece = (p, sc, t) => [...strField(1, p), ...floatField(2, sc), ...varintField(3, t)];

        for (const modelType of [1, 2]) {
            const proto = Buffer.from([
                ...bytesField(1, piece('<unk>', 0, 2)),
                ...bytesField(1, piece('<s>', 0, 3)),
                ...bytesField(1, piece('</s>', 0, 3)),
                ...bytesField(1, piece('\u2581', -2.0, 1)),
                ...bytesField(1, piece('a', -1.0, 1)),
                ...bytesField(2, [...varintField(3, modelType), ...varintField(35, 0), ...varintField(40, 0), ...varintField(41, 1), ...varintField(42, 2)]),
                ...bytesField(3, [...strField(1, 'identity'), ...varintField(3, 1), ...varintField(4, 0), ...varintField(5, 1)]),
            ]);
            const tmpModel = path.join(os.tmpdir(), `luker-sp-nofallback-${process.pid}-${modelType}.model`);
            fs.writeFileSync(tmpModel, proto);
            const wasm = new SentencePieceProcessor();
            await wasm.load(tmpModel);
            const cpp = nativeBinding.tokenizer.createSentencePieceTokenizer(proto);
            try {
                for (const sample of ['aXYZb', 'aXYaZ', 'XYZ']) {
                    expect(cpp.encodeIds(sample)).toEqual(wasm.encodeIds(sample));
                    expect(cpp.encodePieces(sample)).toEqual(wasm.encodePieces(sample));
                    expect(cpp.countIds(sample)).toBe(wasm.encodeIds(sample).length);
                    expect(cpp.decodeIds(cpp.encodeIds(sample))).toBe(wasm.decodeIds(wasm.encodeIds(sample)));
                }
            } finally {
                cpp.free();
                fs.rmSync(tmpModel, { force: true });
            }
        }

        const wordProto = Buffer.from([
            ...bytesField(1, piece('<unk>', 0, 2)),
            ...bytesField(1, piece('a', -1.0, 1)),
            ...bytesField(2, [...varintField(3, 3), ...varintField(40, 0)]),
        ]);
        let spUnsupported = null;
        try {
            nativeBinding.tokenizer.createSentencePieceTokenizer(wordProto);
        } catch (err) {
            spUnsupported = err;
        }
        expect(spUnsupported?.code).toBe('LUKER_TOKENIZER_UNSUPPORTED');
    });

    test('runs all 6 BPE encodings, 7 SentencePiece models, and 7 HF BPE models under --jitless', () => {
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

            const hfCounts = {};
            for (const name of ['claude', 'llama3', 'command-r', 'command-a', 'qwen2', 'nemo', 'deepseek']) {
                const holder = endpoint.getWebTokenizer(name);
                const inst = await holder.get();
                if (!inst) {
                    throw new Error('Failed to load native HF BPE model: ' + name);
                }
                const ids = Array.from(inst.encode(sample));
                const decoded = inst.decode(new Int32Array(ids));
                if (ids.length === 0 || inst.count(sample) !== ids.length || decoded !== sample) {
                    throw new Error('HF BPE verification failed for ' + name);
                }
                hfCounts[name] = ids.length;
            }

            console.log(JSON.stringify({ bpeCounts, spCounts, hfCounts }));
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
        for (const name of ['claude', 'llama3', 'command-r', 'command-a', 'qwen2', 'nemo', 'deepseek']) {
            expect(payload.hfCounts[name]).toBeGreaterThan(0);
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

        for (const hfModel of ['claude', 'llama3', 'qwen2', 'deepseek']) {
            const hfEnc = await request(app)
                .post(`/api/tokenizers/${hfModel}/encode`)
                .send({ text: sample })
                .expect(200);
            expect(hfEnc.body.count).toBeGreaterThan(0);
            expect(hfEnc.body.ids).toHaveLength(hfEnc.body.count);
            expect(hfEnc.body.chunks.length).toBeGreaterThan(0);

            const hfDec = await request(app)
                .post(`/api/tokenizers/${hfModel}/decode`)
                .send({ ids: hfEnc.body.ids })
                .expect(200);
            expect(hfDec.body.text).toBe(sample);
            expect(hfDec.body.chunks).toEqual(hfEnc.body.chunks);
        }
    });
});
