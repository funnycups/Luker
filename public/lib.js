/**
 * Library facade for Luker frontend modules.
 *
 * Core libraries are bundled into /lib.core.bundle.js and loaded synchronously.
 * Heavier or less common libraries (Readability, diff2html, QR tools, KaTeX,
 * and rare highlight.js grammars) live behind /lib.optional.bundle.js and are
 * loaded on demand via async helpers.
 */
import coreBundle, {
    lodash,
    Fuse,
    DOMPurify,
    hljs,
    localforage,
    Handlebars,
    css,
    Bowser,
    DiffMatchPatch,
    SVGInject,
    showdown,
    MarkdownIt,
    moment,
    seedrandom,
    Popper,
    droll,
    morphdom,
    slideToggle,
    chalk,
    yaml,
    chevrotain,
    gzipSync,
    gzip,
    sha256,
} from './lib.core.bundle.js';
import { installHljsAutoDetectGuard } from './scripts/lib/hljs-auto-detect.js';

const KATEX_CSS_ID = 'luker-katex-css';
const KATEX_CSS_HREF = '/lib/katex/katex.min.css';

let optionalBundlePromise = null;
let katexLoadPromise = null;
let loadedKatex = null;
let hljsExtraPromise = null;

/**
 * Live ESM binding updated once KaTeX finishes loading on demand.
 * Prefer `getKatex()` / `getLoadedKatex()` in new code.
 * @type {any}
 */
export let katex = null;

async function loadOptionalBundle() {
    if (!optionalBundlePromise) {
        optionalBundlePromise = import('./lib.optional.bundle.js').catch((error) => {
            optionalBundlePromise = null;
            throw error;
        });
    }
    return optionalBundlePromise;
}

function ensureKatexStylesheet(doc = globalThis.document) {
    if (!doc?.head) return;
    if (doc.getElementById(KATEX_CSS_ID)) return;
    for (const existing of doc.head.querySelectorAll('link[rel="stylesheet"]')) {
        const href = existing.getAttribute('href') || '';
        if (href.includes('katex.min.css')) {
            return;
        }
    }
    const link = doc.createElement('link');
    link.id = KATEX_CSS_ID;
    link.rel = 'stylesheet';
    link.href = KATEX_CSS_HREF;
    doc.head.appendChild(link);
}

/**
 * Synchronously returns the KaTeX library if it has already been loaded, or `null`.
 * @returns {any | null}
 */
export function getLoadedKatex() {
    return loadedKatex;
}

/**
 * Loads KaTeX and its stylesheet on demand (single-flight).
 * @returns {Promise<any>}
 */
export async function getKatex() {
    if (loadedKatex) {
        ensureKatexStylesheet();
        return loadedKatex;
    }
    if (!katexLoadPromise) {
        ensureKatexStylesheet();
        katexLoadPromise = loadOptionalBundle()
            .then((opt) => opt.loadKatex())
            .then((mod) => {
                loadedKatex = mod;
                katex = mod;
                if (typeof window !== 'undefined' && !('katex' in window)) {
                    // @ts-ignore
                    window.katex = mod;
                }
                return mod;
            })
            .catch((error) => {
                katexLoadPromise = null;
                throw error;
            });
    }
    return katexLoadPromise;
}

/**
 * Loads all remaining highlight.js grammars on demand and registers any
 * missing grammars into the shared `hljs` instance.
 * @returns {Promise<void>}
 */
export async function ensureHljsExtraLanguages() {
    if (!hljsExtraPromise) {
        hljsExtraPromise = loadOptionalBundle()
            .then((opt) => opt.loadHljsFull())
            .then((fullHljs) => {
                if (!fullHljs || fullHljs === hljs || typeof fullHljs.listLanguages !== 'function') {
                    return;
                }
                for (const name of fullHljs.listLanguages()) {
                    if (hljs.getLanguage(name)) continue;
                    const def = fullHljs.getLanguage(name);
                    if (def && typeof def.rawDefinition === 'function') {
                        hljs.registerLanguage(name, def.rawDefinition);
                    }
                }
            })
            .catch((error) => {
                hljsExtraPromise = null;
                throw error;
            });
    }
    return hljsExtraPromise;
}

installHljsAutoDetectGuard(hljs, {
    loadExtraLanguages: ensureHljsExtraLanguages,
});

export async function getReadability() {
    const { Readability, isProbablyReaderable } = await loadOptionalBundle();
    return { Readability, isProbablyReaderable };
}

export async function getDiff2Html() {
    const { diff2htmlHtml } = await loadOptionalBundle();
    return diff2htmlHtml;
}

export async function getQrTools() {
    const { qrcode, jsQR } = await loadOptionalBundle();
    return { qrcode, jsQR };
}

/**
 * Expose the libraries to the 'window' object.
 * Needed for compatibility with old extensions.
 * Note: New extensions are encouraged to import the libraries directly from lib.js.
 */
export function initLibraryShims() {
    if (!window) {
        return;
    }
    if (!('Fuse' in window)) {
        // @ts-ignore
        window.Fuse = Fuse;
    }
    if (!('DOMPurify' in window)) {
        // @ts-ignore
        window.DOMPurify = DOMPurify;
    }
    if (!('hljs' in window)) {
        // @ts-ignore
        window.hljs = hljs;
    }
    if (!('localforage' in window)) {
        // @ts-ignore
        window.localforage = localforage;
    }
    if (!('Handlebars' in window)) {
        // @ts-ignore
        window.Handlebars = Handlebars;
    }
    if (!('diff_match_patch' in window)) {
        // @ts-ignore
        window.diff_match_patch = DiffMatchPatch;
    }
    if (!('SVGInject' in window)) {
        // @ts-ignore
        window.SVGInject = SVGInject;
    }
    if (!('showdown' in window)) {
        // @ts-ignore
        window.showdown = showdown;
    }
    if (!('MarkdownIt' in window)) {
        // @ts-ignore
        window.MarkdownIt = MarkdownIt;
    }
    if (loadedKatex && !('katex' in window)) {
        // @ts-ignore
        window.katex = loadedKatex;
    }
    if (!('moment' in window)) {
        // @ts-ignore
        window.moment = moment;
    }
    if (!('Popper' in window)) {
        // @ts-ignore
        window.Popper = Popper;
    }
    if (!('droll' in window)) {
        // @ts-ignore
        window.droll = droll;
    }
}

const defaultExport = {
    ...coreBundle,
    get katex() {
        return loadedKatex;
    },
    getKatex,
    getLoadedKatex,
    ensureHljsExtraLanguages,
    getReadability,
    getDiff2Html,
    getQrTools,
    gzipSync,
    gzip,
    sha256,
};

export default defaultExport;

export {
    lodash,
    Fuse,
    DOMPurify,
    hljs,
    localforage,
    Handlebars,
    css,
    Bowser,
    DiffMatchPatch,
    SVGInject,
    showdown,
    MarkdownIt,
    moment,
    seedrandom,
    Popper,
    droll,
    morphdom,
    slideToggle,
    chalk,
    yaml,
    chevrotain,
    gzipSync,
    gzip,
    sha256,
};
