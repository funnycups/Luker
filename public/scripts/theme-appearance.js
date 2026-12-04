/**
 * Per-theme font selection (tiered local / built-in / on-demand web split / custom
 * with transparent resource & performance hints) and zero-runtime-JS pure-static
 * Minimal Mode controller.
 *
 * Persists strictly under `power_user.theme_overrides[themeKey]` (`font` and
 * `minimal_mode`) via dependency-injected `getOverride` / `patchOverride`,
 * keeping built-in themes read-only and leaving native perf toggles untouched.
 */

export const MINIMAL_MODE_STORAGE_KEY = 'luker_ui_minimal_last';
export const WEB_FONT_LINK_ID = 'luker-web-font-link';

const FONT_SECTION_ID = 'theme-font-section';
const PERF_SECTION_ID = 'theme-performance-section';
const FONT_SELECT_ID = 'ui_font_preset';
const CUSTOM_FONT_INPUT_ID = 'ui_custom_font';
const FONT_META_ID = 'ui_font_meta';
const MINIMAL_CHECKBOX_ID = 'ui_minimal_mode';
const USER_FONT_CSS_VAR = '--luker-user-font';
const MINIMAL_ATTR = 'data-ui-minimal';

const UNSAFE_CSS_VALUE_PATTERN = /[;{}@\\"'<>()[\]\r\n,]|url\s*\(|expression\s*\(|javascript:|@import/i;
const SAFE_FONT_NAME_PATTERN = /^[\p{L}\p{N}\s._-]+$/u;
const DISALLOWED_CSS_KEYWORDS = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer', 'none', 'auto', 'default']);

const LATIN_PROBE_SAMPLE = 'iiiiiiiiiiWWWWWWWWWW1111100000';
const CJK_PROBE_SAMPLE = '永一国测书体龙墨繁简';
const PROBE_BASE_FAMILIES = Object.freeze(['monospace', 'sans-serif', 'serif']);

/**
 * Tiered font presets (zero @import; on-demand <link> only for user-selected Tier 2 web split fonts).
 * Tier 1 sizes reflect measured files under `public/webfonts/`.
 * Tier 2 URLs are verified public SIL OFL-1.1 unicode-range split stylesheets (HTTP 200).
 */
export const FONT_PRESETS = Object.freeze([
    // Tier 0 · System & Local Installed Fonts (0 KB · zero network · zero perf overhead)
    Object.freeze({
        id: 'theme',
        tier: 0,
        group: 'system',
        label: 'Follow Theme',
        stack: null,
        source: 'local',
        sizeLabel: '0 KB',
    }),
    Object.freeze({
        id: 'sys-sans',
        tier: 0,
        group: 'system',
        label: 'System Sans',
        stack: 'system-ui, -apple-system, BlinkMacSystemFont, "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "HarmonyOS Sans SC", "MiSans", "Noto Sans CJK SC", sans-serif',
        source: 'local',
        sizeLabel: '0 KB',
    }),
    Object.freeze({
        id: 'sys-serif',
        tier: 0,
        group: 'system',
        label: 'System Serif',
        stack: '"Songti SC", "STSong", "Noto Serif CJK SC", "Source Han Serif SC", "SimSun", "NSimSun", Georgia, "Times New Roman", serif',
        source: 'local',
        sizeLabel: '0 KB',
    }),
    Object.freeze({
        id: 'sys-kaiti',
        tier: 0,
        group: 'system',
        label: 'System Kai',
        stack: '"Kaiti SC", "STKaiti", "KaiTi", "BiauKai", serif',
        probeFonts: Object.freeze(['Kaiti SC', 'STKaiti', 'KaiTi', 'BiauKai']),
        source: 'local',
        sizeLabel: '0 KB',
    }),
    Object.freeze({
        id: 'sys-fangsong',
        tier: 0,
        group: 'system',
        label: 'System FangSong',
        stack: '"FangSong", "STFangsong", "FangSong_GB2312", serif',
        probeFonts: Object.freeze(['FangSong', 'STFangsong', 'FangSong_GB2312']),
        source: 'local',
        sizeLabel: '0 KB',
    }),
    Object.freeze({
        id: 'sys-yuanti',
        tier: 0,
        group: 'system',
        label: 'System Rounded',
        stack: '"STYuanti", "YouYuan", "Hiragino Maru Gothic ProN", ui-rounded, sans-serif',
        probeFonts: Object.freeze(['STYuanti', 'YouYuan', 'Hiragino Maru Gothic ProN']),
        source: 'local',
        sizeLabel: '0 KB',
    }),
    Object.freeze({
        id: 'sys-mono',
        tier: 0,
        group: 'system',
        label: 'System Mono',
        stack: 'ui-monospace, "SF Mono", Menlo, Consolas, "Cascadia Mono", "Microsoft YaHei", monospace',
        source: 'local',
        sizeLabel: '0 KB',
    }),
    Object.freeze({
        id: 'local-source-han-sans',
        tier: 0,
        group: 'system',
        label: 'Source Han Sans (Local)',
        stack: '"Source Han Sans SC", "Noto Sans CJK SC", "Noto Sans SC", sans-serif',
        probeFonts: Object.freeze(['Source Han Sans SC', 'Noto Sans CJK SC', 'Noto Sans SC']),
        source: 'local',
        sizeLabel: '0 KB',
    }),
    Object.freeze({
        id: 'local-source-han-serif',
        tier: 0,
        group: 'system',
        label: 'Source Han Serif (Local)',
        stack: '"Source Han Serif SC", "Noto Serif CJK SC", "Noto Serif SC", serif',
        probeFonts: Object.freeze(['Source Han Serif SC', 'Noto Serif CJK SC', 'Noto Serif SC']),
        source: 'local',
        sizeLabel: '0 KB',
    }),
    Object.freeze({
        id: 'local-lxgw-wenkai',
        tier: 0,
        group: 'system',
        label: 'LXGW WenKai (Local)',
        stack: '"LXGW WenKai", "LXGW WenKai Screen", "LXGW WenKai GB", serif',
        probeFonts: Object.freeze(['LXGW WenKai', 'LXGW WenKai Screen', 'LXGW WenKai GB']),
        source: 'local',
        sizeLabel: '0 KB',
    }),
    Object.freeze({
        id: 'local-harmony-sans',
        tier: 0,
        group: 'system',
        label: 'HarmonyOS Sans (Local)',
        stack: '"HarmonyOS Sans SC", "HarmonyOS Sans", sans-serif',
        probeFonts: Object.freeze(['HarmonyOS Sans SC', 'HarmonyOS Sans']),
        source: 'local',
        sizeLabel: '0 KB',
    }),
    Object.freeze({
        id: 'local-misans',
        tier: 0,
        group: 'system',
        label: 'MiSans (Local)',
        stack: '"MiSans", "MiSans VF", sans-serif',
        probeFonts: Object.freeze(['MiSans', 'MiSans VF']),
        source: 'local',
        sizeLabel: '0 KB',
    }),
    Object.freeze({
        id: 'local-yahei',
        tier: 0,
        group: 'system',
        label: 'Microsoft YaHei (Local)',
        stack: '"Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
        probeFonts: Object.freeze(['Microsoft YaHei UI', 'Microsoft YaHei']),
        source: 'local',
        sizeLabel: '0 KB',
    }),
    Object.freeze({
        id: 'local-inter',
        tier: 0,
        group: 'system',
        label: 'Inter (Local)',
        stack: '"Inter", system-ui, sans-serif',
        probeFonts: Object.freeze(['Inter']),
        source: 'local',
        sizeLabel: '0 KB',
    }),
    Object.freeze({
        id: 'local-georgia',
        tier: 0,
        group: 'system',
        label: 'Georgia Serif (Local)',
        stack: 'Georgia, "Songti SC", "Source Han Serif SC", "SimSun", serif',
        probeFonts: Object.freeze(['Georgia']),
        source: 'local',
        sizeLabel: '0 KB',
    }),

    // Tier 1 · Luker Same-Origin Built-in Fonts (zero external network)
    Object.freeze({
        id: 'builtin-noto-sans',
        tier: 1,
        group: 'builtin',
        label: 'Noto Sans (Built-in, Latin)',
        stack: '"Noto Sans", system-ui, -apple-system, "Microsoft YaHei", sans-serif',
        source: 'builtin',
        sizeLabel: '~501–687 KB',
        latinOnly: true,
    }),
    Object.freeze({
        id: 'builtin-noto-mono',
        tier: 1,
        group: 'builtin',
        label: 'Noto Sans Mono (Built-in, Latin)',
        stack: '"Noto Sans Mono", ui-monospace, "Microsoft YaHei", monospace',
        source: 'builtin',
        sizeLabel: '~133–268 KB',
        latinOnly: true,
    }),

    // Tier 2 · On-Demand Split Chinese Web Fonts (zero request unless selected; removed on switch)
    Object.freeze({
        id: 'web-lxgw-wenkai',
        tier: 2,
        group: 'web',
        label: 'LXGW WenKai (Web Split)',
        stack: '"LXGW WenKai", "Kaiti SC", "STKaiti", "Songti SC", serif',
        stylesheetUrl: 'https://fontsapi.zeoseven.com/292/main/result.css',
        source: 'web',
        sizeLabel: '~0.6–1.5 MB',
    }),
    Object.freeze({
        id: 'web-noto-serif-sc',
        tier: 2,
        group: 'web',
        label: 'Source Han Serif (Web Split · Variable)',
        stack: '"Noto Serif CJK", "Source Han Serif SC", "Songti SC", "SimSun", serif',
        stylesheetUrl: 'https://fontsapi.zeoseven.com/285/main/result.css',
        source: 'web',
        sizeLabel: '~0.8–1.8 MB',
    }),
    Object.freeze({
        id: 'web-noto-sans-sc',
        tier: 2,
        group: 'web',
        label: 'Source Han Sans (Web Split · Variable)',
        stack: '"Noto Sans CJK", "Source Han Sans SC", system-ui, sans-serif',
        stylesheetUrl: 'https://fontsapi.zeoseven.com/69/main/result.css',
        source: 'web',
        sizeLabel: '~0.8–1.8 MB',
    }),
    Object.freeze({
        id: 'web-kinghwa-oldsong',
        tier: 2,
        group: 'web',
        label: 'KingHwa Old Song (Web Split)',
        stack: '"KingHwaOldSong", "Songti SC", "Source Han Serif SC", "SimSun", serif',
        stylesheetUrl: 'https://fontsapi.zeoseven.com/309/main/result.css',
        source: 'web',
        sizeLabel: '~0.8–1.8 MB',
    }),
    Object.freeze({
        id: 'web-jf-openhuninn',
        tier: 2,
        group: 'web',
        label: 'OpenHuninn Rounded (Web Split)',
        stack: '"jf-openhuninn-2.1", "STYuanti", "YouYuan", ui-rounded, sans-serif',
        stylesheetUrl: 'https://fontsapi.zeoseven.com/52/main/result.css',
        source: 'web',
        sizeLabel: '~0.5–1.2 MB',
    }),

    // Tier 3 · Custom Local Font Name (0 KB · zero network)
    Object.freeze({
        id: 'custom-local',
        tier: 3,
        group: 'custom',
        label: 'Custom Local Font',
        stack: null,
        source: 'local',
        sizeLabel: '0 KB',
    }),
]);

const FONT_PRESET_MAP = new Map(FONT_PRESETS.map((preset) => [preset.id, preset]));

/** @type {Map<string, boolean|null>} */
const localFontCache = new Map();
/** @type {WeakSet<Element>} */
let boundFontSections = new WeakSet();
/** @type {WeakSet<Element>} */
let boundPerfSections = new WeakSet();

let activeThemeKey = '';
let minimalModeActive = false;
let webFontLoadSeq = 0;
let activeWebFontUrl = '';
/** @type {'idle'|'loading'|'loaded'|'error'} */
let webFontLoadState = 'idle';

let getOverrideCallback = null;
let patchOverrideCallback = null;
let onMinimalModeChangeCallback = null;
let onBadgeChangeCallback = null;
let syncDrawerVisibilityCallback = null;
let translateCallback = null;

function tr(key, ...args) {
    const fn = translateCallback || globalThis.__i18n?.translate;
    let out = typeof fn === 'function' ? (fn(key) || key) : key;
    for (let i = 0; i < args.length; i++) {
        out = out.replaceAll(`\${${i}}`, String(args[i]));
    }
    return out;
}

function escapeI18nKey(key) {
    return String(key).replace(/;/g, '\\;');
}

/**
 * Validates and sanitizes a user-supplied local font family name.
 * Strips a single pair of outer quotes and rejects any CSS injection tokens.
 * @param {unknown} raw Raw input string.
 * @returns {string} Sanitized font family name, or empty string if invalid.
 */
export function sanitizeCustomFontName(raw) {
    if (typeof raw !== 'string') return '';
    let value = raw.trim().replace(/\s+/g, ' ');
    if (
        (value.startsWith('"') && value.endsWith('"'))
        || (value.startsWith('\'') && value.endsWith('\''))
    ) {
        value = value.slice(1, -1).trim();
    }
    if (!value || value.length > 80) return '';
    if (UNSAFE_CSS_VALUE_PATTERN.test(value)) return '';
    if (!SAFE_FONT_NAME_PATTERN.test(value)) return '';
    if (DISALLOWED_CSS_KEYWORDS.has(value.toLowerCase())) return '';
    return value;
}

function buildCustomFontStack(cleanName) {
    return `"${cleanName}", system-ui, -apple-system, "Microsoft YaHei", sans-serif`;
}

/**
 * One-shot offline Canvas width probe (dual Latin + CJK samples) to check whether
 * a local font is installed on the current device. Results are memoized per name.
 * Returns `true` if detected, `false` if absent, or `null` if Canvas 2D is unavailable.
 * @param {string} fontName Local font family name to probe.
 * @returns {boolean|null}
 */
export function detectLocalFontAvailable(fontName) {
    const clean = sanitizeCustomFontName(fontName);
    if (!clean) return false;

    const cacheKey = clean.toLowerCase();
    if (localFontCache.has(cacheKey)) {
        return localFontCache.get(cacheKey);
    }

    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        return null;
    }

    let ctx = null;
    try {
        const canvas = document.createElement('canvas');
        ctx = canvas?.getContext?.('2d') || null;
    } catch {
        ctx = null;
    }

    if (!ctx || typeof ctx.measureText !== 'function') {
        return null;
    }

    let detected = false;
    try {
        for (const base of PROBE_BASE_FAMILIES) {
            for (const sample of [LATIN_PROBE_SAMPLE, CJK_PROBE_SAMPLE]) {
                ctx.font = `400 32px ${base}`;
                const baseWidth = ctx.measureText(sample).width;
                ctx.font = `400 32px "${clean}", ${base}`;
                const probeWidth = ctx.measureText(sample).width;
                if (
                    Number.isFinite(baseWidth)
                    && Number.isFinite(probeWidth)
                    && Math.abs(probeWidth - baseWidth) >= 0.5
                ) {
                    detected = true;
                    break;
                }
            }
            if (detected) break;
        }
    } catch {
        return null;
    }

    localFontCache.set(cacheKey, detected);
    return detected;
}

