// SPDX-License-Identifier: AGPL-3.0-or-later
//
// On-demand single-flight loader for legacy Select2 assets so first paint loads
// zero Select2 CSS/JS while third-party extensions still receive a synchronous,
// dialog-top-layer-safe `$.fn.select2` before their modules evaluate.

import { resolvePublicAssetUrl } from './asset-url.js';

const LAZY_STUB_FLAG = '__lukerLazySelect2Stub';
const DIALOG_PATCHED_FLAG = '__lukerSelect2DialogPatched';

const LEGACY_STYLESHEETS = [
    { id: 'luker-legacy-select2-css', relPath: 'css/select2.min.css' },
    { id: 'luker-legacy-select2-overrides-css', relPath: 'css/select2-overrides.css' },
];

const LEGACY_SCRIPTS = [
    { id: 'luker-legacy-select2-js', relPath: 'lib/select2.min.js' },
    { id: 'luker-legacy-select2-placeholder-js', relPath: 'lib/select2-search-placeholder.js' },
];

/** @type {WeakMap<Document, { loaded: boolean, inflight: Promise<void> | null, loadedScripts: Set<string>, dialogOpeningBound: boolean, pendingCalls: Array<{ elements: Element[], args: any[] }> }>} */
const LOADER_STATE_BY_DOC = new WeakMap();

/** Elements initialized with an explicit caller-supplied `dropdownParent` must not be rebound automatically. */
const EXPLICIT_DROPDOWN_PARENT_ELEMENTS = new WeakSet();

function getLoaderState(doc) {
    let state = LOADER_STATE_BY_DOC.get(doc);
    if (!state) {
        state = {
            loaded: false,
            inflight: null,
            loadedScripts: new Set(),
            dialogOpeningBound: false,
            pendingCalls: [],
        };
        LOADER_STATE_BY_DOC.set(doc, state);
    }
    return state;
}

function resolveJQuery(doc, explicitJq = null) {
    if (typeof explicitJq === 'function') return explicitJq;
    const winJq = doc?.defaultView?.jQuery;
    if (typeof winJq === 'function') return winJq;
    if (typeof globalThis.jQuery === 'function') return globalThis.jQuery;
    return null;
}

function isRealSelect2Loaded(jq) {
    return (
        typeof jq?.fn?.select2 === 'function'
        && !jq.fn.select2[LAZY_STUB_FLAG]
        && Boolean(jq.fn.select2.amd)
    );
}

/**
 * Atomically promotes a lazy stub that already received `select2.min.js`'s AMD
 * registry into the real Select2 jQuery plugin without ever deleting
 * `jq.fn.select2` during script loading.
 *
 * @param {any} jq
 */
function promoteStubToRealSelect2(jq) {
    const current = jq?.fn?.select2;
    if (typeof current !== 'function' || !current[LAZY_STUB_FLAG]) {
        return;
    }
    const amd = current.amd;
    if (!amd || typeof amd.require !== 'function') {
        return;
    }
    const Select2 = amd.require('select2/core');
    const Defaults = amd.require('select2/defaults');
    const Utils = amd.require('select2/utils');
    const chainableMethods = ['open', 'close', 'destroy'];

    const realSelect2 = function select2(options, ...args) {
        const normalized = options || {};
        if (typeof normalized === 'object') {
            this.each(function () {
                const instanceOptions = jq.extend(true, {}, normalized);
                new Select2(jq(this), instanceOptions);
            });
            return this;
        }
        if (typeof normalized === 'string') {
            let ret;
            this.each(function () {
                const instance = Utils.GetData(this, 'select2');
                if (instance == null && globalThis.console?.error) {
                    globalThis.console.error(`The select2('${normalized}') method was called on an element that is not using Select2.`);
                }
                ret = instance[normalized].apply(instance, args);
            });
            return chainableMethods.indexOf(normalized) > -1 ? this : ret;
        }
        throw new Error(`Invalid arguments for Select2: ${normalized}`);
    };

    realSelect2.defaults = Defaults;
    realSelect2.amd = amd;
    jq.fn.select2 = realSelect2;
}

