/**
 * Jest stub for public/lib.js.
 *
 * The real lib.js eagerly evaluates UMD bundles that touch `window` and
 * `document.createElement` at module-load time (notably @iconfu/svg-inject),
 * which throws under jest's node env. We can't stub `document` globally
 * without breaking other libraries (@agnai/web-tokenizers picks a runtime
 * branch based on whether `document` exists), so we redirect `public/lib.js`
 * through `moduleNameMapper` to this file instead.
 *
 * Re-exports the same surface as public/lib.js while lazily requiring each
 * npm package on first property access or call so tests that only touch one
 * symbol do not pay the cold-load and heap cost of parsing all 20+ libraries
 * inside every Jest VM context.
 *
 * Tests that need a specific export tweaked can still
 * `jest.unstable_mockModule('../../public/lib.js', ...)` to override.
 */

import { createRequire } from 'node:module';
import DOMPurifyFactory from 'dompurify';

const require = createRequire(import.meta.url);
// Jest's sandboxed createRequire rejects pure ESM packages (e.g. chevrotain,
// chalk). Node 24's native createRequire loads them synchronously via require(esm).
const nativeModule = typeof process.getBuiltinModule === 'function'
    ? process.getBuiltinModule('node:module')
    : null;
const nativeRequire = nativeModule ? nativeModule.createRequire(import.meta.url) : require;

function createLazyProxy(base, load) {
    let loaded;
    const getTarget = () => {
        if (loaded === undefined) {
            loaded = load();
        }
        return loaded;
    };
    const proxy = new Proxy(base, {
        apply(_target, thisArg, args) {
            return Reflect.apply(getTarget(), thisArg, args);
        },
        construct(_target, args, newTarget) {
            const real = getTarget();
            return Reflect.construct(real, args, newTarget === proxy ? real : newTarget);
        },
        get(_target, prop) {
            const real = getTarget();
            return Reflect.get(real, prop, real);
        },
        set(_target, prop, value) {
            const real = getTarget();
            return Reflect.set(real, prop, value, real);
        },
        has(_target, prop) {
            return Reflect.has(getTarget(), prop);
        },
        ownKeys(target) {
            const keys = new Set(Reflect.ownKeys(getTarget()));
            for (const key of Reflect.ownKeys(target)) {
                keys.add(key);
            }
            return [...keys];
        },
        getOwnPropertyDescriptor(target, prop) {
            const descriptor = Reflect.getOwnPropertyDescriptor(getTarget(), prop);
            if (!descriptor) return undefined;
            const own = Reflect.getOwnPropertyDescriptor(target, prop);
            if (own && own.configurable === false) return own;
            return { ...descriptor, configurable: true };
        },
        defineProperty(target, prop, descriptor) {
            const ok = Reflect.defineProperty(getTarget(), prop, descriptor);
            if (ok && descriptor.configurable === false) {
                Reflect.defineProperty(target, prop, descriptor);
            }
            return ok;
        },
        deleteProperty(_target, prop) {
            return Reflect.deleteProperty(getTarget(), prop);
        },
        getPrototypeOf() {
            return Reflect.getPrototypeOf(getTarget());
        },
    });
    return proxy;
}

const lazyObject = (load) => createLazyProxy({}, load);
const lazyFunction = (load) => createLazyProxy(function () {}, load);

let fflateModule;
const loadFflate = () => (fflateModule ??= require('fflate'));