function detectAnyLocalFont(fontNames) {
    let sawUnavailable = false;
    for (const name of fontNames) {
        const res = detectLocalFontAvailable(name);
        if (res === true) return true;
        if (res === null) sawUnavailable = true;
    }
    return sawUnavailable ? null : false;
}

function normalizeFontOverride(rawFont) {
    if (!rawFont || typeof rawFont !== 'object' || Array.isArray(rawFont)) {
        return { preset: 'theme', custom_family: '' };
    }
    const rawPreset = typeof rawFont.preset === 'string' ? rawFont.preset.trim() : '';
    const preset = FONT_PRESET_MAP.has(rawPreset) ? rawPreset : 'theme';
    if (preset === 'custom-local') {
        const custom_family = sanitizeCustomFontName(rawFont.custom_family);
        return { preset, custom_family };
    }
    return { preset, custom_family: '' };
}

function resolveFontStack(presetId, customFamily) {
    const preset = FONT_PRESET_MAP.get(presetId);
    if (!preset || preset.id === 'theme') return null;
    if (preset.id === 'custom-local') {
        const clean = sanitizeCustomFontName(customFamily);
        return clean ? buildCustomFontStack(clean) : null;
    }
    return preset.stack;
}

/**
 * Removes any mounted on-demand web font <link> and invalidates in-flight callbacks.
 */
