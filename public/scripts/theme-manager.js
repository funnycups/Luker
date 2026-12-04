import { invalidateThemeResourceReads, readThemeDocument } from './named-resource-read.js';
import { normalizeThemePalettes } from './theme-palettes.js';

export const BUILTIN_THEME_STYLE_ID = 'builtin-theme-style';
export const CUSTOM_STYLE_ID = 'custom-style';
export const MINIMAL_MODE_STYLE_ID = 'minimal-mode-style';

function isNodeAfter(head, node, ref) {
    if (!head || !node || !ref || node === ref) {
        return false;
    }
    if (typeof node.compareDocumentPosition === 'function') {
        return Boolean(node.compareDocumentPosition(ref) & 2);
    }
    const children = head.children;
    if (children && typeof children.length === 'number') {
        let nodeIdx = -1;
        let refIdx = -1;
        for (let i = 0; i < children.length; i += 1) {
            if (children[i] === node) nodeIdx = i;
            if (children[i] === ref) refIdx = i;
        }
        return nodeIdx !== -1 && refIdx !== -1 && nodeIdx > refIdx;
    }
    return false;
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function stripInternalThemeFieldsClient(doc) {
    if (!isPlainObject(doc)) {
        return {};
    }
    const copy = { ...doc };
    delete copy.builtin;
    delete copy.builtin_stylesheet;
    delete copy._summary;
    delete copy.source;
    return copy;
}

/**
 * Sanitizes an imported theme JSON object sparsely without baking in fields
 * from the currently active theme (e.g., Lens bubbles or transparent chat tint).
 * Preserves unknown community/declarative metadata fields.
 * @param {unknown} parsed
 * @param {string} [resolvedName]
 * @returns {Record<string, any>}
 */
export function sanitizeImportedTheme(parsed, resolvedName = undefined) {
    if (!isPlainObject(parsed)) {
        throw new Error('Theme must be a JSON object');
    }
    const cleaned = stripInternalThemeFieldsClient(cloneJson(parsed));
    const name = typeof resolvedName === 'string' && resolvedName.trim()
        ? resolvedName.trim()
        : (typeof cleaned.name === 'string' ? cleaned.name.trim() : '');
    if (!name) {
        throw new Error('Missing name');
    }
    cleaned.name = name;

    if (cleaned.custom_css !== undefined) {
        cleaned.custom_css = String(cleaned.custom_css ?? '');
    }

    if (cleaned.palettes !== undefined) {
        const normalizedPalettes = normalizeThemePalettes(cleaned.palettes);
        if (normalizedPalettes) {
            cleaned.palettes = cloneJson(normalizedPalettes);
        } else {
            delete cleaned.palettes;
        }
    }

    if (cleaned.typography !== undefined && cleaned.typography !== true && !isPlainObject(cleaned.typography)) {
        delete cleaned.typography;
    }

    return cleaned;
}

/**
 * Compares a locally stored unsaved Custom CSS draft against the current server/disk CSS.
 * Ensures remote synced updates are never silently overwritten by stale local drafts.
 * @param {object} params
 * @param {{ baseHash?: string, draftCss?: string } | null | undefined} params.savedDraft
 * @param {string} params.serverCss
 * @param {(input: string) => string | number} params.hashFn
 * @returns {{ status: 'none' | 'clear' | 'draft' | 'conflict', css: string, draftCss?: string, baseHash?: string }}
 */
export function reconcileThemeCssDraft({ savedDraft, serverCss, hashFn }) {
    const base = String(serverCss ?? '');
    if (!savedDraft || typeof savedDraft.draftCss !== 'string' || typeof savedDraft.baseHash !== 'string') {
        return { status: 'none', css: base };
    }
    if (savedDraft.draftCss === base) {
        return { status: 'clear', css: base };
    }
    const serverHash = String(hashFn(base));
    if (savedDraft.baseHash === serverHash) {
        return { status: 'draft', css: savedDraft.draftCss, draftCss: savedDraft.draftCss, baseHash: serverHash };
    }
    return { status: 'conflict', css: base, draftCss: savedDraft.draftCss, baseHash: serverHash };
}

function normalizeThemeSource(source, fallbackBuiltin = false) {
    if (source === 'builtin' || source === 'user') {
        return source;
    }
    return fallbackBuiltin ? 'builtin' : 'user';
}

function getDocSource(doc) {
    if (!isPlainObject(doc)) {
        return 'user';
    }
    return normalizeThemeSource(doc.source, doc.builtin === true);
}

function makeEntryKey(name, source) {
    return `${source}:${name}`;
}

async function defaultFetchStylesheetText(stylesheetPath) {
    if (typeof stylesheetPath !== 'string' || !stylesheetPath) {
        return '';
    }
    const response = await fetch(stylesheetPath, {
        credentials: 'same-origin',
        cache: 'default',
    });
    if (!response.ok) {
        throw new Error(`Failed to fetch built-in stylesheet "${stylesheetPath}" (${response.status})`);
    }
    return await response.text();
}

/**
 * Creates a client-side Theme Manager that:
 * - tracks built-in (read-only) vs user/external themes including same-name coexistence (`source: 'user' | 'builtin'`)
 * - lazy-loads theme bodies via `/api/themes/get` on demand with optional `source` disambiguation
 * - mounts built-in stylesheets via `<link id="builtin-theme-style">` before `<style id="custom-style">`
 *   and keeps both before `<link id="minimal-mode-style">`
 * - proxies `power_user.custom_css` and `power_user.palettes` to session state (no automatic 300ms disk overwrites;
 *   user themes persist explicitly via Update Theme + local baseHash-checked draft; extensions writing
 *   `power_user.custom_css` on built-in themes apply to `<style id="custom-style">` for the session only)
 * - creates completely independent derived copies for both built-in and non-built-in themes
 */
export function createThemeManager({
    readTheme = (name, options) => readThemeDocument(name, options),
    fetchStylesheet = defaultFetchStylesheetText,
    invalidateReads = invalidateThemeResourceReads,
    normalizePalettes = normalizeThemePalettes,
    onCustomCssApplied = null,
    onCustomCssDraftChanged = null,
    onPalettesApplied = null,
    onBuiltinWriteBlocked = null,
    onStylesheetLoaded = null,
    getDocument = () => (typeof document !== 'undefined' ? document : null),
} = {}) {
    /** @type {Map<string, { name: string, source: 'user' | 'builtin', builtin: boolean }>} */
    const directory = new Map();
    /** @type {Map<string, Record<string, any>>} */
    const docCache = new Map();
    /** @type {Record<string, any> | null} */
    let activeThemeDoc = null;
    // Session-scoped CSS draft (for user themes) or session-only CSS overlay (for extensions on built-in themes).
    // Never mutates the cached disk master doc and resets on every theme switch.
    /** @type {string | null} */
    let sessionCustomCss = null;
    /** @type {any} */
    let sessionPalettes = undefined;
    // Detached in-memory fallback used only before any theme is active or when
    // power_user.theme references a missing theme name. Never persisted to settings.json.
    let detachedCustomCss = '';
    let detachedPalettes = null;

    function upsertDirectoryEntry(name, sourceOrBuiltin) {
        if (typeof name !== 'string' || !name) return;
        const source = typeof sourceOrBuiltin === 'string'
            ? normalizeThemeSource(sourceOrBuiltin)
            : (sourceOrBuiltin === true ? 'builtin' : 'user');
        const entryKey = makeEntryKey(name, source);
        directory.set(entryKey, {
            name,
            source,
            builtin: source === 'builtin',
        });
    }

    function hasUserTheme(name) {
        return typeof name === 'string' && Boolean(name) && directory.has(makeEntryKey(name, 'user'));
    }

    function hasBuiltinTheme(name) {
        return typeof name === 'string' && Boolean(name) && directory.has(makeEntryKey(name, 'builtin'));
    }

    function hasNameCollision(name) {
        return hasUserTheme(name) && hasBuiltinTheme(name);
    }

    function resolveSourceForName(name, requestedSource = undefined) {
        if (requestedSource === 'user' || requestedSource === 'builtin') {
            return requestedSource;
        }
        if (hasUserTheme(name)) {
            return 'user';
        }
        if (hasBuiltinTheme(name)) {
            return 'builtin';
        }
        return 'user';
    }

    /**
     * Computes the preference/override key for a theme.
     * Normal and user themes keep `name`; only a built-in theme colliding with a
     * same-name user theme uses `builtin:${name}` so existing `theme_overrides["Lens"]`
     * stays 100% backwards-compatible.
     * @param {string} name
     * @param {'user' | 'builtin'} [source]
     * @returns {string}
     */
    function getThemeKey(name, source = undefined) {
        if (typeof name !== 'string' || !name) {
            return '';
        }
        const resolved = resolveSourceForName(name, source);
        if (resolved === 'builtin' && hasNameCollision(name)) {
            return `builtin:${name}`;
        }
        return name;
    }

    function getActiveThemeKey() {
        if (!activeThemeDoc) {
            return '';
        }
        return getThemeKey(activeThemeDoc.name, getDocSource(activeThemeDoc));
    }

    function isBuiltin(name, source = undefined) {
        if (typeof name !== 'string' || !name) return false;
        if (source === 'user') return false;
        if (source === 'builtin') return hasBuiltinTheme(name);
        // User-first resolution for bare names: only built-in if no user theme shares this name.
        return hasBuiltinTheme(name) && !hasUserTheme(name);
    }

    function isActiveThemeBuiltin() {
        return Boolean(activeThemeDoc && getDocSource(activeThemeDoc) === 'builtin');
    }

    function stampDoc(doc, fallbackSource = undefined) {
        const source = fallbackSource
            ? normalizeThemeSource(fallbackSource)
            : getDocSource(doc);
        return {
            ...doc,
            source,
            builtin: source === 'builtin',
        };
    }

    function hydrateFromSettingsData(data) {
        if (!data || typeof data !== 'object') {
            return;
        }
        const incomingDir = data.theme_directory;
        if (incomingDir && (Array.isArray(incomingDir.names) || Array.isArray(incomingDir.builtin) || Array.isArray(incomingDir.user))) {
            directory.clear();
            const builtinList = Array.isArray(incomingDir.builtin) ? incomingDir.builtin : [];
            const userList = Array.isArray(incomingDir.user) ? incomingDir.user : [];
            const namesList = Array.isArray(incomingDir.names) ? incomingDir.names : [];
            const builtinSet = new Set(builtinList);

            for (const name of builtinList) {
                upsertDirectoryEntry(name, 'builtin');
            }
            for (const name of userList) {
                upsertDirectoryEntry(name, 'user');
            }
            for (const name of namesList) {
                if (!builtinSet.has(name)) {
                    upsertDirectoryEntry(name, 'user');
                }
            }
        } else if (Array.isArray(data.themes)) {
            directory.clear();
            for (const item of data.themes) {
                if (typeof item?.name === 'string' && item.name) {
                    upsertDirectoryEntry(item.name, getDocSource(item));
                }
            }
        }

        if (Array.isArray(data.themes)) {
            for (const item of data.themes) {
                if (isPlainObject(item) && typeof item.name === 'string' && item.name) {
                    const source = getDocSource(item);
                    upsertDirectoryEntry(item.name, source);
                    if (item._summary !== true) {
                        docCache.set(makeEntryKey(item.name, source), stampDoc(cloneJson(item), source));
                    }
                }
            }
        }

        if (isPlainObject(data.active_theme) && typeof data.active_theme.name === 'string' && data.active_theme.name) {
            const source = getDocSource(data.active_theme);
            const stamped = stampDoc(cloneJson(data.active_theme), source);
            docCache.set(makeEntryKey(stamped.name, source), stamped);
            upsertDirectoryEntry(stamped.name, source);
        }
    }

    function listThemeEntries() {
        return [...directory.values()].sort(
            (a, b) => a.name.localeCompare(b.name) || (a.source === 'user' ? -1 : 1),
        );
    }

    function listThemeNames() {
        return [...new Set(listThemeEntries().map(entry => entry.name))];
    }

    function hasTheme(name, source = undefined) {
        if (typeof name !== 'string' || !name) return false;
        if (source === 'user' || source === 'builtin') {
            return directory.has(makeEntryKey(name, source));
        }
        return hasUserTheme(name) || hasBuiltinTheme(name);
    }

    function getCachedTheme(name, source = undefined) {
        if (typeof name !== 'string' || !name) return null;
        if (source === 'user' || source === 'builtin') {
            return docCache.get(makeEntryKey(name, source)) ?? null;
        }
        return docCache.get(makeEntryKey(name, 'user'))
            ?? docCache.get(makeEntryKey(name, 'builtin'))
            ?? null;
    }

    function getActiveTheme() {
        return activeThemeDoc;
    }

    function getActiveThemeBaseCss() {
        return typeof activeThemeDoc?.custom_css === 'string' ? activeThemeDoc.custom_css : '';
    }

    async function ensureThemeLoaded(name, { source, forceRefresh = false } = {}) {
        if (typeof name !== 'string' || !name) {
            return null;
        }
        const explicitSource = (source === 'user' || source === 'builtin') ? source : undefined;
        const cacheSource = explicitSource ?? (hasUserTheme(name) ? 'user' : (hasBuiltinTheme(name) ? 'builtin' : undefined));
        if (!forceRefresh && cacheSource) {
            const cached = docCache.get(makeEntryKey(name, cacheSource));
            if (cached) {
                return cached;
            }
        }

        const shouldPassSource = Boolean(explicitSource || (cacheSource && hasNameCollision(name)));
        const loaded = shouldPassSource
            ? await readTheme(name, { source: cacheSource })
            : await readTheme(name);
        if (!isPlainObject(loaded)) {
            return null;
        }
        const resolvedName = typeof loaded.name === 'string' && loaded.name ? loaded.name : name;
        const resolvedSource = loaded.source === 'user' || loaded.source === 'builtin'
            ? loaded.source
            : (loaded.builtin === true ? 'builtin' : (explicitSource || 'user'));
        const doc = stampDoc(cloneJson({ ...loaded, name: resolvedName }), resolvedSource);
        docCache.set(makeEntryKey(doc.name, resolvedSource), doc);
        upsertDirectoryEntry(doc.name, resolvedSource);
        return doc;
    }

    function setActiveTheme(doc) {
        sessionCustomCss = null;
        sessionPalettes = undefined;
        if (isPlainObject(doc) && typeof doc.name === 'string' && doc.name) {
            const source = getDocSource(doc);
            const entryKey = makeEntryKey(doc.name, source);
            const cached = docCache.get(entryKey);
            const stored = cached === doc ? doc : stampDoc(cloneJson(doc), source);
            docCache.set(entryKey, stored);
            upsertDirectoryEntry(stored.name, source);
            activeThemeDoc = stored;
            detachedCustomCss = '';
            detachedPalettes = null;
        } else {
            activeThemeDoc = null;
        }
    }

    function setCustomCssDraft(cssText, { notify = true } = {}) {
        if (!activeThemeDoc || isActiveThemeBuiltin()) {
            return;
        }
        const nextCss = String(cssText ?? '');
        const baseCss = getActiveThemeBaseCss();
        const isDirty = nextCss !== baseCss;
        sessionCustomCss = isDirty ? nextCss : null;
        if (notify) {
            onCustomCssApplied?.(nextCss, { builtinSessionOverlay: false });
        }
    }

    function discardCustomCssDraft() {
        if (!activeThemeDoc || isActiveThemeBuiltin()) {
            return '';
        }
        sessionCustomCss = null;
        const baseCss = getActiveThemeBaseCss();
        onCustomCssApplied?.(baseCss, { builtinSessionOverlay: false, resetHistory: true });
        return baseCss;
    }

    function hasUnsavedCustomCssDraft() {
        return Boolean(
            activeThemeDoc
            && !isActiveThemeBuiltin()
            && sessionCustomCss !== null
            && sessionCustomCss !== getActiveThemeBaseCss(),
        );
    }

    function registerSavedTheme(doc) {
        if (!isPlainObject(doc) || typeof doc.name !== 'string' || !doc.name) {
            return null;
        }
        const clean = stripInternalThemeFieldsClient(doc);
        clean.name = doc.name;
        const stored = stampDoc(cloneJson(clean), 'user');
        const entryKey = makeEntryKey(stored.name, 'user');
        directory.set(entryKey, { name: stored.name, source: 'user', builtin: false });
        docCache.set(entryKey, stored);
        if (activeThemeDoc && activeThemeDoc.name === stored.name && getDocSource(activeThemeDoc) === 'user') {
            activeThemeDoc = stored;
            sessionCustomCss = null;
            sessionPalettes = undefined;
        }
        invalidateReads();
        return stored;
    }

    function removeDeletedTheme(name, source = 'user') {
        const targetSource = source === 'builtin' ? 'builtin' : 'user';
        const entryKey = makeEntryKey(name, targetSource);
        directory.delete(entryKey);
        docCache.delete(entryKey);
        if (activeThemeDoc && activeThemeDoc.name === name && getDocSource(activeThemeDoc) === targetSource) {
            activeThemeDoc = null;
            sessionCustomCss = null;
            sessionPalettes = undefined;
        }
        invalidateReads();
    }

    function installPowerUserProxies(powerUserObj) {
        if (!powerUserObj || typeof powerUserObj !== 'object') {
            return;
        }
        delete powerUserObj.custom_css;
        delete powerUserObj.palettes;

        Object.defineProperty(powerUserObj, 'custom_css', {
            enumerable: false,
            configurable: true,
            get() {
                if (activeThemeDoc) {
                    if (sessionCustomCss !== null) {
                        return sessionCustomCss;
                    }
                    return getActiveThemeBaseCss();
                }
                return detachedCustomCss;
            },
            set(value) {
                const nextCss = String(value ?? '');
                if (activeThemeDoc) {
                    if (isActiveThemeBuiltin()) {
                        // Allow extensions to apply session-only CSS overrides on top of built-in themes
                        // via <style id="custom-style"> without mutating the built-in theme document or disk.
                        sessionCustomCss = nextCss;
                        applyCustomStyleTag(nextCss);
                        onCustomCssApplied?.(nextCss, { builtinSessionOverlay: true });
                        return;
                    }
                    const baseCss = getActiveThemeBaseCss();
                    const isDirty = nextCss !== baseCss;
                    sessionCustomCss = isDirty ? nextCss : null;
                    onCustomCssApplied?.(nextCss, { builtinSessionOverlay: false });
                    onCustomCssDraftChanged?.({
                        name: activeThemeDoc.name,
                        source: 'user',
                        themeKey: getActiveThemeKey(),
                        baseCss,
                        draftCss: nextCss,
                        isDirty,
                    });
                    return;
                }
                detachedCustomCss = nextCss;
                onCustomCssApplied?.(nextCss, { builtinSessionOverlay: false });
            },
        });

        Object.defineProperty(powerUserObj, 'palettes', {
            enumerable: false,
            configurable: true,
            get() {
                if (activeThemeDoc) {
                    if (sessionPalettes !== undefined) {
                        return sessionPalettes;
                    }
                    return normalizePalettes(activeThemeDoc.palettes);
                }
                return detachedPalettes;
            },
            set(value) {
                const nextPalettes = normalizePalettes(value);
                if (activeThemeDoc) {
                    if (isActiveThemeBuiltin()) {
                        const prevStr = JSON.stringify(normalizePalettes(activeThemeDoc.palettes));
                        const nextStr = JSON.stringify(nextPalettes);
                        if (prevStr !== nextStr) {
                            onBuiltinWriteBlocked?.('palettes', activeThemeDoc.name);
                        }
                        return;
                    }
                    sessionPalettes = nextPalettes ? cloneJson(nextPalettes) : null;
                    onPalettesApplied?.(getActiveThemeKey(), nextPalettes, activeThemeDoc.name);
                    return;
                }
                detachedPalettes = nextPalettes;
                onPalettesApplied?.('', nextPalettes, '');
            },
        });
    }

    function applyCustomStyleTag(cssText) {
        const doc = getDocument();
        if (!doc?.head || typeof doc.getElementById !== 'function') {
            return;
        }
        let style = doc.getElementById(CUSTOM_STYLE_ID);
        const minimalStyle = doc.getElementById(MINIMAL_MODE_STYLE_ID);
        if (!style) {
            style = doc.createElement('style');
            style.setAttribute('type', 'text/css');
            style.setAttribute('id', CUSTOM_STYLE_ID);
            if (minimalStyle) {
                doc.head.insertBefore(style, minimalStyle);
            } else {
                doc.head.appendChild(style);
            }
        } else if (minimalStyle && isNodeAfter(doc.head, style, minimalStyle)) {
            doc.head.insertBefore(style, minimalStyle);
        }
        const nextText = String(cssText ?? '');
        if (style.textContent !== nextText) {
            style.textContent = nextText;
        }
    }

    function mountBuiltinStylesheet(stylesheetPath) {
        const doc = getDocument();
        if (!doc?.head || typeof doc.getElementById !== 'function') {
            return Promise.resolve();
        }
        const existing = doc.getElementById(BUILTIN_THEME_STYLE_ID);
        if (typeof stylesheetPath !== 'string' || !stylesheetPath) {
            if (existing) {
                existing.remove();
            }
            return Promise.resolve();
        }

        const customStyle = doc.getElementById(CUSTOM_STYLE_ID);
        const minimalStyle = doc.getElementById(MINIMAL_MODE_STYLE_ID);
        const anchor = customStyle || minimalStyle;
        if (existing && existing.getAttribute('href') === stylesheetPath) {
            if (customStyle && existing.nextSibling !== customStyle) {
                doc.head.insertBefore(existing, customStyle);
            } else if (!customStyle && minimalStyle && isNodeAfter(doc.head, existing, minimalStyle)) {
                doc.head.insertBefore(existing, minimalStyle);
            }
            return Promise.resolve();
        }

        if (existing) {
            existing.remove();
        }

        const link = doc.createElement('link');
        link.setAttribute('id', BUILTIN_THEME_STYLE_ID);
        link.setAttribute('rel', 'stylesheet');
        link.setAttribute('type', 'text/css');
        link.setAttribute('href', stylesheetPath);

        const loadPromise = new Promise((resolve, reject) => {
            if (typeof link.addEventListener !== 'function') {
                resolve();
                return;
            }
            link.addEventListener('load', () => {
                onStylesheetLoaded?.(stylesheetPath);
                resolve();
            }, { once: true });
            link.addEventListener('error', () => {
                link.remove();
                reject(new Error(`Failed to load built-in theme stylesheet "${stylesheetPath}"`));
            }, { once: true });
        });

        if (anchor) {
            doc.head.insertBefore(link, anchor);
        } else {
            doc.head.appendChild(link);
        }
        return loadPromise;
    }

    function suggestDerivedThemeName(sourceName, suffix = 'Copy') {
        const cleanBase = String(sourceName || 'Theme').trim() || 'Theme';
        let candidate = `${cleanBase} (${suffix})`;
        let counter = 2;
        while (hasTheme(candidate)) {
            candidate = `${cleanBase} (${suffix} ${counter})`;
            counter += 1;
        }
        return candidate;
    }

    /**
     * Builds a completely independent, self-contained theme object from a source
     * theme (whether built-in or external/user). Built-in stylesheets are
     * snapshotted into `custom_css`, declarative/community fields are preserved,
     * and all internal metadata is stripped so the copy never stays coupled to its source.
     */
    async function buildIndependentThemeSnapshot({ name, baseFields, sourceTheme }) {
        const sourceClean = isPlainObject(sourceTheme) ? stripInternalThemeFieldsClient(cloneJson(sourceTheme)) : {};
        const baseClean = isPlainObject(baseFields) ? stripInternalThemeFieldsClient(cloneJson(baseFields)) : {};
        const snapshot = {
            ...sourceClean,
            ...baseClean,
            name,
        };

        let resolvedCss = '';
        if (sourceTheme?.builtin_stylesheet) {
            resolvedCss = await fetchStylesheet(sourceTheme.builtin_stylesheet);
        } else if (sourceTheme?.builtin) {
            resolvedCss = typeof sourceTheme.custom_css === 'string' ? sourceTheme.custom_css : '';
        } else if (typeof baseFields?.custom_css === 'string') {
            resolvedCss = baseFields.custom_css;
        } else if (typeof sourceTheme?.custom_css === 'string') {
            resolvedCss = sourceTheme.custom_css;
        }
        snapshot.custom_css = resolvedCss;

        const hasBasePalettes = isPlainObject(baseFields)
            && Object.prototype.hasOwnProperty.call(baseFields, 'palettes');
        const rawPalettes = sourceTheme?.builtin
            ? sourceTheme.palettes
            : (hasBasePalettes ? baseFields.palettes : sourceTheme?.palettes);
        const normalizedPalettes = normalizePalettes(rawPalettes);
        if (normalizedPalettes) {
            snapshot.palettes = cloneJson(normalizedPalettes);
        } else {
            delete snapshot.palettes;
        }

        const rawTypography = baseFields?.typography !== undefined
            ? baseFields.typography
            : sourceTheme?.typography;
        if (rawTypography === true || isPlainObject(rawTypography)) {
            snapshot.typography = cloneJson(rawTypography);
        } else {
            delete snapshot.typography;
        }

        return snapshot;
    }

    return {
        hydrateFromSettingsData,
        listThemeEntries,
        listThemeNames,
        hasTheme,
        hasUserTheme,
        hasBuiltinTheme,
        hasNameCollision,
        getThemeKey,
        getActiveThemeKey,
        isBuiltin,
        isActiveThemeBuiltin,
        getCachedTheme,
        getActiveTheme,
        getActiveThemeBaseCss,
        ensureThemeLoaded,
        setActiveTheme,
        setCustomCssDraft,
        discardCustomCssDraft,
        hasUnsavedCustomCssDraft,
        registerSavedTheme,
        removeDeletedTheme,
        installPowerUserProxies,
        applyCustomStyleTag,
        mountBuiltinStylesheet,
        suggestDerivedThemeName,
        buildIndependentThemeSnapshot,
    };
}
