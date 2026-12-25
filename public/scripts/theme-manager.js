import { invalidateThemeResourceReads, readThemeDocument } from './named-resource-read.js';
import { normalizeThemePalettes } from './theme-palettes.js';

export const BUILTIN_THEME_STYLE_ID = 'builtin-theme-style';
export const CUSTOM_STYLE_ID = 'custom-style';
export const THEME_OVERRIDES_STYLE_ID = 'theme-overrides-style';

export const THEME_SKIN_SCALAR_KEYS = Object.freeze([
    'main_text_color',
    'italics_text_color',
    'underline_text_color',
    'quote_text_color',
    'blur_tint_color',
    'chat_tint_color',
    'user_mes_blur_tint_color',
    'bot_mes_blur_tint_color',
    'shadow_color',
    'border_color',
    'blur_strength',
    'shadow_width',
    'noShadows',
]);

export const THEME_LAYOUT_DEFAULT_KEYS = Object.freeze([
    'chat_display',
    'avatar_style',
]);

export const RETIRED_THEME_PREFERENCE_KEYS = Object.freeze([
    'font_scale',
    'chat_width',
    'reduced_motion',
    'hideChatAvatars_enabled',
    'media_display',
    'fast_ui_mode',
    'waifuMode',
    'zoomed_avatar_magnification',
    'compact_input_area',
    'click_to_edit',
    'timestamps_enabled',
    'timer_enabled',
    'mesIDDisplay_enabled',
    'message_token_count_enabled',
    'timestamp_model_icon',
    'show_swipe_num_all_messages',
    'expand_message_actions',
    'toastr_position',
    'hotswap_enabled',
    'bogus_folders',
    'enableZenSliders',
    'enableLabMode',
]);

export const NEUTRAL_THEME_DEFAULTS = Object.freeze({
    main_text_color: 'rgba(220, 220, 210, 1)',
    italics_text_color: 'rgba(145, 145, 145, 1)',
    underline_text_color: 'rgba(188, 231, 207, 1)',
    quote_text_color: 'rgba(225, 138, 36, 1)',
    blur_tint_color: 'rgba(23, 23, 23, 1)',
    chat_tint_color: 'rgba(23, 23, 23, 1)',
    user_mes_blur_tint_color: 'rgba(0, 0, 0, 0.3)',
    bot_mes_blur_tint_color: 'rgba(60, 60, 60, 0.3)',
    shadow_color: 'rgba(0, 0, 0, 0.5)',
    border_color: 'rgba(0, 0, 0, 0.5)',
    blur_strength: 10,
    shadow_width: 2,
    noShadows: false,
    avatar_style: 0,
    chat_display: 0,
});

const NUMERIC_SKIN_SCALAR_KEYS = new Set(['blur_strength', 'shadow_width']);
const BOOLEAN_SKIN_SCALAR_KEYS = new Set(['noShadows']);

export function normalizeSkinScalarValue(key, rawValue, fallback = NEUTRAL_THEME_DEFAULTS[key]) {
    if (BOOLEAN_SKIN_SCALAR_KEYS.has(key)) {
        if (typeof rawValue === 'boolean') {
            return rawValue;
        }
        if (rawValue === undefined || rawValue === null || rawValue === '') {
            return Boolean(fallback);
        }
        return Boolean(rawValue);
    }
    if (NUMERIC_SKIN_SCALAR_KEYS.has(key)) {
        if (rawValue === undefined || rawValue === null || rawValue === '' || typeof rawValue === 'boolean') {
            return Number(fallback);
        }
        const parsed = Number(rawValue);
        return Number.isFinite(parsed) ? parsed : Number(fallback);
    }
    if (typeof rawValue === 'string') {
        return rawValue;
    }
    if (rawValue === undefined || rawValue === null) {
        return String(fallback ?? '');
    }
    return String(rawValue);
}

export function isValidThemeLayoutValue(key, value) {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
        return false;
    }
    if (key === 'chat_display') {
        return value >= 0 && value <= 2;
    }
    if (key === 'avatar_style') {
        return value >= 0 && value <= 3;
    }
    return false;
}

export function resolveThemeLayoutBase(key, themeDoc) {
    if (isPlainObject(themeDoc)) {
        const raw = themeDoc[key];
        const num = (raw !== undefined && raw !== null && typeof raw !== 'boolean' && raw !== '') ? Number(raw) : NaN;
        if (isValidThemeLayoutValue(key, num)) {
            return num;
        }
    }
    return NEUTRAL_THEME_DEFAULTS[key];
}