function ensureStylesheet(doc, { id, relPath }) {
    if (!doc?.head) return;
    const href = resolvePublicAssetUrl(relPath);
    if (doc.getElementById(id)) return;
    for (const existing of doc.head.querySelectorAll('link[rel="stylesheet"]')) {
        const rawHref = existing.getAttribute('href') || '';
        if (rawHref === href || rawHref.endsWith(`/${relPath}`) || rawHref === relPath) {
            return;
        }
    }

    const link = doc.createElement('link');
    link.id = id;
    link.rel = 'stylesheet';
    link.type = 'text/css';
    link.href = href;

    const anchor = doc.head.querySelector('link[href*="css/user.css"], #theme-overrides-style');
    if (anchor && anchor.parentNode === doc.head) {
        doc.head.insertBefore(link, anchor);
    } else {
        doc.head.appendChild(link);
    }
}

function loadClassicScript(doc, { id, relPath }) {
    const src = resolvePublicAssetUrl(relPath);
    const existingById = doc.getElementById(id);
    if (existingById && existingById.dataset?.loaded === '1') {
        return Promise.resolve();
    }
    for (const existing of doc.querySelectorAll('script[src]')) {
        const rawSrc = existing.getAttribute('src') || '';
        if ((rawSrc === src || rawSrc.endsWith(`/${relPath}`) || rawSrc === relPath) && existing.dataset?.loaded === '1') {
            return Promise.resolve();
        }
    }

    return new Promise((resolve, reject) => {
        const script = doc.createElement('script');
        script.id = id;
        script.src = src;
        script.async = false;

        const onLoad = () => {
            cleanup();
            if (script.dataset) {
                script.dataset.loaded = '1';
            }
            resolve();
        };
        const onError = () => {
            cleanup();
            script.remove();
            reject(new Error(`Failed to load legacy Select2 script: ${src}`));
        };
        const cleanup = () => {
            script.removeEventListener('load', onLoad);
            script.removeEventListener('error', onError);
        };

        script.addEventListener('load', onLoad);
        script.addEventListener('error', onError);
        (doc.body || doc.head).appendChild(script);
    });
}

function bindDialogOpeningRebind(doc, jq) {
    if (!doc || typeof jq !== 'function') {
        return;
    }
    const state = getLoaderState(doc);
    if (state.dialogOpeningBound) {
        return;
    }
    state.dialogOpeningBound = true;

    jq(doc).on('select2:opening', (event) => {
        const target = event?.target;
        if (!target || EXPLICIT_DROPDOWN_PARENT_ELEMENTS.has(target) || typeof target.closest !== 'function') {
            return;
        }
        const dialog = target.closest('dialog');
        if (!dialog) {
            return;
        }
        const s2 = jq(target).data('select2');
        if (!s2) {
            return;
        }
        const currentParent = s2.dropdown?.$dropdownParent?.[0] ?? s2.options?.get?.('dropdownParent')?.[0];
        if (currentParent === dialog) {
            return;
        }
        const $dialog = jq(dialog);
        if (typeof s2.options?.set === 'function') {
            s2.options.set('dropdownParent', $dialog);
        }
        if (s2.dropdown) {
            s2.dropdown.$dropdownParent = $dialog;
        }
    });
}

function patchSelect2DialogDropdownParent(jq, doc = null) {
    const realSelect2 = jq?.fn?.select2;
    if (typeof realSelect2 !== 'function' || realSelect2[LAZY_STUB_FLAG]) {
        return;
    }
    bindDialogOpeningRebind(doc, jq);
    if (realSelect2[DIALOG_PATCHED_FLAG]) {
        return;
    }

    const wrappedSelect2 = function patchedSelect2(options, ...rest) {
        const isInitCall = options === undefined
            || (options !== null && typeof options === 'object' && !Array.isArray(options));
        if (!isInitCall) {
            return realSelect2.call(this, options, ...rest);
        }
        if (options && options.dropdownParent) {
            this.each(function () {
                if (this && typeof this === 'object') {
                    EXPLICIT_DROPDOWN_PARENT_ELEMENTS.add(this);
                }
            });
            return realSelect2.call(this, options, ...rest);
        }
        return this.each(function () {
            const dialog = typeof this?.closest === 'function' ? this.closest('dialog') : null;
            if (dialog) {
                const nextOptions = { ...(options || {}), dropdownParent: jq(dialog) };
                realSelect2.call(jq(this), nextOptions, ...rest);
            } else {
                realSelect2.call(jq(this), options, ...rest);
            }
        });
    };

    Object.assign(wrappedSelect2, realSelect2);
    Object.defineProperty(wrappedSelect2, DIALOG_PATCHED_FLAG, {
        value: true,
        configurable: true,
    });
    jq.fn.select2 = wrappedSelect2;
}

