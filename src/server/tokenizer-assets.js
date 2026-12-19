import fs from 'node:fs';
import path from 'node:path';

import express from 'express';

import { serverDirectory } from '../server-directory.js';

// @agnai/sentencepiece-js ships pure CommonJS (`var fs = require('fs')` and
// `exports.SentencePieceProcessor = ...`), which browsers can't load natively.
// Wrap the raw dist in an ESM module with local `require`/`exports`/`module`/
// `__filename`/`__dirname` shims. The NODE-only branches inside Emscripten's
// init never execute in browser, so the fs stub never gets called.
let cachedSentencepieceBundle = null;

/**
 * Synthesizes and caches the ESM wrapper around `@agnai/sentencepiece-js`.
 * @returns {string}
 */
export function getSentencepieceBundle() {
    if (cachedSentencepieceBundle) return cachedSentencepieceBundle;
    const src = fs.readFileSync(
        path.join(serverDirectory, 'node_modules/@agnai/sentencepiece-js/dist/index.js'),
        'utf8',
    );
    const wrapped = [
        '// Auto-synthesized ESM wrapper around @agnai/sentencepiece-js CommonJS dist.',
        '// __spFileCache lets the adapter pre-stash model bytes by URL, so the inner',
        '// `.load(url)` -> `fs__namespace.readFileSync(url)` sync call resolves to a',
        '// real buffer instead of throwing.',
        'const __spFileCache = new Map();',
        'const __fsShim = {',
        '    readFileSync(url) {',
        '        const buf = __spFileCache.get(url);',
        '        if (!buf) throw new Error("sentencepiece-js fs shim: no cached buffer for " + url + " — adapter must prefetch via __spFileCache.set() before sp.load()");',
        '        return buf;',
        '    },',
        '};',
        'const exports = {};',
        'const module = { exports };',
        'const __filename = "";',
        'const __dirname = "";',
        'const require = (id) => {',
        '    if (id === "fs") return __fsShim;',
        // Emscripten boilerplate at index.js:93 dereferences require("url").URL
        // when `typeof document === "undefined"` (module-worker scope). Without
        // this, sentencepiece init throws "require(...).URL is not a constructor"
        // inside the worker and every encode call silently rejects.
        '    if (id === "url") return { URL };',
        '    if (id === "path" || id === "module") return {};',
        '    throw new Error("sentencepiece-js bundle: unshimmed require(" + JSON.stringify(id) + ")");',
        '};',
        src,
        'const __SP_Processor = exports.SentencePieceProcessor;',
        'const __SP_cleanText = exports.cleanText;',
        'export { __SP_Processor as SentencePieceProcessor, __SP_cleanText as cleanText, __spFileCache };',
        'export default exports.default ?? exports;',
    ].join('\n');
    cachedSentencepieceBundle = wrapped;
    return cachedSentencepieceBundle;
}

/**
 * Mounts read-only browser tokenizer asset routes and the synthesized
 * sentencepiece ESM bundle endpoint.
 * @param {import('express').Express} app
 */
export function mountTokenizerAssets(app) {
    // Tokenizer libs and data — let the browser run tokenization directly instead
    // of going through /api/tokenizers/* for every count. Read-only static assets.
    app.use('/lib/tokenizers/web-tokenizers', express.static(
        path.join(serverDirectory, 'node_modules/@agnai/web-tokenizers/lib'),
        { maxAge: '7d', immutable: true },
    ));
    app.use('/lib/tokenizers/tiktoken/lite', express.static(
        path.join(serverDirectory, 'node_modules/tiktoken/lite'),
        { maxAge: '7d', immutable: true },
    ));
    app.use('/lib/tokenizers/tiktoken/encoders', express.static(
        path.join(serverDirectory, 'node_modules/tiktoken/encoders'),
        { maxAge: '7d', immutable: true },
    ));
    app.use('/tokenizers', express.static(
        path.join(serverDirectory, 'src/tokenizers'),
        { maxAge: '7d', immutable: true },
    ));

    app.get('/lib/tokenizers/sentencepiece-js-bundle.js', (_req, res) => {
        try {
            res.type('application/javascript')
                .set('Cache-Control', 'public, max-age=3600, must-revalidate')
                .send(getSentencepieceBundle());
        } catch (err) {
            console.error('Failed to synthesize sentencepiece-js bundle:', err);
            res.status(500).type('text/plain').send('// sentencepiece-js bundle synthesis failed: ' + err.message);
        }
    });
}