function unmountWebFontLink() {
    webFontLoadSeq += 1;
    activeWebFontUrl = '';
    webFontLoadState = 'idle';
    if (typeof document === 'undefined') return;
    const existing = document.getElementById(WEB_FONT_LINK_ID);
    if (existing) {
        existing.remove();
    }
}

/**
 * Mounts or unmounts the on-demand split web font stylesheet <link>.
 * Never uses @import; never fires any request unless a Tier 2 web preset is selected.
 * @param {string} presetId Selected font preset ID.
 */
function syncWebFontLink(presetId) {
    const preset = FONT_PRESET_MAP.get(presetId);
    const targetUrl = preset?.group === 'web' && typeof preset.stylesheetUrl === 'string'
        ? preset.stylesheetUrl
        : '';

    if (!targetUrl) {
        unmountWebFontLink();
        return;
    }

    if (typeof document === 'undefined' || !document.head) {
        return;
    }

    const existing = document.getElementById(WEB_FONT_LINK_ID);
    if (
        existing
        && existing.getAttribute('href') === targetUrl
        && activeWebFontUrl === targetUrl
        && (webFontLoadState === 'loaded' || webFontLoadState === 'loading')
    ) {
        return;
    }

    if (existing) {
        existing.remove();
    }

    const seq = ++webFontLoadSeq;
    activeWebFontUrl = targetUrl;
    webFontLoadState = 'loading';

    const link = document.createElement('link');
    link.id = WEB_FONT_LINK_ID;
    link.rel = 'stylesheet';
    link.type = 'text/css';
    link.href = targetUrl;

    link.addEventListener('load', () => {
        if (seq !== webFontLoadSeq) return;
        webFontLoadState = 'loaded';
        updateFontMetaUi(presetId);
    }, { once: true });

    link.addEventListener('error', () => {
        if (seq !== webFontLoadSeq) return;
        webFontLoadState = 'error';
        updateFontMetaUi(presetId);
    }, { once: true });

    document.head.appendChild(link);
}

