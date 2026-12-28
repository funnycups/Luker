import { html as diff2htmlHtml } from 'diff2html';
import { isProbablyReaderable, Readability } from '@mozilla/readability';
import qrcode from 'qrcode-generator';
import jsQR from 'jsqr';

let katexPromise = null;
let hljsFullPromise = null;

/**
 * Loads KaTeX on demand from its isolated async Webpack chunk.
 * @returns {Promise<any>}
 */
function loadKatex() {
    if (!katexPromise) {
        katexPromise = import(/* webpackChunkName: "lib.katex" */ 'katex')
            .then((mod) => mod.default ?? mod)
            .catch((error) => {
                katexPromise = null;
                throw error;
            });
    }
    return katexPromise;
}

/**
 * Loads the full highlight.js grammar catalog on demand from its isolated async
 * Webpack chunk so rare code-block languages work without inflating first paint.
 * @returns {Promise<any>}
 */
function loadHljsFull() {
    if (!hljsFullPromise) {
        hljsFullPromise = import(/* webpackChunkName: "lib.hljs-extra" */ 'highlight.js')
            .then((mod) => mod.default ?? mod)
            .catch((error) => {
                hljsFullPromise = null;
                throw error;
            });
    }
    return hljsFullPromise;
}

const optionalBundle = {
    diff2htmlHtml,
    isProbablyReaderable,
    Readability,
    qrcode,
    jsQR,
    loadKatex,
    loadHljsFull,
    initialized: true,
};

export {
    diff2htmlHtml,
    isProbablyReaderable,
    Readability,
    qrcode,
    jsQR,
    loadKatex,
    loadHljsFull,
};

export default optionalBundle;
