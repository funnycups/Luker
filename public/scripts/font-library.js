/**
 * Client-side custom font library controller (Layer 1).
 *
 * Loads uploaded local fonts and sanitized online font manifests from `/api/fonts/*`,
 * registers their `@font-face` rules into `<style id="luker-user-fonts-style">`
 * before `#theme-overrides-style`, and notifies UI subscribers on updates.
 */

export const USER_FONTS_STYLE_ID = 'luker-user-fonts-style';
export const USER_FONT_PRESET_PREFIX = 'user-font:';

const SAFE_FONT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const SAFE_FAMILY_RE = /^LukerFont_[a-z0-9_-]+$/;
const ALLOWED_CSS_FORMATS = new Set(['woff2', 'woff', 'truetype', 'opentype']);
const ALLOWED_FONT_DISPLAY = new Set(['auto', 'block', 'swap', 'fallback', 'optional']);
const SAFE_CSS_URL_RE = /^(?:\/user\/fonts\/[^\s"'()<>\\]+|https?:\/\/[^\s"'()<>\\]+)$/i;

/** @type {Array<Record<string, any>>} */
let cachedFonts = [];
let loaded = false;
/** @type {Promise<Array<Record<string, any>>> | null} */
let inflightLoadPromise = null;
/** @type {Set<(fonts: Array<Record<string, any>>) => void>} */
const changeListeners = new Set();

let getRequestHeadersCallback = ({ omitContentType = false } = {}) => (
    omitContentType ? {} : { 'Content-Type': 'application/json' }
);
let fetchCallback = null;

function resolveFetch() {
    if (typeof fetchCallback === 'function') return fetchCallback;
    return globalThis.fetch.bind(globalThis);
}

/**
 * Configures runtime callbacks for the font library controller.
 * @param {{ getRequestHeaders?: Function, fetchImpl?: Function }} [options]
 */
export function initFontLibrary({ getRequestHeaders, fetchImpl } = {}) {
    if (typeof getRequestHeaders === 'function') {
        getRequestHeadersCallback = getRequestHeaders;
    }
    if (fetchImpl !== undefined) {
        fetchCallback = typeof fetchImpl === 'function' ? fetchImpl : null;
    }
}

/**
 * Returns true when `presetId` is a valid `user-font:<id>` reference.
 * @param {unknown} presetId
 * @returns {boolean}
 */
export function isUserFontPresetId(presetId) {
    if (typeof presetId !== 'string' || !presetId.startsWith(USER_FONT_PRESET_PREFIX)) {
        return false;
    }
    const id = presetId.slice(USER_FONT_PRESET_PREFIX.length);
    return SAFE_FONT_ID_RE.test(id);
}

/**
 * Extracts the font ID from a `user-font:<id>` preset string, or returns `''`.
 * @param {unknown} presetId
 * @returns {string}
 */
export function extractUserFontId(presetId) {
    return isUserFontPresetId(presetId) ? String(presetId).slice(USER_FONT_PRESET_PREFIX.length) : '';
}

function escapeCssUrl(url) {
    return String(url).replace(/["\\]/g, (ch) => `\\${ch}`);
}

/**
 * Builds deterministic, sanitized `@font-face` CSS text from structured custom font entries.
 * Only entries with `valid === true` are emitted.
 * @param {Array<Record<string, any>>} fonts
 * @returns {string}
 */
export function buildUserFontsStylesheetCss(fonts) {
    if (!Array.isArray(fonts) || fonts.length === 0) {
        return '';
    }
    const blocks = [];

    for (const entry of fonts) {
        if (!entry || entry.valid !== true) continue;
        const family = typeof entry.family === 'string' && SAFE_FAMILY_RE.test(entry.family) ? entry.family : '';
        if (!family) continue;

        if (entry.source === 'local') {
            const url = typeof entry.url === 'string' ? entry.url.trim() : '';
            if (!SAFE_CSS_URL_RE.test(url)) continue;
            const cssFormat = typeof entry.cssFormat === 'string' && ALLOWED_CSS_FORMATS.has(entry.cssFormat)
                ? entry.cssFormat
                : null;
            const srcExpr = cssFormat
                ? `url("${escapeCssUrl(url)}") format("${cssFormat}")`
                : `url("${escapeCssUrl(url)}")`;
            blocks.push(
                '@font-face {\n'
                + `    font-family: "${family}";\n`
                + `    src: ${srcExpr};\n`
                + '    font-display: swap;\n'
                + '}',
            );
            continue;
        }

        if ((entry.source === 'remote-css' || entry.source === 'remote-file') && Array.isArray(entry.faces)) {
            for (const face of entry.faces) {
                if (!face || !Array.isArray(face.src) || face.src.length === 0) continue;
                const srcParts = [];
                for (const item of face.src) {
                    const url = typeof item?.url === 'string' ? item.url.trim() : '';
                    if (!SAFE_CSS_URL_RE.test(url)) continue;
                    const fmt = typeof item?.format === 'string' && ALLOWED_CSS_FORMATS.has(item.format)
                        ? item.format
                        : null;
                    srcParts.push(
                        fmt
                            ? `url("${escapeCssUrl(url)}") format("${fmt}")`
                            : `url("${escapeCssUrl(url)}")`,
                    );
                }
                if (srcParts.length === 0) continue;

                const lines = [
                    `    font-family: "${family}";`,
                    `    src: ${srcParts.join(', ')};`,
                ];
                if (typeof face.weight === 'string' && face.weight) {
                    lines.push(`    font-weight: ${face.weight};`);
                }
                if (typeof face.style === 'string' && face.style) {
                    lines.push(`    font-style: ${face.style};`);
                }
                if (typeof face.stretch === 'string' && face.stretch) {
                    lines.push(`    font-stretch: ${face.stretch};`);
                }
                const display = typeof face.display === 'string' && ALLOWED_FONT_DISPLAY.has(face.display)
                    ? face.display
                    : 'swap';
                lines.push(`    font-display: ${display};`);
                if (typeof face.unicodeRange === 'string' && face.unicodeRange) {
                    lines.push(`    unicode-range: ${face.unicodeRange};`);
                }
                blocks.push(`@font-face {\n${lines.join('\n')}\n}`);
            }
        }
    }

    return blocks.join('\n\n');
}

/**
 * Mounts or updates `<style id="luker-user-fonts-style">` inside `document.head`
 * positioned before `#theme-overrides-style`.
 * @param {Array<Record<string, any>>} [fonts]
 */
export function syncUserFontsStylesheet(fonts = cachedFonts) {
    if (typeof document === 'undefined' || !document.head) return;
    const cssText = buildUserFontsStylesheetCss(fonts);
    let styleEl = document.getElementById(USER_FONTS_STYLE_ID);

    if (!cssText) {
        if (styleEl) styleEl.remove();
        return;
    }

    if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = USER_FONTS_STYLE_ID;
        const overridesAnchor = document.getElementById('theme-overrides-style');
        if (overridesAnchor && overridesAnchor.parentNode === document.head) {
            document.head.insertBefore(styleEl, overridesAnchor);
        } else {
            document.head.appendChild(styleEl);
        }
    }
    if (styleEl.textContent !== cssText) {
        styleEl.textContent = cssText;
    }
}

function notifyListeners() {
    const snapshot = getUserFonts();
    for (const listener of changeListeners) {
        try {
            listener(snapshot);
        } catch (err) {
            console.error('[Fonts] Font change listener failed:', err);
        }
    }
}

function applyLoadedFonts(nextFonts) {
    cachedFonts = Array.isArray(nextFonts) ? nextFonts : [];
    loaded = true;
    syncUserFontsStylesheet(cachedFonts);
    notifyListeners();
    return getUserFonts();
}

async function readErrorMessage(response, fallback) {
    try {
        const data = await response.json();
        if (typeof data?.message === 'string' && data.message.trim()) {
            return data.message.trim();
        }
        if (typeof data?.detail === 'string' && data.detail.trim()) {
            return data.detail.trim();
        }
        if (typeof data?.error === 'string' && data.error.trim()) {
            return data.error.trim();
        }
    } catch {
        // Ignore non-JSON error payloads
    }
    return `${fallback} (HTTP ${response.status})`;
}

/**
 * Loads the authenticated user's custom font list from `/api/fonts/list`.
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function loadUserFonts({ force = false } = {}) {
    if (loaded && !force) {
        return getUserFonts();
    }
    if (inflightLoadPromise && !force) {
        return inflightLoadPromise;
    }

    const requestPromise = (async () => {
        const response = await resolveFetch()('/api/fonts/list', {
            method: 'GET',
            headers: getRequestHeadersCallback({ omitContentType: true }),
            cache: force ? 'no-cache' : 'default',
        });
        if (!response.ok) {
            throw new Error(await readErrorMessage(response, 'Failed to load custom fonts'));
        }
        const data = await response.json();
        const fonts = Array.isArray(data?.fonts) ? data.fonts : [];
        return applyLoadedFonts(fonts);
    })();

    inflightLoadPromise = requestPromise;
    try {
        return await requestPromise;
    } finally {
        if (inflightLoadPromise === requestPromise) {
            inflightLoadPromise = null;
        }
    }
}

/**
 * Forces a fresh reload of custom fonts from the server (e.g. after cross-device sync).
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function refreshUserFonts() {
    return loadUserFonts({ force: true });
}

/**
 * Returns whether the custom font library has completed at least one server load.
 * @returns {boolean}
 */
export function isUserFontsLoaded() {
    return loaded;
}

/**
 * Returns a shallow copy of the currently cached custom font entries.
 * @returns {Array<Record<string, any>>}
 */
export function getUserFonts() {
    return cachedFonts.slice();
}

/**
 * Looks up a cached custom font entry by ID.
 * @param {string} id
 * @returns {Record<string, any> | null}
 */
export function getUserFontById(id) {
    if (typeof id !== 'string' || !id) return null;
    return cachedFonts.find((entry) => entry?.id === id) || null;
}

/**
 * Builds the CSS `font-family` stack for a valid custom font ID, or returns `null` if unavailable/invalid.
 * @param {string} id
 * @returns {string | null}
 */
export function getUserFontCssStack(id) {
    const entry = getUserFontById(id);
    if (!entry || entry.valid !== true || typeof entry.family !== 'string' || !SAFE_FAMILY_RE.test(entry.family)) {
        return null;
    }
    return `"${entry.family}", system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
}

/**
 * Uploads a local font file (`.woff2`, `.woff`, `.ttf`, `.otf`) to `/api/fonts/upload`.
 * @param {File | Blob} file
 * @param {{ name?: string, filename?: string }} [options]
 * @returns {Promise<Record<string, any>>}
 */
export async function uploadUserFont(file, { name, filename } = {}) {
    if (!file) {
        throw new Error('Font file is required.');
    }
    const formData = new FormData();
    const uploadName = filename || (typeof file.name === 'string' && file.name) || 'font.woff2';
    formData.append('avatar', file, uploadName);
    if (typeof name === 'string' && name.trim()) {
        formData.append('name', name.trim());
    }

    const response = await resolveFetch()('/api/fonts/upload', {
        method: 'POST',
        headers: getRequestHeadersCallback({ omitContentType: true }),
        body: formData,
    });
    if (!response.ok) {
        throw new Error(await readErrorMessage(response, 'Failed to upload custom font'));
    }
    const data = await response.json();
    await loadUserFonts({ force: true });
    return data.font;
}

/**
 * Imports an online font stylesheet or direct font URL via `/api/fonts/import-url`.
 * @param {string} url
 * @param {{ name?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<{ fonts: Array<Record<string, any>> }>}
 */
export async function importRemoteFont(url, { name, signal } = {}) {
    const payload = { url: String(url || '').trim() };
    if (typeof name === 'string' && name.trim()) {
        payload.name = name.trim();
    }

    const response = await resolveFetch()('/api/fonts/import-url', {
        method: 'POST',
        headers: getRequestHeadersCallback(),
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
        throw new Error(await readErrorMessage(response, 'Failed to import online font'));
    }
    const data = await response.json();
    await loadUserFonts({ force: true });
    return { fonts: Array.isArray(data?.fonts) ? data.fonts : [] };
}

/**
 * Renames an existing custom font's display name via `/api/fonts/rename`.
 * @param {string} id
 * @param {string} name
 * @returns {Promise<Record<string, any>>}
 */
export async function renameUserFont(id, name) {
    const response = await resolveFetch()('/api/fonts/rename', {
        method: 'POST',
        headers: getRequestHeadersCallback(),
        body: JSON.stringify({ id, name }),
    });
    if (!response.ok) {
        throw new Error(await readErrorMessage(response, 'Failed to rename custom font'));
    }
    const data = await response.json();
    await loadUserFonts({ force: true });
    return data.font;
}

/**
 * Deletes a custom font (including corrupt/orphaned entries) via `/api/fonts/delete`.
 * @param {string} id
 * @returns {Promise<{ deleted: true, id: string }>}
 */
export async function deleteUserFont(id) {
    const response = await resolveFetch()('/api/fonts/delete', {
        method: 'POST',
        headers: getRequestHeadersCallback(),
        body: JSON.stringify({ id }),
    });
    if (!response.ok) {
        throw new Error(await readErrorMessage(response, 'Failed to delete custom font'));
    }
    const data = await response.json();
    await loadUserFonts({ force: true });
    return data;
}

/**
 * Subscribes to custom font library changes.
 * @param {(fonts: Array<Record<string, any>>) => void} listener
 * @returns {() => void}
 */
export function onUserFontsChanged(listener) {
    if (typeof listener !== 'function') return () => {};
    changeListeners.add(listener);
    return () => {
        changeListeners.delete(listener);
    };
}

/**
 * Resets in-memory font cache and listeners (for unit tests).
 */
export function resetFontLibraryForTests() {
    cachedFonts = [];
    loaded = false;
    inflightLoadPromise = null;
    changeListeners.clear();
    fetchCallback = null;
    getRequestHeadersCallback = ({ omitContentType = false } = {}) => (
        omitContentType ? {} : { 'Content-Type': 'application/json' }
    );
    if (typeof document !== 'undefined') {
        document.getElementById(USER_FONTS_STYLE_ID)?.remove();
    }
}