function applyFontToDom(presetId, customFamily) {
    syncWebFontLink(presetId);
    if (typeof document === 'undefined' || !document.documentElement) return;
    const stack = resolveFontStack(presetId, customFamily);
    if (stack) {
        document.documentElement.style.setProperty(USER_FONT_CSS_VAR, stack);
    } else {
        document.documentElement.style.removeProperty(USER_FONT_CSS_VAR);
    }
}

function syncMinimalStorageMirror(enabled) {
    if (typeof localStorage === 'undefined') return;
    try {
        if (enabled) {
            localStorage.setItem(MINIMAL_MODE_STORAGE_KEY, '1');
        } else {
            localStorage.removeItem(MINIMAL_MODE_STORAGE_KEY);
        }
    } catch {
        // Ignore privacy-mode or quota storage errors
    }
}

function applyMinimalModeDom(enabled) {
    const next = Boolean(enabled);
    minimalModeActive = next;
    if (typeof document !== 'undefined' && document.documentElement) {
        if (next) {
            document.documentElement.setAttribute(MINIMAL_ATTR, 'true');
        } else {
            document.documentElement.removeAttribute(MINIMAL_ATTR);
        }
    }
    syncMinimalStorageMirror(next);
}

function describeFontMeta(presetId, rawCustomInput = '') {
    const preset = FONT_PRESET_MAP.get(presetId) || FONT_PRESET_MAP.get('theme');

    if (preset.id === 'builtin-noto-sans') {
        return {
            status: 'bundled',
            badge: tr('Built-in · ~501–687 KB'),
            text: tr('Cached after first load · No perf impact · Latin/digits only, CJK uses system'),
            tooltip: tr('Same-origin woff2 loaded on demand by weight; slight swap FOUT, low memory (<2 MB), zero frame-rate impact.'),
        };
    }

    if (preset.id === 'builtin-noto-mono') {
        return {
            status: 'bundled',
            badge: tr('Built-in · ~133–268 KB'),
            text: tr('Cached after first load · No perf impact · Latin/digits only, CJK uses system'),
            tooltip: tr('Same-origin monospace woff2 loaded on demand; slight swap FOUT, minimal memory (<1 MB), zero frame-rate impact.'),
        };
    }

    if (preset.group === 'web') {
        if (webFontLoadState === 'error' && activeWebFontUrl === preset.stylesheetUrl) {
            return {
                status: 'warn',
                badge: tr('Web Split · Failed'),
                text: tr('Web font failed to load; automatically fell back to system font'),
                tooltip: tr('Check network connectivity or switch to a local 0 KB font preset.'),
            };
        }
        if (webFontLoadState === 'loading' && activeWebFontUrl === preset.stylesheetUrl) {
            return {
                status: 'bundled',
                badge: tr('Web Split · ${0}', preset.sizeLabel),
                text: tr('Loading split font chunks on demand…'),
                tooltip: tr('Lazy-loaded by character frequency via unicode-range; slight initial FOUT, +10–25 MB decode RAM, no scrolling frame-rate impact.'),
            };
        }
        return {
            status: 'bundled',
            badge: tr('Web Split · ${0}', preset.sizeLabel),
            text: tr('Lazy-loaded by frequency · Slight initial FOUT, +10–25 MB RAM, smooth scrolling'),
            tooltip: tr('Lazy-loaded by character frequency via unicode-range; slight initial FOUT, +10–25 MB decode RAM, no scrolling frame-rate impact.'),
        };
    }

    if (preset.id === 'custom-local') {
        const trimmed = typeof rawCustomInput === 'string' ? rawCustomInput.trim() : '';
        if (!trimmed) {
            return {
                status: 'neutral',
                badge: tr('Local · 0 KB'),
                text: tr('Enter an installed local font name'),
                tooltip: tr('No network download. Only uses fonts already installed on this device.'),
            };
        }
        const clean = sanitizeCustomFontName(trimmed);
        if (!clean) {
            return {
                status: 'warn',
                badge: tr('Invalid'),
                text: tr('Use letters, numbers, spaces, or - _ . only'),
                tooltip: tr('Unsafe CSS characters and URLs are blocked for security.'),
            };
        }
        const available = detectLocalFontAvailable(clean);
        if (available === true) {
            return {
                status: 'zero',
                badge: tr('Local · 0 KB'),
                text: tr('Detected "${0}" · Zero overhead', clean),
                tooltip: tr('Font is installed on this device. Zero download, zero FOUT, zero extra memory.'),
            };
        }
        if (available === false) {
            return {
                status: 'warn',
                badge: tr('Local · 0 KB'),
                text: tr('"${0}" not detected, falls back to system font', clean),
                tooltip: tr('Zero network request; check the installed font name on this device.'),
            };
        }
        return {
            status: 'neutral',
            badge: tr('Local · 0 KB'),
            text: tr('Using "${0}" (falls back to system if absent)', clean),
            tooltip: tr('Zero network request and zero performance overhead.'),
        };
    }

    if (Array.isArray(preset.probeFonts) && preset.probeFonts.length > 0) {
        const found = detectAnyLocalFont(preset.probeFonts);
        if (found === true) {
            return {
                status: 'zero',
                badge: tr('Local · 0 KB'),
                text: tr('Detected on this device · Zero network · No perf impact'),
                tooltip: tr('Font is installed on this device. Zero download, zero FOUT, zero extra memory.'),
            };
        }
        if (found === false) {
            return {
                status: 'warn',
                badge: tr('Local · 0 KB'),
                text: tr('Not installed on this device · Auto-falls back to system font'),
                tooltip: tr('Zero network request and zero performance overhead.'),
            };
        }
    }

    return {
        status: 'zero',
        badge: tr('Local · 0 KB'),
        text: tr('Zero network · No perf impact'),
        tooltip: tr('Uses OS-installed font directly with zero download, zero FOUT, and zero extra memory.'),
    };
}