const lodash = lazyFunction(() => require('lodash'));
const Fuse = lazyFunction(() => require('fuse.js'));
const hljs = lazyObject(() => require('highlight.js'));
const localforage = lazyObject(() => require('localforage'));
const Handlebars = lazyObject(() => require('handlebars'));
const css = lazyObject(() => {
    const mod = require('@adobe/css-tools');
    return mod.default ?? mod;
});
const Bowser = lazyFunction(() => require('bowser'));
const DiffMatchPatch = lazyFunction(() => require('diff-match-patch'));
const showdown = lazyObject(() => require('showdown'));
const MarkdownIt = lazyFunction(() => require('markdown-it'));
const katex = lazyObject(() => require('katex'));
const moment = lazyFunction(() => require('moment'));
const seedrandom = lazyFunction(() => require('seedrandom'));
const Popper = lazyObject(() => require('@popperjs/core'));
const droll = lazyObject(() => require('droll'));
const chalk = lazyFunction(() => {
    const mod = nativeRequire('chalk');
    return mod.default ?? mod;
});
const yaml = lazyObject(() => require('yaml'));
const chevrotain = lazyObject(() => nativeRequire('chevrotain'));
const sha256 = lazyFunction(() => require('js-sha256').sha256);
const qrcode = lazyFunction(() => require('qrcode-generator'));
const jsQR = lazyFunction(() => require('jsqr'));

// Under `@jest-environment jsdom`, ESM `import ... from 'fflate'` resolves the
// package's `"browser": "esm/browser.js"` field which Jest cannot parse without
// Babel transforms; loading via Node CJS gives the real fflate implementation
// identically across node and jsdom test environments.
const gzipSync = (...args) => loadFflate().gzipSync(...args);
const gzip = (...args) => loadFflate().gzip(...args);

// In browsers `import DOMPurify from 'dompurify'` returns a pre-bound
// sanitizer (window is already there). In node it returns a factory the
// caller is meant to bind to a window. Tests don't have one, so wrap with
// an identity sanitize() — good enough for tests that just want the
// markdown-rendered HTML through unchanged; tests with real XSS payloads
// should bring their own JSDOM via `@jest-environment jsdom`.
const DOMPurify = typeof DOMPurifyFactory?.sanitize === 'function'
    ? DOMPurifyFactory
    : Object.assign(() => {}, {
        sanitize: (html) => String(html ?? ''),
        addHook: () => {},
        removeHook: () => {},
        removeAllHooks: () => {},
        isSupported: false,
        version: 'jest-stub',
    });

// SVGInject + slideToggle touch the DOM at module-load and are not exercised
// by unit tests. morphdom lazily loads the real package under jsdom tests
// while remaining a no-op stub under Node-only test environments.
const SVGInject = () => {};
const slideToggle = () => {};
const morphdom = lazyFunction(() => {
    if (typeof document === 'undefined') {
        return (from, to) => to;
    }
    const mod = require('morphdom');
    return mod.default ?? mod;
});

// Mirror lib.js's async optional-bundle helpers; nothing in tests exercises
// these, but we keep the signature so anything that grabs the reference
// at module load doesn't crash.
export async function getReadability() { return { Readability: null, isProbablyReaderable: () => false }; }
export async function getDiff2Html() { return () => ''; }
export async function getQrTools() { return { qrcode, jsQR }; }
export function getLoadedKatex() { return katex; }
export async function getKatex() { return katex; }
export async function ensureHljsExtraLanguages() {}
export function initLibraryShims() {}

const libBundle = {
    lodash, Fuse, DOMPurify, hljs, localforage, Handlebars, css, Bowser,
    DiffMatchPatch, SVGInject, showdown, MarkdownIt, katex, moment, seedrandom, Popper, droll,
    morphdom, slideToggle, chalk, yaml, chevrotain, gzipSync, gzip, sha256,
    getReadability, getDiff2Html, getQrTools, getKatex, getLoadedKatex, ensureHljsExtraLanguages,
    initialized: true,
};

export {
    lodash, Fuse, DOMPurify, hljs, localforage, Handlebars, css, Bowser,
    DiffMatchPatch, SVGInject, showdown, MarkdownIt, katex, moment, seedrandom, Popper, droll,
    morphdom, slideToggle, chalk, yaml, chevrotain, gzipSync, gzip, sha256,
    qrcode, jsQR,
};

export default libBundle;