export function extractThemeBaseScalars(themeDoc) {
    /** @type {Record<string, any>} */
    const out = {};
    for (const key of THEME_SKIN_SCALAR_KEYS) {
        const raw = isPlainObject(themeDoc) ? themeDoc[key] : undefined;
        out[key] = raw !== undefined
            ? normalizeSkinScalarValue(key, raw, NEUTRAL_THEME_DEFAULTS[key])
            : NEUTRAL_THEME_DEFAULTS[key];
    }
    return out;
}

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

    for (const retiredKey of RETIRED_THEME_PREFERENCE_KEYS) {
        delete cleaned[retiredKey];
    }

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

    return cleaned;
}

/**
 * Parses and validates a persisted theme style draft payload (from JSON string or plain object).
 * A payload is valid when it carries a complete CSS draft pair `(baseHash, draftCss)` and/or
 * a complete skin scalar draft pair `(scalarsBaseHash, draftScalars)`.
 * @param {unknown} raw
 * @returns {{ baseHash?: string, draftCss?: string, scalarsBaseHash?: string, draftScalars?: Record<string, any>, updatedAt: number } | null}
 */
export function parseThemeDraftStoragePayload(raw) {
    let parsed = raw;
    if (typeof raw === 'string') {
        if (!raw) {
            return null;
        }
        try {
            parsed = JSON.parse(raw);
        } catch {
            return null;
        }
    }
    if (!isPlainObject(parsed)) {
        return null;
    }
    const hasCssPair = typeof parsed.baseHash === 'string' && typeof parsed.draftCss === 'string';
    const hasScalarsPair = typeof parsed.scalarsBaseHash === 'string' && isPlainObject(parsed.draftScalars);
    if (!hasCssPair && !hasScalarsPair) {
        return null;
    }
    return {
        ...(hasCssPair ? { baseHash: parsed.baseHash, draftCss: parsed.draftCss } : {}),
        ...(hasScalarsPair ? { scalarsBaseHash: parsed.scalarsBaseHash, draftScalars: { ...parsed.draftScalars } } : {}),
        updatedAt: Number(parsed.updatedAt) || 0,
    };
}

/**
 * Builds a sparse localStorage payload for an unsaved theme draft.
 * Only dirty dimensions are recorded so orthogonal edits synced from another device
 * (e.g. remote CSS update while only local scalars were edited) merge cleanly without false conflicts.
 * @param {object} params
 * @param {string} [params.baseCss]
 * @param {string} [params.draftCss]
 * @param {Record<string, any> | null} [params.baseScalars]
 * @param {Record<string, any> | null} [params.draftScalars]
 * @param {(input: string) => string | number} params.hashFn
 * @param {number} [params.now]
 * @returns {{ baseHash?: string, draftCss?: string, scalarsBaseHash?: string, draftScalars?: Record<string, any>, updatedAt: number } | null}
 */
export function buildThemeDraftStoragePayload({
    baseCss,
    draftCss,
    baseScalars,
    draftScalars,
    hashFn,
    now = Date.now(),
}) {
    const cleanBaseCss = String(baseCss ?? '');
    const hasCss = typeof draftCss === 'string' && draftCss !== cleanBaseCss;
    const normalizedBaseScalars = extractThemeBaseScalars(baseScalars);
    /** @type {Record<string, any>} */
    const cleanDraftScalars = {};
    if (isPlainObject(draftScalars)) {
        for (const key of THEME_SKIN_SCALAR_KEYS) {
            if (!Object.prototype.hasOwnProperty.call(draftScalars, key)) {
                continue;
            }
            const normalized = normalizeSkinScalarValue(key, draftScalars[key], normalizedBaseScalars[key]);
            if (normalized !== normalizedBaseScalars[key]) {
                cleanDraftScalars[key] = normalized;
            }
        }
    }
    const hasScalars = Object.keys(cleanDraftScalars).length > 0;
    if (!hasCss && !hasScalars) {
        return null;
    }
    return {
        ...(hasCss
            ? {
                baseHash: String(hashFn(cleanBaseCss)),
                draftCss,
            }
            : {}),
        ...(hasScalars
            ? {
                scalarsBaseHash: String(hashFn(JSON.stringify(normalizedBaseScalars))),
                draftScalars: cleanDraftScalars,
            }
            : {}),
        updatedAt: Number(now) || Date.now(),
    };
}