function updateFontMetaUi(presetId, rawCustomInput = '') {
    if (typeof document === 'undefined') return;
    const metaEl = document.getElementById(FONT_META_ID);
    if (!metaEl) return;
    const info = describeFontMeta(presetId, rawCustomInput);
    metaEl.dataset.status = info.status;
    metaEl.title = info.tooltip;
    const badgeEl = metaEl.querySelector('.theme-font-badge');
    const textEl = metaEl.querySelector('.ui-font-meta-text');
    if (badgeEl && textEl) {
        badgeEl.textContent = info.badge;
        textEl.textContent = info.text;
    } else {
        metaEl.textContent = `${info.badge} · ${info.text}`;
    }
}

function handleFontPresetChange(selectEl, customInputEl) {
    const presetId = FONT_PRESET_MAP.has(selectEl.value) ? selectEl.value : 'theme';
    const isCustom = presetId === 'custom-local';
    customInputEl.hidden = !isCustom;

    if (presetId === 'theme') {
        applyFontToDom('theme', '');
        updateFontMetaUi('theme');
        if (activeThemeKey) {
            patchOverrideCallback?.(activeThemeKey, { font: undefined });
        }
        onBadgeChangeCallback?.();
        return;
    }

    if (isCustom) {
        const clean = sanitizeCustomFontName(customInputEl.value);
        applyFontToDom('custom-local', clean);
        updateFontMetaUi('custom-local', customInputEl.value);
        if (activeThemeKey) {
            patchOverrideCallback?.(
                activeThemeKey,
                clean ? { font: { preset: 'custom-local', custom_family: clean } } : { font: undefined },
            );
        }
        onBadgeChangeCallback?.();
        return;
    }

    applyFontToDom(presetId, '');
    updateFontMetaUi(presetId);
    if (activeThemeKey) {
        patchOverrideCallback?.(activeThemeKey, { font: { preset: presetId } });
    }
    onBadgeChangeCallback?.();
}

