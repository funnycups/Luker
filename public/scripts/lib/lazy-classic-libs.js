// SPDX-License-Identifier: AGPL-3.0-or-later
//
// On-demand single-flight loaders for rare classic <script>/<link> UI assets
// (Cropper.js for avatar cropping and izoomify for avatar magnification) so
// first paint never downloads or executes them until invoked.

import { resolvePublicAssetUrl } from './asset-url.js';

let cropperPromise = null;
let izoomifyPromise = null;

function ensureStylesheet(doc, id, relPath) {
    if (!doc?.head) return;
    if (doc.getElementById(id)) return;
    const href = resolvePublicAssetUrl(relPath);
    for (const existing of doc.head.querySelectorAll('link[rel="stylesheet"]')) {
        const rawHref = existing.getAttribute('href') || '';
        if (rawHref === href || rawHref.endsWith(`/${relPath}`) || rawHref === relPath) {
            return;
        }
    }
    const link = doc.createElement('link');
    link.id = id;
    link.rel = 'stylesheet';
    link.href = href;
    doc.head.appendChild(link);
}

function loadClassicScript(doc, id, relPath) {
    return new Promise((resolve, reject) => {
        if (!doc?.head) {
            resolve();
            return;
        }
        const existing = doc.getElementById(id);
        if (existing) {
            if (existing.dataset.loaded === '1') {
                resolve();
                return;
            }
            existing.addEventListener('load', () => resolve(), { once: true });
            existing.addEventListener('error', () => reject(new Error(`Failed to load script: ${relPath}`)), { once: true });
            return;
        }
        const script = doc.createElement('script');
        script.id = id;
        script.src = resolvePublicAssetUrl(relPath);
        script.async = false;
        script.addEventListener('load', () => {
            script.dataset.loaded = '1';
            resolve();
        }, { once: true });
        script.addEventListener('error', () => {
            script.remove();
            reject(new Error(`Failed to load script: ${relPath}`));
        }, { once: true });
        doc.head.appendChild(script);
    });
}

/**
 * Loads Cropper.js + jquery-cropper and its stylesheet once on demand.
 * @param {Document} [doc=globalThis.document]
 * @returns {Promise<void>}
 */
export function ensureCropperLoaded(doc = globalThis.document) {
    const jq = doc?.defaultView?.jQuery || globalThis.jQuery;
    if (typeof jq?.fn?.cropper === 'function') {
        return Promise.resolve();
    }
    if (!cropperPromise) {
        ensureStylesheet(doc, 'luker-cropper-css', 'css/cropper.min.css');
        cropperPromise = loadClassicScript(doc, 'luker-cropper-js', 'lib/cropper.min.js')
            .then(() => loadClassicScript(doc, 'luker-jquery-cropper-js', 'lib/jquery-cropper.min.js'))
            .catch((error) => {
                cropperPromise = null;
                throw error;
            });
    }
    return cropperPromise;
}

/**
 * Loads jquery.izoomify.js once on demand for zoomed avatar magnification.
 * @param {Document} [doc=globalThis.document]
 * @returns {Promise<void>}
 */
export function ensureIzoomifyLoaded(doc = globalThis.document) {
    const jq = doc?.defaultView?.jQuery || globalThis.jQuery;
    if (typeof jq?.fn?.izoomify === 'function') {
        return Promise.resolve();
    }
    if (!izoomifyPromise) {
        izoomifyPromise = loadClassicScript(doc, 'luker-izoomify-js', 'lib/jquery.izoomify.js')
            .catch((error) => {
                izoomifyPromise = null;
                throw error;
            });
    }
    return izoomifyPromise;
}
