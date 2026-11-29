/**
 * Normalizes a manifest's `loading_order` to a comparable number.
 * Missing or non-numeric values map to +Infinity so they sort deterministically
 * after explicit orders and group together instead of producing NaN.
 * @param {object} manifest Extension manifest
 * @returns {number} Normalized loading order
 */
export function normalizeExtensionLoadingOrder(manifest) {
    const raw = manifest?.loading_order;
    if (raw === undefined || raw === null || raw === '') {
        return Number.POSITIVE_INFINITY;
    }
    const parsed = Number.parseInt(String(raw), 10);
    return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/**
 * Total-order comparator for extension manifests sorted by loading_order, then display_name.
 * @param {object} a
 * @param {object} b
 * @returns {number}
 */
export function compareManifestsByOrder(a, b) {
    const orderA = normalizeExtensionLoadingOrder(a);
    const orderB = normalizeExtensionLoadingOrder(b);
    if (orderA !== orderB) {
        return orderA < orderB ? -1 : 1;
    }
    return String(a?.display_name ?? '').localeCompare(String(b?.display_name ?? ''));
}

/**
 * Total-order comparator for extension manifests sorted by display_name, then loading_order.
 * @param {object} a
 * @param {object} b
 * @returns {number}
 */
export function compareManifestsByName(a, b) {
    const nameComparison = String(a?.display_name ?? '').localeCompare(String(b?.display_name ?? ''));
    if (nameComparison !== 0) {
        return nameComparison;
    }
    const orderA = normalizeExtensionLoadingOrder(a);
    const orderB = normalizeExtensionLoadingOrder(b);
    if (orderA !== orderB) {
        return orderA < orderB ? -1 : 1;
    }
    return 0;
}

/**
 * Sorts `[name, manifest]` entries by loading_order and partitions them into
 * consecutive parallel batches that share the same normalized loading_order.
 * @param {Array<[string, object]>} entries
 * @returns {Array<Array<[string, object]>>}
 */
export function groupExtensionsByLoadingOrder(entries) {
    const sorted = [...entries].sort((a, b) => compareManifestsByOrder(a[1], b[1]));
    const groups = [];
    let groupStart = 0;

    while (groupStart < sorted.length) {
        const groupOrder = normalizeExtensionLoadingOrder(sorted[groupStart][1]);
        let groupEnd = groupStart + 1;
        while (
            groupEnd < sorted.length &&
            normalizeExtensionLoadingOrder(sorted[groupEnd][1]) === groupOrder
        ) {
            groupEnd++;
        }
        groups.push(sorted.slice(groupStart, groupEnd));
        groupStart = groupEnd;
    }

    return groups;
}

/**
 * Finds an existing extension `<link>` element by exact `data-extension-src` URL.
 * Matching by exact URL avoids selector-sanitization collisions between distinct
 * extension paths (for example non-ASCII folder names of equal length).
 * @param {Document} doc
 * @param {string} url
 * @returns {HTMLLinkElement | null}
 */
function findExtensionStylesheetLink(doc, url) {
    const links = doc.querySelectorAll('link[data-extension-src]');
    for (const link of links) {
        if (link?.dataset?.extensionSrc === url) {
            return /** @type {HTMLLinkElement} */ (link);
        }
    }
    return null;
}

/**
 * Loads an extension stylesheet once per exact URL and guarantees the returned
 * Promise always settles (including when the `<link>` is already present or in flight).
 * @param {object} options
 * @param {Document} options.doc Document to mount into
 * @param {string} options.url Stylesheet URL
 * @param {string} options.id Legacy sanitized DOM id for inspection
 * @param {(event: any, url: string) => string} [options.formatError] Error formatter
 * @returns {Promise<void>}
 */
export function loadExtensionStylesheet({ doc, url, id, formatError = (_e, targetUrl) => `Failed to load stylesheet ${targetUrl}` }) {
    const existing = findExtensionStylesheetLink(doc, url);

    if (existing) {
        const state = existing.dataset?.extensionLoadState;
        if (state === 'loaded' || existing.sheet) {
            return Promise.resolve();
        }
        if (state === 'loading') {
            return new Promise((resolve, reject) => {
                existing.addEventListener('load', () => resolve(), { once: true });
                existing.addEventListener('error', (event) => reject(new Error(formatError(event, url))), { once: true });
            });
        }
        if (state === 'error') {
            existing.remove();
        } else {
            return Promise.resolve();
        }
    }

    return new Promise((resolve, reject) => {
        const link = doc.createElement('link');
        link.id = id;
        link.rel = 'stylesheet';
        link.type = 'text/css';
        link.href = url;
        link.dataset.extensionSrc = url;
        link.dataset.extensionLoadState = 'loading';
        link.onload = function () {
            link.dataset.extensionLoadState = 'loaded';
            resolve();
        };
        link.onerror = function (event) {
            link.dataset.extensionLoadState = 'error';
            reject(new Error(formatError(event, url)));
        };
        doc.head.appendChild(link);
    });
}

/**
 * Finds an existing extension `<script>` marker by exact `data-extension-src` URL.
 * @param {object} options
 * @param {Document} options.doc
 * @param {string} options.url
 * @returns {HTMLScriptElement | null}
 */
export function findLoadedExtensionScript({ doc, url }) {
    const scripts = doc.querySelectorAll('script[data-extension-src]');
    for (const script of scripts) {
        if (script?.dataset?.extensionSrc === url) {
            return /** @type {HTMLScriptElement} */ (script);
        }
    }
    return null;
}