function commitCustomFontInput(selectEl, customInputEl) {
    if (selectEl.value !== 'custom-local') return;
    const raw = customInputEl.value;
    const clean = sanitizeCustomFontName(raw);
    if (clean && raw.trim() !== clean) {
        customInputEl.value = clean;
    }
    applyFontToDom('custom-local', clean);
    updateFontMetaUi('custom-local', clean || raw);
    if (activeThemeKey) {
        patchOverrideCallback?.(
            activeThemeKey,
            clean ? { font: { preset: 'custom-local', custom_family: clean } } : { font: undefined },
        );
    }
    onBadgeChangeCallback?.();
}

function ensureFontSectionRendered() {
    if (typeof document === 'undefined') return null;
    const section = document.getElementById(FONT_SECTION_ID);
    if (!section) return null;

    if (!section.querySelector(`#${FONT_SELECT_ID}`)) {
        section.replaceChildren();

        const label = document.createElement('label');
        label.htmlFor = FONT_SELECT_ID;
        label.className = 'theme-appearance-label';
        label.setAttribute('data-i18n', 'Reading Font');
        label.textContent = tr('Reading Font');

        const select = document.createElement('select');
        select.id = FONT_SELECT_ID;
        select.className = 'text_pole width100p margin0';

        const groups = [
            { key: 'system', labelKey: 'System Local Fonts (0 KB · Zero Overhead)' },
            { key: 'builtin', labelKey: 'Built-in Same-Origin Fonts (Cached)' },
            { key: 'web', labelKey: 'Online Split Chinese Fonts (On-Demand)' },
            { key: 'custom', labelKey: 'Custom Local Font (0 KB)' },
        ];

        for (const grp of groups) {
            const optgroup = document.createElement('optgroup');
            optgroup.label = tr(grp.labelKey);
            optgroup.setAttribute('data-i18n', `[label]${escapeI18nKey(grp.labelKey)}`);
            for (const preset of FONT_PRESETS) {
                if (preset.group !== grp.key) continue;
                const option = document.createElement('option');
                option.value = preset.id;
                option.setAttribute('data-i18n', escapeI18nKey(preset.label));
                option.textContent = tr(preset.label);
                optgroup.appendChild(option);
            }
            select.appendChild(optgroup);
        }

        const customInput = document.createElement('input');
        customInput.type = 'text';
        customInput.id = CUSTOM_FONT_INPUT_ID;
        customInput.className = 'text_pole width100p margin0';
        customInput.maxLength = 80;
        customInput.autocomplete = 'off';
        customInput.spellcheck = false;
        customInput.hidden = true;
        customInput.placeholder = tr('e.g. LXGW WenKai, MiSans, Source Han Serif SC');
        customInput.setAttribute('data-i18n', '[placeholder]e.g. LXGW WenKai, MiSans, Source Han Serif SC');

        const meta = document.createElement('div');
        meta.id = FONT_META_ID;
        meta.dataset.status = 'zero';
        meta.setAttribute('role', 'status');
        meta.setAttribute('aria-live', 'polite');

        const badge = document.createElement('span');
        badge.className = 'theme-font-badge';

        const metaText = document.createElement('span');
        metaText.className = 'ui-font-meta-text';

        meta.append(badge, metaText);
        section.append(label, select, customInput, meta);
    }

    if (!boundFontSections.has(section)) {
        const select = section.querySelector(`#${FONT_SELECT_ID}`);
        const customInput = section.querySelector(`#${CUSTOM_FONT_INPUT_ID}`);
        if (select && customInput) {
            select.addEventListener('change', () => handleFontPresetChange(select, customInput));
            customInput.addEventListener('input', () => {
                if (select.value === 'custom-local') {
                    updateFontMetaUi('custom-local', customInput.value);
                }
            });
            customInput.addEventListener('change', () => commitCustomFontInput(select, customInput));
            customInput.addEventListener('blur', () => commitCustomFontInput(select, customInput));
            customInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    commitCustomFontInput(select, customInput);
                }
            });
            boundFontSections.add(section);
        }
    }

    return section;
}