/**
 * Reconciles a locally stored unified theme draft (13 skin scalars + Custom CSS)
 * against the server/disk theme document per orthogonal dimension so remote synced
 * updates are never silently overwritten by stale local snapshots.
 * @param {object} params
 * @param {{ baseHash?: string, scalarsBaseHash?: string, draftCss?: string, draftScalars?: Record<string, any> } | null | undefined} params.savedDraft
 * @param {string} params.serverCss
 * @param {Record<string, any> | null | undefined} params.serverScalars
 * @param {(input: string) => string | number} params.hashFn
 * @returns {{
 *   status: 'none' | 'clear' | 'draft' | 'conflict',
 *   css: string,
 *   scalars: Record<string, any>,
 *   draftCss?: string,
 *   draftScalars?: Record<string, any>,
 *   baseHash?: string,
 *   scalarsBaseHash?: string,
 * }}
 */
export function reconcileThemeDraft({ savedDraft, serverCss, serverScalars, hashFn }) {
    const baseCss = String(serverCss ?? '');
    const baseScalars = extractThemeBaseScalars(serverScalars);
    const parsedDraft = parseThemeDraftStoragePayload(savedDraft);
    if (!parsedDraft) {
        return { status: 'none', css: baseCss, scalars: {} };
    }

    const hasCssDraft = typeof parsedDraft.baseHash === 'string' && typeof parsedDraft.draftCss === 'string';
    const hasScalarsDraft = typeof parsedDraft.scalarsBaseHash === 'string' && isPlainObject(parsedDraft.draftScalars);
    const cssUnchangedFromDraftBase = hasCssDraft && String(hashFn(parsedDraft.draftCss)) === parsedDraft.baseHash;
    const cssDiffers = hasCssDraft && !cssUnchangedFromDraftBase && parsedDraft.draftCss !== baseCss;

    /** @type {Record<string, any>} */
    const dirtyScalars = {};
    if (hasScalarsDraft) {
        for (const key of THEME_SKIN_SCALAR_KEYS) {
            if (!Object.prototype.hasOwnProperty.call(parsedDraft.draftScalars, key)) {
                continue;
            }
            const normalized = normalizeSkinScalarValue(key, parsedDraft.draftScalars[key], baseScalars[key]);
            if (normalized !== baseScalars[key]) {
                dirtyScalars[key] = normalized;
            }
        }
    }
    const scalarsDiffer = Object.keys(dirtyScalars).length > 0;

    if (!cssDiffers && !scalarsDiffer) {
        return { status: 'clear', css: baseCss, scalars: {} };
    }

    const serverCssHash = String(hashFn(baseCss));
    const serverScalarsHash = String(hashFn(JSON.stringify(baseScalars)));
    const cssBaseMatches = hasCssDraft && parsedDraft.baseHash === serverCssHash;
    const scalarsBaseMatches = hasScalarsDraft && parsedDraft.scalarsBaseHash === serverScalarsHash;

    const cssOk = !cssDiffers || cssBaseMatches;
    const scalarsOk = !scalarsDiffer || scalarsBaseMatches;

    if (cssOk && scalarsOk) {
        return {
            status: 'draft',
            css: cssDiffers ? parsedDraft.draftCss : baseCss,
            scalars: dirtyScalars,
            ...(cssDiffers ? { draftCss: parsedDraft.draftCss, baseHash: serverCssHash } : {}),
            ...(scalarsDiffer ? { draftScalars: dirtyScalars, scalarsBaseHash: serverScalarsHash } : {}),
        };
    }

    return {
        status: 'conflict',
        css: baseCss,
        scalars: {},
        ...(cssDiffers ? { draftCss: parsedDraft.draftCss, baseHash: serverCssHash } : {}),
        ...(scalarsDiffer ? { draftScalars: dirtyScalars, scalarsBaseHash: serverScalarsHash } : {}),
    };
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
    onThemeDraftChanged = null,
    onPalettesApplied = null,
    onBuiltinWriteBlocked = null,
    onStylesheetLoaded = null,
    getThemeOverride = null,
    onLayoutOverrideChanged = null,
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
    /** @type {Record<string, any>} */
    let sessionScalars = {};
    /** @type {any} */
    let sessionPalettes = undefined;
    // Detached in-memory fallback used only before any theme is active or when
    // power_user.theme references a missing theme name. Never persisted to settings.json.
    let detachedCustomCss = '';
    let detachedPalettes = null;
    /** @type {Record<string, any>} */
    const detachedScalars = extractThemeBaseScalars(null);
    /** @type {{ chat_display: number, avatar_style: number }} */
    const detachedLayout = {
        chat_display: NEUTRAL_THEME_DEFAULTS.chat_display,
        avatar_style: NEUTRAL_THEME_DEFAULTS.avatar_style,
    };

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
     * Computes the preference key for a theme.
     * Normal and user themes keep `name`; only a built-in theme colliding with a
     * same-name user theme uses `builtin:${name}` to prevent key collisions.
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

    function getActiveThemeBaseScalar(key) {
        if (activeThemeDoc && activeThemeDoc[key] !== undefined) {
            return normalizeSkinScalarValue(key, activeThemeDoc[key], NEUTRAL_THEME_DEFAULTS[key]);
        }
        return NEUTRAL_THEME_DEFAULTS[key];
    }

    function getActiveThemeBaseScalars() {
        return extractThemeBaseScalars(activeThemeDoc);
    }

    function getActiveThemeLayoutDefault(key) {
        return resolveThemeLayoutBase(key, activeThemeDoc);
    }

    function getDirtySessionScalars() {
        /** @type {Record<string, any>} */
        const dirty = {};
        if (!activeThemeDoc || isActiveThemeBuiltin()) {
            return dirty;
        }
        for (const key of THEME_SKIN_SCALAR_KEYS) {
            if (!Object.prototype.hasOwnProperty.call(sessionScalars, key)) {
                continue;
            }
            const baseVal = getActiveThemeBaseScalar(key);
            if (sessionScalars[key] !== baseVal) {
                dirty[key] = sessionScalars[key];
            }
        }
        return dirty;
    }

    function emitThemeDraftChanged() {
        if (!activeThemeDoc || isActiveThemeBuiltin()) {
            return;
        }
        const baseCss = getActiveThemeBaseCss();
        const cssDirty = sessionCustomCss !== null && sessionCustomCss !== baseCss;
        const draftCss = cssDirty ? sessionCustomCss : undefined;
        const baseScalars = getActiveThemeBaseScalars();
        const draftScalars = getDirtySessionScalars();
        const scalarsDirty = Object.keys(draftScalars).length > 0;
        const isDirty = cssDirty || scalarsDirty;
        onThemeDraftChanged?.({
            name: activeThemeDoc.name,
            source: 'user',
            themeKey: getActiveThemeKey(),
            baseCss,
            draftCss,
            baseScalars,
            draftScalars,
            cssDirty,
            scalarsDirty,
            isDirty,
        });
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
        sessionScalars = {};
        sessionPalettes = undefined;
        detachedCustomCss = '';
        detachedPalettes = null;
        Object.assign(detachedScalars, extractThemeBaseScalars(null));
        detachedLayout.chat_display = NEUTRAL_THEME_DEFAULTS.chat_display;
        detachedLayout.avatar_style = NEUTRAL_THEME_DEFAULTS.avatar_style;
        if (isPlainObject(doc) && typeof doc.name === 'string' && doc.name) {
            const source = getDocSource(doc);
            const entryKey = makeEntryKey(doc.name, source);
            const cached = docCache.get(entryKey);
            const stored = cached === doc ? doc : stampDoc(cloneJson(doc), source);
            docCache.set(entryKey, stored);
            upsertDirectoryEntry(stored.name, source);
            activeThemeDoc = stored;
        } else {
            activeThemeDoc = null;
        }
    }

    function setThemeDraft({ css = undefined, scalars = undefined } = {}, { notify = true } = {}) {
        if (!activeThemeDoc || isActiveThemeBuiltin()) {
            return;
        }
        if (css !== undefined) {
            const nextCss = String(css ?? '');
            const baseCss = getActiveThemeBaseCss();
            sessionCustomCss = nextCss !== baseCss ? nextCss : null;
            if (notify) {
                onCustomCssApplied?.(nextCss, { builtinSessionOverlay: false });
            }
        }
        if (scalars !== undefined) {
            /** @type {Record<string, any>} */
            const nextScalars = {};
            if (isPlainObject(scalars)) {
                for (const key of THEME_SKIN_SCALAR_KEYS) {
                    if (!Object.prototype.hasOwnProperty.call(scalars, key)) {
                        continue;
                    }
                    const baseVal = getActiveThemeBaseScalar(key);
                    const normalized = normalizeSkinScalarValue(key, scalars[key], baseVal);
                    if (normalized !== baseVal) {
                        nextScalars[key] = normalized;
                    }
                }
            }
            sessionScalars = nextScalars;
        }
    }

    function getThemeDraftSnapshot() {
        return {
            css: sessionCustomCss,
            scalars: getDirtySessionScalars(),
        };
    }

    function restoreThemeDraftSnapshot(snapshot, { notify = false } = {}) {
        if (!isPlainObject(snapshot) || !activeThemeDoc || isActiveThemeBuiltin()) {
            return;
        }
        const baseCss = getActiveThemeBaseCss();
        const hasDraftCss = typeof snapshot.css === 'string' && snapshot.css !== baseCss;
        sessionCustomCss = hasDraftCss ? snapshot.css : null;
        setThemeDraft({
            scalars: isPlainObject(snapshot.scalars) ? snapshot.scalars : {},
        }, { notify: false });
        if (notify) {
            if (hasDraftCss) {
                onCustomCssApplied?.(snapshot.css, { builtinSessionOverlay: false });
            }
            emitThemeDraftChanged();
        }
    }

    function discardThemeDraft() {
        if (!activeThemeDoc || isActiveThemeBuiltin()) {
            return { css: '', scalars: extractThemeBaseScalars(null) };
        }
        sessionCustomCss = null;
        sessionScalars = {};
        const baseCss = getActiveThemeBaseCss();
        const baseScalars = getActiveThemeBaseScalars();
        onCustomCssApplied?.(baseCss, { builtinSessionOverlay: false, resetHistory: true });
        return { css: baseCss, scalars: baseScalars };
    }

    function hasUnsavedCustomCssDraft() {
        return Boolean(
            activeThemeDoc
            && !isActiveThemeBuiltin()
            && sessionCustomCss !== null
            && sessionCustomCss !== getActiveThemeBaseCss(),
        );
    }

    function hasUnsavedScalarDraft() {
        return Object.keys(getDirtySessionScalars()).length > 0;
    }

    function hasUnsavedThemeDraft() {
        return hasUnsavedCustomCssDraft() || hasUnsavedScalarDraft();
    }

    function registerSavedTheme(doc) {
        if (!isPlainObject(doc) || typeof doc.name !== 'string' || !doc.name) {
            return null;
        }
        const clean = stripInternalThemeFieldsClient(doc);
        clean.name = doc.name;
        const stored = stampDoc(cloneJson(clean), 'user');
        const entryKey = makeEntryKey(stored.name, 'user');
        const wasExisting = directory.has(entryKey);
        directory.set(entryKey, { name: stored.name, source: 'user', builtin: false });
        docCache.set(entryKey, stored);
        if (activeThemeDoc && activeThemeDoc.name === stored.name && getDocSource(activeThemeDoc) === 'user') {
            activeThemeDoc = stored;
            sessionCustomCss = null;
            sessionScalars = {};
            sessionPalettes = undefined;
        }
        invalidateReads(stored.name, { includeList: !wasExisting });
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
            sessionScalars = {};
            sessionPalettes = undefined;
        }
        invalidateReads(name, { includeList: true });
    }

    function installPowerUserProxies(powerUserObj) {
        if (!powerUserObj || typeof powerUserObj !== 'object') {
            return;
        }
        delete powerUserObj.custom_css;
        delete powerUserObj.palettes;
        for (const key of THEME_SKIN_SCALAR_KEYS) {
            delete powerUserObj[key];
        }
        for (const key of THEME_LAYOUT_DEFAULT_KEYS) {
            delete powerUserObj[key];
        }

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
                    emitThemeDraftChanged();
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

        for (const key of THEME_SKIN_SCALAR_KEYS) {
            Object.defineProperty(powerUserObj, key, {
                enumerable: false,
                configurable: true,
                get() {
                    if (activeThemeDoc) {
                        if (!isActiveThemeBuiltin() && Object.prototype.hasOwnProperty.call(sessionScalars, key)) {
                            return sessionScalars[key];
                        }
                        return getActiveThemeBaseScalar(key);
                    }
                    return detachedScalars[key];
                },
                set(value) {
                    const fallback = activeThemeDoc ? getActiveThemeBaseScalar(key) : detachedScalars[key];
                    const nextVal = normalizeSkinScalarValue(key, value, fallback);
                    if (activeThemeDoc) {
                        if (isActiveThemeBuiltin()) {
                            if (nextVal !== getActiveThemeBaseScalar(key)) {
                                onBuiltinWriteBlocked?.(key, activeThemeDoc.name);
                            }
                            return;
                        }
                        const baseVal = getActiveThemeBaseScalar(key);
                        if (nextVal === baseVal) {
                            delete sessionScalars[key];
                        } else {
                            sessionScalars[key] = nextVal;
                        }
                        emitThemeDraftChanged();
                        return;
                    }
                    detachedScalars[key] = nextVal;
                },
            });
        }

        for (const key of THEME_LAYOUT_DEFAULT_KEYS) {
            Object.defineProperty(powerUserObj, key, {
                enumerable: false,
                configurable: true,
                get() {
                    if (activeThemeDoc) {
                        const themeKey = getActiveThemeKey();
                        const override = themeKey ? getThemeOverride?.(themeKey) : null;
                        if (isPlainObject(override) && Object.prototype.hasOwnProperty.call(override, key)) {
                            const rawOv = override[key];
                            const numOv = (rawOv !== undefined && rawOv !== null && typeof rawOv !== 'boolean' && rawOv !== '')
                                ? Number(rawOv)
                                : NaN;
                            if (isValidThemeLayoutValue(key, numOv)) {
                                return numOv;
                            }
                        }
                        return getActiveThemeLayoutDefault(key);
                    }
                    return detachedLayout[key];
                },
                set(value) {
                    const num = (value !== undefined && value !== null && typeof value !== 'boolean' && value !== '')
                        ? Number(value)
                        : NaN;
                    if (!isValidThemeLayoutValue(key, num)) {
                        return;
                    }
                    if (activeThemeDoc) {
                        const themeKey = getActiveThemeKey();
                        const baseVal = getActiveThemeLayoutDefault(key);
                        if (themeKey) {
                            onLayoutOverrideChanged?.(themeKey, { [key]: num === baseVal ? null : num });
                        }
                        return;
                    }
                    detachedLayout[key] = num;
                },
            });
        }
    }

    function applyCustomStyleTag(cssText) {
        const doc = getDocument();
        if (!doc?.head || typeof doc.getElementById !== 'function') {
            return;
        }
        let style = doc.getElementById(CUSTOM_STYLE_ID);
        const overridesStyle = doc.getElementById(THEME_OVERRIDES_STYLE_ID);
        if (!style) {
            style = doc.createElement('style');
            style.setAttribute('type', 'text/css');
            style.setAttribute('id', CUSTOM_STYLE_ID);
            if (overridesStyle) {
                doc.head.insertBefore(style, overridesStyle);
            } else {
                doc.head.appendChild(style);
            }
        } else if (overridesStyle && isNodeAfter(doc.head, style, overridesStyle)) {
            doc.head.insertBefore(style, overridesStyle);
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
        const overridesStyle = doc.getElementById(THEME_OVERRIDES_STYLE_ID);
        if (customStyle && overridesStyle && isNodeAfter(doc.head, customStyle, overridesStyle)) {
            doc.head.insertBefore(customStyle, overridesStyle);
        }
        const anchor = customStyle || overridesStyle;
        if (existing && existing.getAttribute('href') === stylesheetPath) {
            if (customStyle && existing.nextSibling !== customStyle) {
                doc.head.insertBefore(existing, customStyle);
            } else if (!customStyle && overridesStyle && isNodeAfter(doc.head, existing, overridesStyle)) {
                doc.head.insertBefore(existing, overridesStyle);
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
        for (const retiredKey of RETIRED_THEME_PREFERENCE_KEYS) {
            delete snapshot[retiredKey];
        }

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
        getActiveThemeBaseScalar,
        getActiveThemeBaseScalars,
        getActiveThemeLayoutDefault,
        ensureThemeLoaded,
        setActiveTheme,
        setThemeDraft,
        getThemeDraftSnapshot,
        restoreThemeDraftSnapshot,
        discardThemeDraft,
        hasUnsavedCustomCssDraft,
        hasUnsavedScalarDraft,
        hasUnsavedThemeDraft,
        registerSavedTheme,
        removeDeletedTheme,
        installPowerUserProxies,
        applyCustomStyleTag,
        mountBuiltinStylesheet,
        suggestDerivedThemeName,
        buildIndependentThemeSnapshot,
    };
}