/**
 * Installs a lightweight on-demand `jQuery.fn.select2` stub when real Select2
 * has not yet loaded so direct inline `$(el).select2(opts)` calls trigger lazy
 * asset loading and replay once ready.
 *
 * @param {{ doc?: Document, jq?: Function | null }} [options]
 */
export function installLazySelect2Hook({ doc = globalThis.document, jq = null } = {}) {
    const targetJq = resolveJQuery(doc, jq);
    if (!targetJq?.fn) return;

    if (typeof targetJq.fn.select2 === 'function') {
        if (!targetJq.fn.select2[LAZY_STUB_FLAG]) {
            patchSelect2DialogDropdownParent(targetJq, doc);
        }
        return;
    }

    const lazyStub = function lazySelect2Stub(...args) {
        if (doc) {
            const state = getLoaderState(doc);
            state.pendingCalls.push({
                elements: Array.from(this),
                args,
            });
        }
        void ensureLegacySelect2Loaded({ doc, jq: targetJq })
            .catch((err) => console.error('[select2] lazy load failed:', err));
        return this;
    };

    Object.defineProperty(lazyStub, LAZY_STUB_FLAG, {
        value: true,
        configurable: true,
    });
    targetJq.fn.select2 = lazyStub;
}

/**
 * Idempotently injects legacy Select2 stylesheets and scripts in strict order,
 * patches `$.fn.select2` to default `dropdownParent` to any ancestor `<dialog>`,
 * and replays any queued stub calls for still-connected elements.
 *
 * @param {{ doc?: Document, jq?: Function | null }} [options]
 * @returns {Promise<void>}
 */
export function ensureLegacySelect2Loaded({ doc = globalThis.document, jq = null } = {}) {
    if (!doc?.head) {
        return Promise.resolve();
    }

    const state = getLoaderState(doc);
    if (state.loaded) {
        patchSelect2DialogDropdownParent(resolveJQuery(doc, jq), doc);
        return Promise.resolve();
    }
    if (state.inflight) {
        return state.inflight;
    }

    state.inflight = (async () => {
        try {
            for (const stylesheet of LEGACY_STYLESHEETS) {
                ensureStylesheet(doc, stylesheet);
            }

            // Yield one microtask so consecutive synchronous $(el).select2(...) calls
            // in the same inline turn queue cleanly.
            await Promise.resolve();

            const targetJq = resolveJQuery(doc, jq);
            if (!isRealSelect2Loaded(targetJq)) {
                for (const scriptSpec of LEGACY_SCRIPTS) {
                    if (state.loadedScripts.has(scriptSpec.id)) {
                        continue;
                    }
                    await loadClassicScript(doc, scriptSpec);
                    state.loadedScripts.add(scriptSpec.id);
                }
                promoteStubToRealSelect2(resolveJQuery(doc, jq));
            }

            const finalJq = resolveJQuery(doc, jq);
            patchSelect2DialogDropdownParent(finalJq, doc);
            state.loaded = true;

            const queued = state.pendingCalls.splice(0);
            if (queued.length > 0 && typeof finalJq?.fn?.select2 === 'function' && !finalJq.fn.select2[LAZY_STUB_FLAG]) {
                for (const entry of queued) {
                    const liveElements = entry.elements.filter((el) => Boolean(el?.isConnected));
                    if (liveElements.length > 0) {
                        finalJq(liveElements).select2(...entry.args);
                    }
                }
            }
        } catch (err) {
            state.inflight = null;
            installLazySelect2Hook({ doc, jq: resolveJQuery(doc, jq) });
            throw err;
        }
    })();

    return state.inflight;
}