function ensurePerfSectionRendered() {
    if (typeof document === 'undefined') return null;
    const section = document.getElementById(PERF_SECTION_ID);
    if (!section) return null;

    if (!section.querySelector(`#${MINIMAL_CHECKBOX_ID}`)) {
        section.replaceChildren();

        const label = document.createElement('label');
        label.htmlFor = MINIMAL_CHECKBOX_ID;
        label.className = 'checkbox_label';

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.id = MINIMAL_CHECKBOX_ID;

        const title = document.createElement('span');
        title.setAttribute('data-i18n', 'Minimal Mode');
        title.textContent = tr('Minimal Mode');

        label.append(checkbox, title);

        const hint = document.createElement('div');
        hint.className = 'theme-minimal-hint';
        hint.setAttribute('data-i18n', 'Flat solid surfaces, no blur or animations, zero runtime JS overhead');
        hint.textContent = tr('Flat solid surfaces, no blur or animations, zero runtime JS overhead');

        section.append(label, hint);
    }

    if (!boundPerfSections.has(section)) {
        const checkbox = section.querySelector(`#${MINIMAL_CHECKBOX_ID}`);
        if (checkbox) {
            checkbox.addEventListener('change', () => {
                const enabled = Boolean(checkbox.checked);
                applyMinimalModeDom(enabled);
                if (activeThemeKey) {
                    patchOverrideCallback?.(activeThemeKey, { minimal_mode: enabled ? true : undefined });
                }
                onMinimalModeChangeCallback?.(enabled);
                onBadgeChangeCallback?.();
            });
            boundPerfSections.add(section);
        }
    }

    return section;
}

/**
 * Configures callbacks for the theme appearance module (font & minimal mode).
 * @param {object} [options]
 * @param {(themeKey: string) => Record<string, any> | null | undefined} [options.getOverride]
 * @param {(themeKey: string, patch: Record<string, any>) => void} [options.patchOverride]
 * @param {(enabled: boolean) => void} [options.onMinimalModeChange]
 * @param {() => void} [options.onBadgeChange]
 * @param {() => void} [options.syncDrawerVisibility]
 * @param {(key: string) => string} [options.translate]
 */
export function initThemeAppearance({
    getOverride,
    patchOverride,
    onMinimalModeChange,
    onBadgeChange,
    syncDrawerVisibility,
    translate,
} = {}) {
    if (typeof getOverride === 'function') getOverrideCallback = getOverride;
    if (typeof patchOverride === 'function') patchOverrideCallback = patchOverride;
    if (typeof onMinimalModeChange === 'function') onMinimalModeChangeCallback = onMinimalModeChange;
    if (typeof onBadgeChange === 'function') onBadgeChangeCallback = onBadgeChange;
    if (typeof syncDrawerVisibility === 'function') syncDrawerVisibilityCallback = syncDrawerVisibility;
    if (typeof translate === 'function') translateCallback = translate;
}

/**
 * Resets previous theme's font/minimal DOM injections (including any mounted web font link)
 * and restores the overrides belonging to `themeKey`. Both slots remain visible across all themes.
 * @param {string} themeKey Active theme override key.
 */
export function syncThemeAppearance(themeKey) {
    activeThemeKey = typeof themeKey === 'string' ? themeKey : '';

    // Step 1: Zero-residue cleanup before applying the incoming theme's overrides
    if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.style.removeProperty(USER_FONT_CSS_VAR);
    }

    const fontSection = ensureFontSectionRendered();
    const perfSection = ensurePerfSectionRendered();
    const hasTheme = Boolean(activeThemeKey);

    if (fontSection) fontSection.hidden = !hasTheme;
    if (perfSection) perfSection.hidden = !hasTheme;

    const override = hasTheme ? (getOverrideCallback?.(activeThemeKey) || null) : null;
    const fontConfig = normalizeFontOverride(override?.font);
    const nextMinimal = Boolean(hasTheme && override?.minimal_mode === true);

    // Step 2: Apply font override (and mount/unmount on-demand web font <link>)
    applyFontToDom(fontConfig.preset, fontConfig.custom_family);

    if (typeof document !== 'undefined') {
        const select = document.getElementById(FONT_SELECT_ID);
        const customInput = document.getElementById(CUSTOM_FONT_INPUT_ID);
        if (select) {
            select.value = fontConfig.preset;
        }
        if (customInput) {
            const isCustom = fontConfig.preset === 'custom-local';
            customInput.hidden = !isCustom;
            customInput.value = isCustom ? fontConfig.custom_family : '';
        }
        updateFontMetaUi(fontConfig.preset, fontConfig.custom_family);
    }

    // Step 3: Apply minimal mode attribute & reconcile first-paint localStorage mirror
    applyMinimalModeDom(nextMinimal);

    if (typeof document !== 'undefined') {
        const checkbox = document.getElementById(MINIMAL_CHECKBOX_ID);
        if (checkbox) {
            checkbox.checked = nextMinimal;
        }
    }

    onMinimalModeChangeCallback?.(nextMinimal);
    syncDrawerVisibilityCallback?.();
    onBadgeChangeCallback?.();
}

/**
 * Returns whether pure-static Minimal Mode is currently active.
 * @returns {boolean}
 */
export function isMinimalModeActive() {
    return minimalModeActive;
}

/**
 * Returns whether the specified theme (or active theme if omitted) has a non-default
 * font or minimal mode override persisted.
 * @param {string} [themeKey]
 * @returns {boolean}
 */
export function hasActiveAppearanceOverride(themeKey = activeThemeKey) {
    const key = typeof themeKey === 'string' ? themeKey : '';
    if (!key) return false;
    const override = getOverrideCallback?.(key);
    if (!override || typeof override !== 'object') return false;
    if (override.minimal_mode === true) return true;
    const fontConfig = normalizeFontOverride(override.font);
    if (fontConfig.preset === 'theme') return false;
    if (fontConfig.preset === 'custom-local') return Boolean(fontConfig.custom_family);
    return true;
}

/**
 * Resets internal module state and caches for isolated unit tests.
 */
export function __resetThemeAppearanceForTests() {
    activeThemeKey = '';
    minimalModeActive = false;
    unmountWebFontLink();
    getOverrideCallback = null;
    patchOverrideCallback = null;
    onMinimalModeChangeCallback = null;
    onBadgeChangeCallback = null;
    syncDrawerVisibilityCallback = null;
    translateCallback = null;
    localFontCache.clear();
    boundFontSections = new WeakSet();
    boundPerfSections = new WeakSet();
    if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.style.removeProperty(USER_FONT_CSS_VAR);
        document.documentElement.removeAttribute(MINIMAL_ATTR);
    }
}
