/**
 * Per-theme UI font, reading font, and reading typography overrides.
 *
 * Persists sparsely under `power_user.theme_overrides[themeKey]` (`ui_font`,
 * `reading_font`, `typography`, `reading_roles`) via injected `getOverride` /
 * `patchOverride` callbacks. All defaults are zero-injection: when an option
 * follows the active theme or base layer, its corresponding root attribute and
 * CSS variable are omitted entirely.
 */

import {
    extractUserFontId,
    getUserFontById,
    getUserFontCssStack,
    getUserFonts,
    isUserFontPresetId,
    isUserFontsLoaded,
    onUserFontsChanged,
} from './font-library.js';

export const THEME_APPEARANCE_DRAWER_ID = 'theme-appearance-drawer';
export const THEME_APPEARANCE_BADGE_ID = 'theme-appearance-badge';
export const THEME_APPEARANCE_PANEL_ID = 'theme-appearance-panel';
export const THEME_APPEARANCE_RESET_BTN_ID = 'theme-appearance-reset-btn';
export const THEME_READING_ROLE_RESET_BTN_ID = 'theme-reading-role-reset-btn';
export const THEME_MANAGE_FONTS_BTN_ID = 'theme-manage-fonts-btn';
export const THEME_READING_PREVIEW_ID = 'theme-reading-preview';

export const READING_ROLES = Object.freeze(['all', 'assistant', 'user']);

const UI_FONT_SELECT_ID = 'theme_ui_font_preset';
const UI_FONT_CUSTOM_ID = 'theme_ui_font_custom';
const UI_FONT_STATUS_ID = 'theme_ui_font_status';
const READING_FONT_SELECT_ID = 'theme_reading_font_preset';
const READING_FONT_CUSTOM_ID = 'theme_reading_font_custom';
const READING_FONT_STATUS_ID = 'theme_reading_font_status';

const UI_FONT_ATTR = 'data-ui-font';
const UI_FONT_CSS_VAR = '--luker-ui-font';
const UI_FONT_FALLBACK_STACK = 'var(--luker-ui-font, var(--mainFontFamily))';

const ROLE_DOM_BINDINGS = Object.freeze({
    all: Object.freeze({
        fontAttr: 'data-reading-font',
        fontVar: '--luker-reading-font',
        sizeAttr: 'data-reading-size',
        sizeVar: '--luker-reading-size',
        weightAttr: 'data-reading-weight',
        weightVar: '--luker-reading-weight',
        lineHeightAttr: 'data-reading-line-height',
        lineHeightVar: '--luker-reading-line-height',
        paraSpacingAttr: 'data-reading-para-spacing',
        paraSpacingVar: '--luker-reading-para-spacing',
    }),
    assistant: Object.freeze({
        fontAttr: 'data-assistant-reading-font',
        fontVar: '--luker-assistant-reading-font',
        sizeAttr: 'data-assistant-reading-size',
        sizeVar: '--luker-assistant-reading-size',
        weightAttr: 'data-assistant-reading-weight',
        weightVar: '--luker-assistant-reading-weight',
        lineHeightAttr: 'data-assistant-reading-line-height',
        lineHeightVar: '--luker-assistant-reading-line-height',
        paraSpacingAttr: 'data-assistant-reading-para-spacing',
        paraSpacingVar: '--luker-assistant-reading-para-spacing',
    }),
    user: Object.freeze({
        fontAttr: 'data-user-reading-font',
        fontVar: '--luker-user-reading-font',
        sizeAttr: 'data-user-reading-size',
        sizeVar: '--luker-user-reading-size',
        weightAttr: 'data-user-reading-weight',
        weightVar: '--luker-user-reading-weight',
        lineHeightAttr: 'data-user-reading-line-height',
        lineHeightVar: '--luker-user-reading-line-height',
        paraSpacingAttr: 'data-user-reading-para-spacing',
        paraSpacingVar: '--luker-user-reading-para-spacing',
    }),
});

const ROLE_TAB_LABELS = Object.freeze({
    all: 'All',
    assistant: 'Assistant',
    user: 'User',
});

const UNSAFE_CSS_VALUE_PATTERN = /[;{}@\\"'<>()[\]\r\n,]|url\s*\(|expression\s*\(|javascript:|@import/i;
const SAFE_FONT_NAME_PATTERN = /^[\p{L}\p{N}\s._-]+$/u;
const DISALLOWED_CSS_KEYWORDS = new Set([
    'inherit', 'initial', 'unset', 'revert', 'revert-layer', 'none', 'auto', 'default',
]);
const FLOAT_EPSILON = 1e-6;

/**
 * Cross-platform system stacks, Luker bundled same-origin fonts, and custom local input.
 * Zero external requests, zero @import.
 */
export const FONT_PRESETS = Object.freeze([
    Object.freeze({
        id: 'sys-sans',
        group: 'system',
        label: 'System Sans',
        stack: 'system-ui, -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
    }),
    Object.freeze({
        id: 'sys-serif',
        group: 'system',
        label: 'System Serif',
        stack: '"Songti SC", "STSong", "Noto Serif CJK SC", "Source Han Serif SC", "SimSun", "NSimSun", Georgia, "Times New Roman", serif',
    }),
    Object.freeze({
        id: 'sys-kaiti',
        group: 'system',
        label: 'System Kai',
        stack: '"Kaiti SC", "STKaiti", "KaiTi", "BiauKai", serif',
    }),
    Object.freeze({
        id: 'sys-mono',
        group: 'system',
        label: 'System Mono',
        stack: 'ui-monospace, "SF Mono", Menlo, Consolas, "Cascadia Mono", monospace',
    }),
    Object.freeze({
        id: 'builtin-noto-sans',
        group: 'builtin',
        label: 'Noto Sans (Built-in)',
        stack: '"Noto Sans", system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
    }),
    Object.freeze({
        id: 'builtin-noto-mono',
        group: 'builtin',
        label: 'Noto Sans Mono (Built-in)',
        stack: '"Noto Sans Mono", ui-monospace, Menlo, Consolas, monospace',
    }),
    Object.freeze({
        id: 'custom-local',
        group: 'custom',
        label: 'Custom Local Font',
        stack: null,
    }),
]);

const FONT_PRESET_MAP = new Map(FONT_PRESETS.map((preset) => [preset.id, preset]));

/**
 * Universal reading typography slider definitions (structural slider ranges).
 */
export const TYPOGRAPHY_CONTROLS = Object.freeze({
    font_size_offset: Object.freeze({
        min: -3,
        max: 9,
        step: 0.5,
        clampMinPx: 11,
        clampMaxPx: 28,
    }),
    font_weight: Object.freeze({
        options: Object.freeze([300, 400, 500]),
    }),
    line_height: Object.freeze({
        min: 1.2,
        max: 2.6,
        step: 0.05,
        fallbackSliderValue: 1.8,
    }),
    para_spacing: Object.freeze({
        min: 0.2,
        max: 2.0,
        step: 0.1,
        unit: 'em',
        fallbackSliderValue: 0.8,
    }),
});

const WEIGHT_LABELS = Object.freeze({
    default: { text: 'Default', i18nKey: 'Default' },
    300: { text: 'Light', i18nKey: 'font_weight_light' },
    400: { text: 'Regular', i18nKey: 'font_weight_regular' },
    500: { text: 'Medium', i18nKey: 'font_weight_medium' },
});

function createEmptyTypography() {
    return {
        font_size_offset: null,
        font_weight: null,
        line_height: null,
        para_spacing: null,
    };
}

function createEmptyRoleState() {
    return {
        reading_font: { preset: 'inherit', custom_family: '' },
        typography: createEmptyTypography(),
    };
}

let activeThemeKey = '';
/** @type {'all'|'assistant'|'user'} */
let activeReadingRole = 'all';
/** @type {{ preset: string, custom_family: string }} */
let activeUiFont = { preset: 'theme', custom_family: '' };
/** @type {Record<'all'|'assistant'|'user', { reading_font: { preset: string, custom_family: string }, typography: { font_size_offset: number | null, font_weight: number | null, line_height: number | null, para_spacing: number | null } }>} */
let activeReadingRoles = {
    all: createEmptyRoleState(),
    assistant: createEmptyRoleState(),
    user: createEmptyRoleState(),
};

let getOverrideCallback = null;
let patchOverrideCallback = null;
let onUiFontChangeCallback = null;
let translateCallback = null;
let openFontManagerCallback = null;

/** @type {WeakSet<Element>} */
let boundPanels = new WeakSet();

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidReadingRole(role) {
    return role === 'all' || role === 'assistant' || role === 'user';
}

function isSubRole(role) {
    return role === 'assistant' || role === 'user';
}

function parseFiniteNumber(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
        return null;
    }
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
}

function clamp(value, min, max) {
    if (value < min) return min;
    if (value > max) return max;
    return value;
}

function roundToStep(value, min, step) {
    if (!Number.isFinite(step) || step <= 0) return value;
    const steps = Math.round((value - min) / step);
    return Number((min + steps * step).toFixed(4));
}

function nearlyEqual(a, b) {
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < FLOAT_EPSILON;
}

function formatNumber(value, fixedDigits = null) {
    if (!Number.isFinite(value)) return '0';
    if (fixedDigits !== null) {
        return value.toFixed(fixedDigits);
    }
    return String(Number(value.toFixed(2)));
}

function escapeI18nKey(key) {
    return String(key).replace(/;/g, '\\;');
}

function tr(text, key = null) {
    const fn = translateCallback || globalThis.__i18n?.translate;
    if (typeof fn === 'function') {
        const translated = key ? fn(text, key) : fn(text);
        if (translated) return translated;
    }
    return text;
}

/**
 * Validates and sanitizes a user-supplied local font family name.
 * Strips one pair of outer quotes and rejects CSS injection tokens or keywords.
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
    if (!value) return '';
    if (UNSAFE_CSS_VALUE_PATTERN.test(value)) return '';
    if (!SAFE_FONT_NAME_PATTERN.test(value)) return '';
    if (DISALLOWED_CSS_KEYWORDS.has(value.toLowerCase())) return '';
    return value;
}

function buildCustomFontStack(cleanName) {
    return `"${cleanName}", system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
}

/**
 * Normalizes a persisted font override entry for either UI or reading font slot.
 * @param {unknown} rawFont
 * @param {'theme'|'inherit'} defaultPreset
 * @param {{ allowUiOptOut?: boolean }} [options]
 * @returns {{ preset: string, custom_family: string }}
 */
export function normalizeFontOverride(rawFont, defaultPreset = 'theme', { allowUiOptOut = false } = {}) {
    if (!isPlainObject(rawFont)) {
        return { preset: defaultPreset, custom_family: '' };
    }
    const rawPreset = typeof rawFont.preset === 'string' ? rawFont.preset.trim() : '';
    if (rawPreset === defaultPreset) {
        return { preset: defaultPreset, custom_family: '' };
    }
    if (allowUiOptOut && rawPreset === 'ui') {
        return { preset: 'ui', custom_family: '' };
    }
    if (isUserFontPresetId(rawPreset)) {
        return { preset: rawPreset, custom_family: '' };
    }
    if (!FONT_PRESET_MAP.has(rawPreset)) {
        return { preset: defaultPreset, custom_family: '' };
    }
    if (rawPreset === 'custom-local') {
        return { preset: 'custom-local', custom_family: sanitizeCustomFontName(rawFont.custom_family) };
    }
    return { preset: rawPreset, custom_family: '' };
}

function resolveFontStack(fontConfig, defaultPreset, { allowUiOptOut = false } = {}) {
    if (!fontConfig || fontConfig.preset === defaultPreset) {
        return null;
    }
    if (allowUiOptOut && fontConfig.preset === 'ui') {
        return UI_FONT_FALLBACK_STACK;
    }
    if (isUserFontPresetId(fontConfig.preset)) {
        return getUserFontCssStack(extractUserFontId(fontConfig.preset));
    }
    if (fontConfig.preset === 'custom-local') {
        const clean = sanitizeCustomFontName(fontConfig.custom_family);
        return clean ? buildCustomFontStack(clean) : null;
    }
    return FONT_PRESET_MAP.get(fontConfig.preset)?.stack || null;
}

function serializeFontOverride(fontConfig, defaultPreset, { allowUiOptOut = false } = {}) {
    if (!fontConfig || fontConfig.preset === defaultPreset) {
        return null;
    }
    if (allowUiOptOut && fontConfig.preset === 'ui') {
        return { preset: 'ui' };
    }
    if (isUserFontPresetId(fontConfig.preset)) {
        return { preset: fontConfig.preset };
    }
    if (fontConfig.preset === 'custom-local') {
        const clean = sanitizeCustomFontName(fontConfig.custom_family);
        return clean ? { preset: 'custom-local', custom_family: clean } : null;
    }
    return { preset: fontConfig.preset };
}

/**
 * Normalizes a persisted sparse reading typography override map.
 * Any missing, invalid, or default value resolves to `null` (zero-injection).
 * When `allowZeroSizeOffset` is true (role-specific overrides), explicit `0` is
 * preserved distinctly from `null` so a role can revert to base size while `all`
 * carries a non-zero offset.
 * @param {unknown} raw
 * @param {{ allowZeroSizeOffset?: boolean }} [options]
 * @returns {{ font_size_offset: number | null, font_weight: number | null, line_height: number | null, para_spacing: number | null }}
 */
export function normalizeTypographyOverride(raw, { allowZeroSizeOffset = false } = {}) {
    const out = createEmptyTypography();
    if (!isPlainObject(raw)) {
        return out;
    }

    const sizeNum = parseFiniteNumber(raw.font_size_offset);
    if (sizeNum !== null) {
        const spec = TYPOGRAPHY_CONTROLS.font_size_offset;
        const snapped = roundToStep(clamp(sizeNum, spec.min, spec.max), spec.min, spec.step);
        if (nearlyEqual(snapped, 0)) {
            out.font_size_offset = allowZeroSizeOffset ? 0 : null;
        } else {
            out.font_size_offset = snapped;
        }
    }

    const weightNum = parseFiniteNumber(raw.font_weight);
    if (weightNum !== null) {
        const rounded = Math.round(weightNum);
        if (TYPOGRAPHY_CONTROLS.font_weight.options.includes(rounded)) {
            out.font_weight = rounded;
        }
    }

    const lineNum = parseFiniteNumber(raw.line_height);
    if (lineNum !== null) {
        const spec = TYPOGRAPHY_CONTROLS.line_height;
        out.line_height = roundToStep(clamp(lineNum, spec.min, spec.max), spec.min, spec.step);
    }

    const paraNum = parseFiniteNumber(raw.para_spacing);
    if (paraNum !== null) {
        const spec = TYPOGRAPHY_CONTROLS.para_spacing;
        out.para_spacing = roundToStep(clamp(paraNum, spec.min, spec.max), spec.min, spec.step);
    }

    return out;
}

/**
 * Normalizes a single per-role reading override (`assistant` or `user`).
 * @param {unknown} raw
 * @returns {{ reading_font: { preset: string, custom_family: string }, typography: { font_size_offset: number | null, font_weight: number | null, line_height: number | null, para_spacing: number | null } }}
 */
export function normalizeReadingRoleOverride(raw) {
    if (!isPlainObject(raw)) {
        return createEmptyRoleState();
    }
    return {
        reading_font: normalizeFontOverride(raw.reading_font, 'inherit', { allowUiOptOut: true }),
        typography: normalizeTypographyOverride(raw.typography, { allowZeroSizeOffset: true }),
    };
}

/**
 * Normalizes the `reading_roles` override map for `assistant` and `user`.
 * @param {unknown} raw
 * @returns {{ assistant: ReturnType<typeof normalizeReadingRoleOverride>, user: ReturnType<typeof normalizeReadingRoleOverride> }}
 */
export function normalizeReadingRolesMap(raw) {
    return {
        assistant: normalizeReadingRoleOverride(isPlainObject(raw) ? raw.assistant : null),
        user: normalizeReadingRoleOverride(isPlainObject(raw) ? raw.user : null),
    };
}

function buildSparseTypographyPayload(values, { allowZeroSizeOffset = false } = {}) {
    /** @type {Record<string, number>} */
    const sparse = {};
    if (values.font_size_offset !== null && (allowZeroSizeOffset || !nearlyEqual(values.font_size_offset, 0))) {
        sparse.font_size_offset = nearlyEqual(values.font_size_offset, 0) ? 0 : values.font_size_offset;
    }
    if (values.font_weight !== null) {
        sparse.font_weight = values.font_weight;
    }
    if (values.line_height !== null) {
        sparse.line_height = values.line_height;
    }
    if (values.para_spacing !== null) {
        sparse.para_spacing = values.para_spacing;
    }
    return Object.keys(sparse).length > 0 ? sparse : null;
}

function buildSparseRoleEntry(roleState) {
    const font = serializeFontOverride(roleState.reading_font, 'inherit', { allowUiOptOut: true });
    const typo = buildSparseTypographyPayload(roleState.typography, { allowZeroSizeOffset: true });
    if (!font && !typo) {
        return null;
    }
    /** @type {Record<string, any>} */
    const entry = {};
    if (font) entry.reading_font = font;
    if (typo) entry.typography = typo;
    return entry;
}

function buildSparseReadingRolesPayload(roles = activeReadingRoles) {
    const assistant = buildSparseRoleEntry(roles.assistant);
    const user = buildSparseRoleEntry(roles.user);
    if (!assistant && !user) {
        return null;
    }
    /** @type {Record<string, any>} */
    const out = {};
    if (assistant) out.assistant = assistant;
    if (user) out.user = user;
    return out;
}

function hasRoleOverride(role, roles = activeReadingRoles) {
    if (role === 'all') {
        return Boolean(
            serializeFontOverride(roles.all.reading_font, 'inherit')
            || buildSparseTypographyPayload(roles.all.typography, { allowZeroSizeOffset: false }),
        );
    }
    return Boolean(buildSparseRoleEntry(roles[role]));
}

function hasActiveAllReadingFont() {
    return Boolean(serializeFontOverride(activeReadingRoles.all.reading_font, 'inherit'));
}

function clearAppearanceDom() {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const root = document.documentElement;
    root.removeAttribute(UI_FONT_ATTR);
    root.style.removeProperty(UI_FONT_CSS_VAR);

    for (const role of READING_ROLES) {
        const b = ROLE_DOM_BINDINGS[role];
        root.removeAttribute(b.fontAttr);
        root.removeAttribute(b.sizeAttr);
        root.removeAttribute(b.weightAttr);
        root.removeAttribute(b.lineHeightAttr);
        root.removeAttribute(b.paraSpacingAttr);
        root.style.removeProperty(b.fontVar);
        root.style.removeProperty(b.sizeVar);
        root.style.removeProperty(b.weightVar);
        root.style.removeProperty(b.lineHeightVar);
        root.style.removeProperty(b.paraSpacingVar);
    }
}

function applyUiFontDom(fontConfig) {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const root = document.documentElement;
    const stack = resolveFontStack(fontConfig, 'theme');
    if (stack) {
        root.style.setProperty(UI_FONT_CSS_VAR, stack);
        root.setAttribute(UI_FONT_ATTR, 'custom');
    } else {
        root.removeAttribute(UI_FONT_ATTR);
        root.style.removeProperty(UI_FONT_CSS_VAR);
    }
}

function applyRoleReadingFontDom(role, fontConfig) {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const root = document.documentElement;
    const b = ROLE_DOM_BINDINGS[role];
    const stack = resolveFontStack(fontConfig, 'inherit', { allowUiOptOut: isSubRole(role) });
    if (stack) {
        root.style.setProperty(b.fontVar, stack);
        root.setAttribute(b.fontAttr, 'custom');
    } else {
        root.removeAttribute(b.fontAttr);
        root.style.removeProperty(b.fontVar);
    }
}

function applyRoleTypographyDom(role, values) {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const root = document.documentElement;
    const b = ROLE_DOM_BINDINGS[role];
    const allowZero = isSubRole(role);

    if (values.font_size_offset !== null && (allowZero || !nearlyEqual(values.font_size_offset, 0))) {
        const spec = TYPOGRAPHY_CONTROLS.font_size_offset;
        if (nearlyEqual(values.font_size_offset, 0)) {
            root.style.setProperty(
                b.sizeVar,
                `clamp(${spec.clampMinPx}px, var(--mainFontSize), ${spec.clampMaxPx}px)`,
            );
        } else {
            const sign = values.font_size_offset > 0 ? '+' : '-';
            const abs = formatNumber(Math.abs(values.font_size_offset));
            root.style.setProperty(
                b.sizeVar,
                `clamp(${spec.clampMinPx}px, calc(var(--mainFontSize) ${sign} ${abs}px), ${spec.clampMaxPx}px)`,
            );
        }
        root.setAttribute(b.sizeAttr, 'custom');
    } else {
        root.removeAttribute(b.sizeAttr);
        root.style.removeProperty(b.sizeVar);
    }

    if (values.font_weight !== null) {
        root.style.setProperty(b.weightVar, String(values.font_weight));
        root.setAttribute(b.weightAttr, 'custom');
    } else {
        root.removeAttribute(b.weightAttr);
        root.style.removeProperty(b.weightVar);
    }

    if (values.line_height !== null) {
        root.style.setProperty(b.lineHeightVar, formatNumber(values.line_height));
        root.setAttribute(b.lineHeightAttr, 'custom');
    } else {
        root.removeAttribute(b.lineHeightAttr);
        root.style.removeProperty(b.lineHeightVar);
    }

    if (values.para_spacing !== null) {
        root.style.setProperty(
            b.paraSpacingVar,
            `${formatNumber(values.para_spacing)}${TYPOGRAPHY_CONTROLS.para_spacing.unit}`,
        );
        root.setAttribute(b.paraSpacingAttr, 'custom');
    } else {
        root.removeAttribute(b.paraSpacingAttr);
        root.style.removeProperty(b.paraSpacingVar);
    }
}

function applyAllReadingDom() {
    for (const role of READING_ROLES) {
        applyRoleReadingFontDom(role, activeReadingRoles[role].reading_font);
        applyRoleTypographyDom(role, activeReadingRoles[role].typography);
    }
}

function getBaseMainFontSizePx() {
    if (typeof document === 'undefined' || !document.documentElement) return 15;
    const root = document.documentElement;

    if (typeof getComputedStyle === 'function') {
        const cs = getComputedStyle(root);
        const computedMainSize = cs.getPropertyValue('--mainFontSize').trim();
        const pxMatch = computedMainSize.match(/^([0-9]+(?:\.[0-9]+)?)px$/i);
        if (pxMatch) {
            const parsed = Number(pxMatch[1]);
            if (Number.isFinite(parsed) && parsed > 0) {
                return Math.round(parsed * 100) / 100;
            }
        }
    }

    const inlineScale = root.style.getPropertyValue('--fontScale').trim();
    if (inlineScale) {
        const scale = Number(inlineScale);
        if (Number.isFinite(scale) && scale > 0) {
            return Math.round(scale * 15 * 100) / 100;
        }
    }

    if (typeof getComputedStyle === 'function') {
        const computedScale = getComputedStyle(root).getPropertyValue('--fontScale').trim();
        if (computedScale) {
            const scale = Number(computedScale);
            if (Number.isFinite(scale) && scale > 0) {
                return Math.round(scale * 15 * 100) / 100;
            }
        }
    }

    return 15;
}

function computeRoundedEffectivePx(basePx, offset) {
    const spec = TYPOGRAPHY_CONTROLS.font_size_offset;
    const effectivePx = clamp(Math.round((basePx + offset) * 100) / 100, spec.clampMinPx, spec.clampMaxPx);
    return Math.round((effectivePx + 1e-9) * 10) / 10;
}

function formatSizeReadout(offset, role = activeReadingRole) {
    const basePx = getBaseMainFontSizePx();
    if (offset === null || (!isSubRole(role) && nearlyEqual(offset, 0))) {
        if (isSubRole(role) && activeReadingRoles.all.typography.font_size_offset !== null) {
            const allPx = computeRoundedEffectivePx(basePx, activeReadingRoles.all.typography.font_size_offset);
            return `${allPx}px · ${tr('Follow All')}`;
        }
        const roundedBase = Math.round((basePx + 1e-9) * 10) / 10;
        return `${roundedBase}px · ${tr('Follow Theme')}`;
    }
    const roundedPx = computeRoundedEffectivePx(basePx, offset);
    const normalizedOffset = nearlyEqual(offset, 0) ? 0 : offset;
    const sign = normalizedOffset >= 0 ? '+' : '';
    return `${roundedPx}px (${sign}${formatNumber(normalizedOffset)})`;
}

function updateRoleTabsUi() {
    if (typeof document === 'undefined') return;
    const panel = document.getElementById(THEME_APPEARANCE_PANEL_ID);
    if (!panel) return;
    const tabs = Array.from(panel.querySelectorAll('.theme-role-tab'));
    for (const tab of tabs) {
        const role = tab.dataset.readingRole;
        if (!isValidReadingRole(role)) continue;
        const isSelected = role === activeReadingRole;
        tab.classList.toggle('is-active', isSelected);
        tab.setAttribute('aria-selected', isSelected ? 'true' : 'false');
        tab.setAttribute('tabindex', isSelected ? '0' : '-1');
        const dot = tab.querySelector('.theme-role-tab-dot');
        if (dot) {
            dot.hidden = !hasRoleOverride(role);
        }
    }
    const roleResetBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById(THEME_READING_ROLE_RESET_BTN_ID));
    if (roleResetBtn) {
        const hasCurrent = hasRoleOverride(activeReadingRole);
        roleResetBtn.disabled = !hasCurrent;
        roleResetBtn.setAttribute('aria-disabled', String(!hasCurrent));
    }
    const previewEl = document.getElementById(THEME_READING_PREVIEW_ID);
    if (previewEl) {
        previewEl.dataset.activeRole = activeReadingRole;
    }
}

function updateBadgeAndResetUi() {
    if (typeof document === 'undefined') return;
    const hasCustom = hasActiveAppearanceOverride(activeThemeKey);
    const badge = document.getElementById(THEME_APPEARANCE_BADGE_ID);
    if (badge) {
        badge.hidden = !hasCustom;
    }
    const resetBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById(THEME_APPEARANCE_RESET_BTN_ID));
    if (resetBtn) {
        resetBtn.disabled = !hasCustom;
        resetBtn.setAttribute('aria-disabled', String(!hasCustom));
    }
    updateRoleTabsUi();
}

function updateCustomFontStatus(statusId, presetId, rawInput) {
    if (typeof document === 'undefined') return;
    const statusEl = document.getElementById(statusId);
    if (!statusEl) return;
    if (isUserFontPresetId(presetId)) {
        if (!isUserFontsLoaded()) {
            statusEl.hidden = true;
            statusEl.textContent = '';
            delete statusEl.dataset.status;
            return;
        }
        const entry = getUserFontById(extractUserFontId(presetId));
        if (!entry) {
            statusEl.hidden = false;
            statusEl.dataset.status = 'warn';
            statusEl.textContent = tr('Selected custom font is unavailable');
            return;
        }
        if (entry.valid !== true) {
            statusEl.hidden = false;
            statusEl.dataset.status = 'warn';
            statusEl.textContent = entry.error || tr('Selected custom font is unavailable');
            return;
        }
        statusEl.hidden = true;
        statusEl.textContent = '';
        delete statusEl.dataset.status;
        return;
    }
    if (presetId !== 'custom-local') {
        statusEl.hidden = true;
        statusEl.textContent = '';
        delete statusEl.dataset.status;
        return;
    }
    const trimmed = typeof rawInput === 'string' ? rawInput.trim() : '';
    if (!trimmed) {
        statusEl.hidden = false;
        statusEl.dataset.status = 'neutral';
        statusEl.textContent = tr('Enter an installed local font name');
        return;
    }
    const clean = sanitizeCustomFontName(trimmed);
    if (!clean) {
        statusEl.hidden = false;
        statusEl.dataset.status = 'warn';
        statusEl.textContent = tr('Use letters, numbers, spaces, or - _ . only');
        return;
    }
    statusEl.hidden = true;
    statusEl.textContent = '';
    delete statusEl.dataset.status;
}

function syncReadingFontSelectOptionsForRole(role = activeReadingRole) {
    if (typeof document === 'undefined') return;
    const select = /** @type {HTMLSelectElement|null} */ (document.getElementById(READING_FONT_SELECT_ID));
    if (!select) return;

    const inheritOption = select.querySelector('option[value="inherit"]');
    const showAllInherit = isSubRole(role) && hasActiveAllReadingFont();
    const inheritLabelKey = showAllInherit ? 'Follow All' : 'Follow UI Font';
    if (inheritOption) {
        inheritOption.setAttribute('data-i18n', escapeI18nKey(inheritLabelKey));
        inheritOption.textContent = tr(inheritLabelKey);
    }

    const currentPreset = activeReadingRoles[role].reading_font.preset;
    const shouldShowUiOptOut = isSubRole(role) && (hasActiveAllReadingFont() || currentPreset === 'ui');
    let uiOption = select.querySelector('option[value="ui"]');
    if (shouldShowUiOptOut && !uiOption) {
        uiOption = document.createElement('option');
        uiOption.value = 'ui';
        uiOption.setAttribute('data-i18n', escapeI18nKey('Follow UI Font'));
        uiOption.textContent = tr('Follow UI Font');
        if (inheritOption && inheritOption.nextSibling) {
            select.insertBefore(uiOption, inheritOption.nextSibling);
        } else {
            select.appendChild(uiOption);
        }
    } else if (!shouldShowUiOptOut && uiOption) {
        uiOption.remove();
    }
}

function updateWeightButtonsUi(weight) {
    if (typeof document === 'undefined') return;
    const panel = document.getElementById(THEME_APPEARANCE_PANEL_ID);
    if (!panel) return;
    const targetKey = weight === null ? 'default' : String(weight);
    const buttons = Array.from(panel.querySelectorAll('.theme-weight-item'));
    let matched = false;
    for (const btn of buttons) {
        const isSelected = btn.dataset.weight === targetKey;
        if (isSelected) matched = true;
        btn.classList.toggle('is-active', isSelected);
        btn.setAttribute('aria-checked', isSelected ? 'true' : 'false');
        btn.setAttribute('tabindex', isSelected ? '0' : '-1');
    }
    if (!matched && buttons.length > 0) {
        buttons[0].setAttribute('tabindex', '0');
    }
}

function updateRangeControlUi(key, role = activeReadingRole) {
    if (typeof document === 'undefined') return;
    const panel = document.getElementById(THEME_APPEARANCE_PANEL_ID);
    if (!panel) return;
    const input = /** @type {HTMLInputElement|null} */ (panel.querySelector(`input[data-typography-key="${key}"]`));
    const readout = panel.querySelector(`[data-typography-readout="${key}"]`);
    const clearBtn = /** @type {HTMLButtonElement|null} */ (panel.querySelector(`button[data-typography-clear="${key}"]`));
    const typo = activeReadingRoles[role].typography;
    const allTypo = activeReadingRoles.all.typography;
    const value = typo[key];

    if (key === 'font_size_offset') {
        const fallback = isSubRole(role) && allTypo.font_size_offset !== null ? allTypo.font_size_offset : 0;
        if (input) input.value = String(value ?? fallback);
        if (readout) readout.textContent = formatSizeReadout(value, role);
        if (clearBtn) clearBtn.hidden = value === null;
        return;
    }

    if (key === 'line_height') {
        const inherited = isSubRole(role) ? allTypo.line_height : null;
        const fallback = inherited ?? TYPOGRAPHY_CONTROLS.line_height.fallbackSliderValue;
        if (input) input.value = String(value ?? fallback);
        if (readout) {
            if (value !== null) {
                readout.textContent = formatNumber(value, 2);
            } else if (inherited !== null) {
                readout.textContent = `${formatNumber(inherited, 2)} · ${tr('Follow All')}`;
            } else {
                readout.textContent = tr('Follow Theme');
            }
        }
        if (clearBtn) clearBtn.hidden = value === null;
        return;
    }

    if (key === 'para_spacing') {
        const inherited = isSubRole(role) ? allTypo.para_spacing : null;
        const fallback = inherited ?? TYPOGRAPHY_CONTROLS.para_spacing.fallbackSliderValue;
        if (input) input.value = String(value ?? fallback);
        if (readout) {
            if (value !== null) {
                readout.textContent = `${formatNumber(value, 1)}${TYPOGRAPHY_CONTROLS.para_spacing.unit}`;
            } else if (inherited !== null) {
                readout.textContent = `${formatNumber(inherited, 1)}${TYPOGRAPHY_CONTROLS.para_spacing.unit} · ${tr('Follow All')}`;
            } else {
                readout.textContent = tr('Follow Theme');
            }
        }
        if (clearBtn) clearBtn.hidden = value === null;
    }
}

function syncUserFontOptgroupInSelect(select, selectedPreset) {
    if (!select) return;
    let group = select.querySelector('optgroup[data-font-group="user-fonts"]');
    const validFonts = getUserFonts().filter((entry) => entry && entry.valid === true);
    const hasMissingSelected = isUserFontPresetId(selectedPreset)
        && !validFonts.some((entry) => `user-font:${entry.id}` === selectedPreset);

    if (validFonts.length === 0 && !hasMissingSelected) {
        if (group) group.remove();
        return;
    }

    if (!group) {
        group = document.createElement('optgroup');
        group.dataset.fontGroup = 'user-fonts';
        group.label = tr('Custom Fonts');
        group.setAttribute('data-i18n', '[label]Custom Fonts');
        const firstOptgroup = select.querySelector('optgroup');
        if (firstOptgroup) {
            select.insertBefore(group, firstOptgroup);
        } else {
            select.appendChild(group);
        }
    } else {
        group.label = tr('Custom Fonts');
    }

    group.replaceChildren();
    for (const entry of validFonts) {
        const option = document.createElement('option');
        option.value = `user-font:${entry.id}`;
        option.textContent = entry.name || entry.id;
        group.appendChild(option);
    }

    if (hasMissingSelected) {
        const missingId = extractUserFontId(selectedPreset);
        const existingBroken = getUserFontById(missingId);
        const option = document.createElement('option');
        option.value = selectedPreset;
        const labelBase = existingBroken?.name || missingId;
        option.textContent = `${labelBase} (${tr('Unavailable')})`;
        group.appendChild(option);
    }
}

function syncUserFontOptionsAndDom() {
    if (!activeThemeKey) return;
    applyUiFontDom(activeUiFont);
    applyAllReadingDom();

    if (typeof document !== 'undefined') {
        const uiSelect = /** @type {HTMLSelectElement|null} */ (document.getElementById(UI_FONT_SELECT_ID));
        if (uiSelect) {
            syncUserFontOptgroupInSelect(uiSelect, activeUiFont.preset);
            uiSelect.value = activeUiFont.preset;
        }
        updateCustomFontStatus(UI_FONT_STATUS_ID, activeUiFont.preset, activeUiFont.custom_family);
        syncActiveRoleControlsUi();
    }
    updateBadgeAndResetUi();
}

function syncActiveRoleControlsUi() {
    if (typeof document === 'undefined') return;
    const role = activeReadingRole;
    const roleState = activeReadingRoles[role];

    syncReadingFontSelectOptionsForRole(role);

    const readingSelect = /** @type {HTMLSelectElement|null} */ (document.getElementById(READING_FONT_SELECT_ID));
    const readingCustom = /** @type {HTMLInputElement|null} */ (document.getElementById(READING_FONT_CUSTOM_ID));
    if (readingSelect) {
        syncUserFontOptgroupInSelect(readingSelect, roleState.reading_font.preset);
        readingSelect.value = roleState.reading_font.preset;
    }
    if (readingCustom) {
        const isCustom = roleState.reading_font.preset === 'custom-local';
        readingCustom.hidden = !isCustom;
        readingCustom.value = isCustom ? roleState.reading_font.custom_family : '';
    }
    updateCustomFontStatus(READING_FONT_STATUS_ID, roleState.reading_font.preset, roleState.reading_font.custom_family);

    updateWeightButtonsUi(roleState.typography.font_weight);
    updateRangeControlUi('font_size_offset', role);
    updateRangeControlUi('line_height', role);
    updateRangeControlUi('para_spacing', role);
    updateRoleTabsUi();
}

function setActiveReadingRole(role) {
    if (!isValidReadingRole(role) || role === activeReadingRole) return;
    activeReadingRole = role;
    syncActiveRoleControlsUi();
}

function persistReadingRole(role) {
    if (!activeThemeKey) return;
    if (role === 'all') {
        patchOverrideCallback?.(activeThemeKey, {
            reading_font: serializeFontOverride(activeReadingRoles.all.reading_font, 'inherit'),
            typography: buildSparseTypographyPayload(activeReadingRoles.all.typography, { allowZeroSizeOffset: false }),
        });
    } else {
        patchOverrideCallback?.(activeThemeKey, {
            reading_roles: buildSparseReadingRolesPayload(activeReadingRoles),
        });
    }
    updateBadgeAndResetUi();
}

function persistTypographyForRole(role) {
    if (!activeThemeKey) return;
    if (role === 'all') {
        patchOverrideCallback?.(activeThemeKey, {
            typography: buildSparseTypographyPayload(activeReadingRoles.all.typography, { allowZeroSizeOffset: false }),
        });
    } else {
        patchOverrideCallback?.(activeThemeKey, {
            reading_roles: buildSparseReadingRolesPayload(activeReadingRoles),
        });
    }
    updateBadgeAndResetUi();
}

function setTypographyValue(key, rawValue, { persist = true, role = activeReadingRole } = {}) {
    const targetTypo = activeReadingRoles[role].typography;
    const allowZero = isSubRole(role);

    if (key === 'font_weight') {
        if (rawValue === null || rawValue === 'default') {
            targetTypo.font_weight = null;
        } else {
            const num = parseFiniteNumber(rawValue);
            const rounded = num !== null ? Math.round(num) : null;
            targetTypo.font_weight = rounded !== null && TYPOGRAPHY_CONTROLS.font_weight.options.includes(rounded)
                ? rounded
                : null;
        }
        applyRoleTypographyDom(role, targetTypo);
        if (role === activeReadingRole) {
            updateWeightButtonsUi(targetTypo.font_weight);
        }
        if (persist) persistTypographyForRole(role);
        else updateBadgeAndResetUi();
        return;
    }

    if (rawValue === null) {
        targetTypo[key] = null;
    } else {
        const num = parseFiniteNumber(rawValue);
        if (num === null) {
            targetTypo[key] = null;
        } else {
            const spec = TYPOGRAPHY_CONTROLS[key];
            const snapped = roundToStep(clamp(num, spec.min, spec.max), spec.min, spec.step);
            if (key === 'font_size_offset' && nearlyEqual(snapped, 0)) {
                targetTypo[key] = allowZero ? 0 : null;
            } else {
                targetTypo[key] = snapped;
            }
        }
    }

    applyRoleTypographyDom(role, targetTypo);
    if (role === activeReadingRole) {
        updateRangeControlUi(key, role);
    }
    if (persist) persistTypographyForRole(role);
    else updateBadgeAndResetUi();
}

function buildReadingPreviewCard() {
    const preview = document.createElement('div');
    preview.id = THEME_READING_PREVIEW_ID;
    preview.className = 'theme-reading-preview';
    preview.dataset.activeRole = activeReadingRole;
    preview.setAttribute('aria-label', tr('Reading Preview'));
    preview.setAttribute('data-i18n', '[aria-label]Reading Preview');

    const bindPreviewRoleSwitch = (el, role) => {
        el.setAttribute('role', 'button');
        el.setAttribute('tabindex', '0');
        el.addEventListener('click', () => setActiveReadingRole(role));
        el.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setActiveReadingRole(role);
            }
        });
    };

    // User sample message
    const userMsg = document.createElement('div');
    userMsg.className = 'theme-preview-msg';
    userMsg.dataset.previewRole = 'user';
    bindPreviewRoleSwitch(userMsg, 'user');

    const userLabel = document.createElement('div');
    userLabel.className = 'theme-preview-role-label';
    userLabel.setAttribute('data-i18n', 'User');
    userLabel.textContent = tr('User');

    const userText = document.createElement('div');
    userText.className = 'theme-preview-text';
    const userP = document.createElement('p');
    const userLineKey = 'reading_preview_user_line';
    userP.setAttribute('data-i18n', userLineKey);
    userP.textContent = tr('The evening breeze is getting chilly — put this coat on.', userLineKey);
    userText.appendChild(userP);
    userMsg.append(userLabel, userText);

    // Assistant sample message (2 paragraphs with narration, emphasis, and dialogue quote)
    const assistantMsg = document.createElement('div');
    assistantMsg.className = 'theme-preview-msg';
    assistantMsg.dataset.previewRole = 'assistant';
    bindPreviewRoleSwitch(assistantMsg, 'assistant');

    const assistantLabel = document.createElement('div');
    assistantLabel.className = 'theme-preview-role-label';
    assistantLabel.setAttribute('data-i18n', 'Assistant');
    assistantLabel.textContent = tr('Assistant');

    const assistantText = document.createElement('div');
    assistantText.className = 'theme-preview-text';

    const assistantP1 = document.createElement('p');
    const narrSpan = document.createElement('span');
    const narrKey = 'reading_preview_assistant_narration';
    narrSpan.setAttribute('data-i18n', narrKey);
    narrSpan.textContent = tr('She drapes the coat over her shoulders, ', narrKey);

    const emEl = document.createElement('em');
    const emKey = 'reading_preview_assistant_em';
    emEl.setAttribute('data-i18n', emKey);
    emEl.textContent = tr('her fingertips lightly brushing the collar.', emKey);

    const quoteEl = document.createElement('q');
    const quoteKey = 'reading_preview_assistant_quote';
    quoteEl.setAttribute('data-i18n', quoteKey);
    quoteEl.textContent = tr('Thank you — it is much warmer than I expected.', quoteKey);

    assistantP1.append(narrSpan, emEl, ' ', quoteEl);

    const assistantP2 = document.createElement('p');
    const p2Key = 'reading_preview_assistant_p2';
    assistantP2.setAttribute('data-i18n', p2Key);
    assistantP2.textContent = tr('Streetlamps soften into quiet halos along the stone lane as the two of you walk slowly home.', p2Key);

    assistantText.append(assistantP1, assistantP2);
    assistantMsg.append(assistantLabel, assistantText);

    preview.append(userMsg, assistantMsg);
    return preview;
}

function buildFontSelect(selectId, defaultPreset, defaultLabelKey) {
    const select = document.createElement('select');
    select.id = selectId;
    select.className = 'text_pole width100p margin0';

    const defaultOpt = document.createElement('option');
    defaultOpt.value = defaultPreset;
    defaultOpt.setAttribute('data-i18n', escapeI18nKey(defaultLabelKey));
    defaultOpt.textContent = tr(defaultLabelKey);
    select.appendChild(defaultOpt);

    const groups = [
        { key: 'system', labelKey: 'System Fonts' },
        { key: 'builtin', labelKey: 'Built-in Fonts' },
        { key: 'custom', labelKey: 'Custom Local Font' },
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

    return select;
}

function buildFontControlField({ labelKey, selectId, customId, statusId, defaultPreset, defaultLabelKey }) {
    const field = document.createElement('div');
    field.className = 'theme-appearance-field';

    const label = document.createElement('label');
    label.htmlFor = selectId;
    label.className = 'theme-appearance-label';
    label.setAttribute('data-i18n', escapeI18nKey(labelKey));
    label.textContent = tr(labelKey);

    const select = buildFontSelect(selectId, defaultPreset, defaultLabelKey);

    const customInput = document.createElement('input');
    customInput.type = 'text';
    customInput.id = customId;
    customInput.className = 'text_pole width100p margin0 theme-custom-font-input';
    customInput.autocomplete = 'off';
    customInput.spellcheck = false;
    customInput.hidden = true;
    customInput.placeholder = tr('e.g. LXGW WenKai, MiSans, Source Han Serif SC');
    customInput.setAttribute('data-i18n', '[placeholder]e.g. LXGW WenKai, MiSans, Source Han Serif SC');

    const status = document.createElement('div');
    status.id = statusId;
    status.className = 'theme-font-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.hidden = true;

    field.append(label, select, customInput, status);
    return field;
}

function handleWeightGroupKeyDown(event) {
    const group = event.currentTarget;
    const buttons = Array.from(group.querySelectorAll('.theme-weight-item'));
    if (buttons.length === 0) return;

    const currentIndex = buttons.indexOf(event.target.closest?.('.theme-weight-item'));
    if (currentIndex === -1) return;

    let nextIndex = -1;
    switch (event.key) {
        case 'ArrowRight':
        case 'ArrowDown':
            nextIndex = (currentIndex + 1) % buttons.length;
            break;
        case 'ArrowLeft':
        case 'ArrowUp':
            nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
            break;
        case 'Home':
            nextIndex = 0;
            break;
        case 'End':
            nextIndex = buttons.length - 1;
            break;
        default:
            return;
    }

    event.preventDefault();
    const target = buttons[nextIndex];
    const weightKey = target.dataset.weight;
    if (weightKey) {
        setTypographyValue('font_weight', weightKey === 'default' ? null : Number(weightKey), { persist: true });
        target.focus();
    }
}

function handleRoleTabsKeyDown(event) {
    const group = event.currentTarget;
    const tabs = Array.from(group.querySelectorAll('.theme-role-tab'));
    if (tabs.length === 0) return;

    const currentIndex = tabs.indexOf(event.target.closest?.('.theme-role-tab'));
    if (currentIndex === -1) return;

    let nextIndex = -1;
    switch (event.key) {
        case 'ArrowRight':
        case 'ArrowDown':
            nextIndex = (currentIndex + 1) % tabs.length;
            break;
        case 'ArrowLeft':
        case 'ArrowUp':
            nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
            break;
        case 'Home':
            nextIndex = 0;
            break;
        case 'End':
            nextIndex = tabs.length - 1;
            break;
        default:
            return;
    }

    event.preventDefault();
    const target = tabs[nextIndex];
    const role = target.dataset.readingRole;
    if (isValidReadingRole(role)) {
        setActiveReadingRole(role);
        target.focus();
    }
}

function handleFontSlotSelectChange(slot, selectEl, customInputEl) {
    const defaultPreset = slot === 'ui' ? 'theme' : 'inherit';
    const statusId = slot === 'ui' ? UI_FONT_STATUS_ID : READING_FONT_STATUS_ID;
    const role = activeReadingRole;
    const allowUiOptOut = slot === 'reading' && isSubRole(role);
    const rawValue = selectEl.value;
    const preset = (
        rawValue === defaultPreset
        || (allowUiOptOut && rawValue === 'ui')
        || isUserFontPresetId(rawValue)
        || FONT_PRESET_MAP.has(rawValue)
    ) ? rawValue : defaultPreset;
    const isCustom = preset === 'custom-local';
    customInputEl.hidden = !isCustom;

    const cleanCustom = isCustom ? sanitizeCustomFontName(customInputEl.value) : '';
    const nextConfig = { preset, custom_family: cleanCustom };

    if (slot === 'ui') {
        activeUiFont = nextConfig;
        applyUiFontDom(activeUiFont);
        onUiFontChangeCallback?.();
        if (activeThemeKey) {
            patchOverrideCallback?.(activeThemeKey, { ui_font: serializeFontOverride(activeUiFont, 'theme') });
        }
    } else {
        activeReadingRoles[role].reading_font = nextConfig;
        applyRoleReadingFontDom(role, nextConfig);
        if (activeThemeKey) {
            if (role === 'all') {
                patchOverrideCallback?.(activeThemeKey, {
                    reading_font: serializeFontOverride(nextConfig, 'inherit'),
                });
            } else {
                patchOverrideCallback?.(activeThemeKey, {
                    reading_roles: buildSparseReadingRolesPayload(activeReadingRoles),
                });
            }
        }
    }

    updateCustomFontStatus(statusId, preset, isCustom ? customInputEl.value : '');
    updateBadgeAndResetUi();
}

function commitCustomFontSlot(slot, selectEl, customInputEl) {
    if (selectEl.value !== 'custom-local') return;
    const statusId = slot === 'ui' ? UI_FONT_STATUS_ID : READING_FONT_STATUS_ID;
    const raw = customInputEl.value;
    const clean = sanitizeCustomFontName(raw);
    if (clean && raw.trim() !== clean) {
        customInputEl.value = clean;
    }

    const role = activeReadingRole;
    const prev = slot === 'ui' ? activeUiFont : activeReadingRoles[role].reading_font;
    const nextConfig = { preset: 'custom-local', custom_family: clean };
    const changed = prev.preset !== nextConfig.preset || prev.custom_family !== nextConfig.custom_family;

    if (slot === 'ui') {
        activeUiFont = nextConfig;
        if (changed) {
            applyUiFontDom(activeUiFont);
            onUiFontChangeCallback?.();
            if (activeThemeKey) {
                patchOverrideCallback?.(activeThemeKey, { ui_font: serializeFontOverride(activeUiFont, 'theme') });
            }
        }
    } else {
        activeReadingRoles[role].reading_font = nextConfig;
        if (changed) {
            applyRoleReadingFontDom(role, nextConfig);
            if (activeThemeKey) {
                if (role === 'all') {
                    patchOverrideCallback?.(activeThemeKey, {
                        reading_font: serializeFontOverride(nextConfig, 'inherit'),
                    });
                } else {
                    patchOverrideCallback?.(activeThemeKey, {
                        reading_roles: buildSparseReadingRolesPayload(activeReadingRoles),
                    });
                }
            }
        }
    }

    updateCustomFontStatus(statusId, 'custom-local', clean || raw);
    updateBadgeAndResetUi();
}

function ensurePanelRendered() {
    if (typeof document === 'undefined') return null;
    const panel = document.getElementById(THEME_APPEARANCE_PANEL_ID);
    if (!panel) return null;

    if (!panel.querySelector(`#${UI_FONT_SELECT_ID}`)) {
        panel.replaceChildren();

        // Top actions row with one-click full reset
        const topHeader = document.createElement('div');
        topHeader.className = 'theme-appearance-header';

        const fontsTitle = document.createElement('span');
        fontsTitle.className = 'theme-appearance-section-title';
        fontsTitle.setAttribute('data-i18n', 'Fonts');
        fontsTitle.textContent = tr('Fonts');

        const headerActions = document.createElement('div');
        headerActions.className = 'theme-appearance-header-actions';

        const manageFontsBtn = document.createElement('button');
        manageFontsBtn.type = 'button';
        manageFontsBtn.id = THEME_MANAGE_FONTS_BTN_ID;
        manageFontsBtn.className = 'menu_button menu_button_icon theme-manage-fonts-btn';
        manageFontsBtn.setAttribute('title', tr('Manage Fonts'));
        manageFontsBtn.setAttribute('aria-label', tr('Manage Fonts'));
        manageFontsBtn.setAttribute('data-i18n', '[title]Manage Fonts;[aria-label]Manage Fonts');

        const manageFontsIcon = document.createElement('i');
        manageFontsIcon.className = 'fa-solid fa-font';
        manageFontsIcon.setAttribute('aria-hidden', 'true');
        const manageFontsLabel = document.createElement('span');
        manageFontsLabel.setAttribute('data-i18n', 'Manage Fonts');
        manageFontsLabel.textContent = tr('Manage Fonts');
        manageFontsBtn.append(manageFontsIcon, manageFontsLabel);
        manageFontsBtn.addEventListener('click', (e) => {
            e.preventDefault();
            openFontManagerCallback?.();
        });

        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.id = THEME_APPEARANCE_RESET_BTN_ID;
        resetBtn.className = 'menu_button menu_button_icon theme-appearance-reset-btn';
        resetBtn.setAttribute('title', tr('Reset to theme defaults'));
        resetBtn.setAttribute('aria-label', tr('Reset to theme defaults'));
        resetBtn.setAttribute('data-i18n', '[title]Reset to theme defaults;[aria-label]Reset to theme defaults');

        const resetIcon = document.createElement('i');
        resetIcon.className = 'fa-solid fa-rotate-left';
        resetIcon.setAttribute('aria-hidden', 'true');
        resetBtn.appendChild(resetIcon);
        resetBtn.addEventListener('click', (e) => {
            e.preventDefault();
            resetThemeAppearance();
        });

        headerActions.append(manageFontsBtn, resetBtn);
        topHeader.append(fontsTitle, headerActions);

        // UI Font section
        const fontsSection = document.createElement('section');
        fontsSection.className = 'theme-appearance-section';
        fontsSection.append(
            topHeader,
            buildFontControlField({
                labelKey: 'Interface Font',
                selectId: UI_FONT_SELECT_ID,
                customId: UI_FONT_CUSTOM_ID,
                statusId: UI_FONT_STATUS_ID,
                defaultPreset: 'theme',
                defaultLabelKey: 'Follow Theme',
            }),
        );

        // Reading font & typography section (per-role tabs: All / Assistant / User)
        const typoSection = document.createElement('section');
        typoSection.className = 'theme-appearance-section';

        const typoHeader = document.createElement('div');
        typoHeader.className = 'theme-appearance-header';

        const typoTitle = document.createElement('span');
        typoTitle.className = 'theme-appearance-section-title';
        typoTitle.setAttribute('data-i18n', 'Reading Typography');
        typoTitle.textContent = tr('Reading Typography');

        const roleResetBtn = document.createElement('button');
        roleResetBtn.type = 'button';
        roleResetBtn.id = THEME_READING_ROLE_RESET_BTN_ID;
        roleResetBtn.className = 'menu_button menu_button_icon theme-appearance-reset-btn';
        roleResetBtn.setAttribute('title', tr('Reset current target'));
        roleResetBtn.setAttribute('aria-label', tr('Reset current target'));
        roleResetBtn.setAttribute('data-i18n', '[title]Reset current target;[aria-label]Reset current target');

        const roleResetIcon = document.createElement('i');
        roleResetIcon.className = 'fa-solid fa-rotate-left';
        roleResetIcon.setAttribute('aria-hidden', 'true');
        roleResetBtn.appendChild(roleResetIcon);
        roleResetBtn.addEventListener('click', (e) => {
            e.preventDefault();
            resetReadingRoleAppearance(activeReadingRole);
        });

        typoHeader.append(typoTitle, roleResetBtn);
        typoSection.appendChild(typoHeader);

        // Live dual-message reading preview card
        typoSection.appendChild(buildReadingPreviewCard());

        // Role tablist
        const roleTabs = document.createElement('div');
        roleTabs.className = 'theme-role-tabs';
        roleTabs.setAttribute('role', 'tablist');
        roleTabs.setAttribute('aria-label', tr('Reading target'));
        roleTabs.setAttribute('data-i18n', '[aria-label]Reading target');
        roleTabs.addEventListener('keydown', handleRoleTabsKeyDown);

        for (const role of READING_ROLES) {
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.className = 'theme-role-tab';
            tab.dataset.readingRole = role;
            tab.setAttribute('role', 'tab');
            tab.setAttribute('aria-selected', role === activeReadingRole ? 'true' : 'false');
            tab.setAttribute('tabindex', role === activeReadingRole ? '0' : '-1');

            const tabLabel = document.createElement('span');
            const labelKey = ROLE_TAB_LABELS[role];
            tabLabel.setAttribute('data-i18n', labelKey);
            tabLabel.textContent = tr(labelKey);

            const dot = document.createElement('span');
            dot.className = 'theme-role-tab-dot';
            dot.setAttribute('aria-hidden', 'true');
            dot.hidden = true;

            tab.append(tabLabel, dot);
            tab.addEventListener('click', () => setActiveReadingRole(role));
            roleTabs.appendChild(tab);
        }
        typoSection.appendChild(roleTabs);

        // Reading Font field inside role tabpanel
        typoSection.appendChild(
            buildFontControlField({
                labelKey: 'Reading Font',
                selectId: READING_FONT_SELECT_ID,
                customId: READING_FONT_CUSTOM_ID,
                statusId: READING_FONT_STATUS_ID,
                defaultPreset: 'inherit',
                defaultLabelKey: 'Follow UI Font',
            }),
        );

        // Font weight radiogroup
        const weightField = document.createElement('div');
        weightField.className = 'theme-typo-field';

        const weightHead = document.createElement('div');
        weightHead.className = 'theme-typo-field-head';

        const weightLabel = document.createElement('span');
        weightLabel.className = 'theme-typo-label';
        weightLabel.setAttribute('data-i18n', 'Font Weight');
        weightLabel.textContent = tr('Font Weight');
        weightHead.appendChild(weightLabel);

        const weightGroup = document.createElement('div');
        weightGroup.className = 'theme-weight-group';
        weightGroup.setAttribute('role', 'radiogroup');
        weightGroup.setAttribute('aria-label', tr('Font Weight'));
        const weightHint = 'Some fonts without a light weight will fall back to regular.';
        weightGroup.setAttribute('title', tr(weightHint));
        weightGroup.setAttribute('data-i18n', `[aria-label]Font Weight;[title]${escapeI18nKey(weightHint)}`);
        weightGroup.addEventListener('keydown', handleWeightGroupKeyDown);

        for (const weightOption of ['default', ...TYPOGRAPHY_CONTROLS.font_weight.options]) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'theme-weight-item';
            btn.dataset.weight = String(weightOption);
            btn.setAttribute('role', 'radio');
            btn.setAttribute('aria-checked', 'false');
            btn.setAttribute('tabindex', '-1');

            const meta = WEIGHT_LABELS[weightOption];
            const labelSpan = document.createElement('span');
            labelSpan.className = 'theme-weight-label';
            labelSpan.setAttribute('data-i18n', meta.i18nKey);
            labelSpan.textContent = tr(meta.text, meta.i18nKey);
            btn.appendChild(labelSpan);

            if (typeof weightOption === 'number') {
                const numSpan = document.createElement('span');
                numSpan.className = 'theme-weight-num';
                numSpan.textContent = String(weightOption);
                btn.appendChild(numSpan);
            }

            btn.addEventListener('click', () => {
                setTypographyValue('font_weight', weightOption === 'default' ? null : weightOption, { persist: true });
            });
            weightGroup.appendChild(btn);
        }

        weightField.append(weightHead, weightGroup);
        typoSection.appendChild(weightField);

        // Range controls
        const rangeDefs = [
            {
                key: 'font_size_offset',
                labelKey: 'Reading Font Size',
                titleKey: 'Follow UI Scale',
                inputId: 'theme_typo_font_size_offset',
            },
            {
                key: 'line_height',
                labelKey: 'Line Height',
                titleKey: null,
                inputId: 'theme_typo_line_height',
            },
            {
                key: 'para_spacing',
                labelKey: 'Paragraph Spacing',
                titleKey: null,
                inputId: 'theme_typo_para_spacing',
            },
        ];

        for (const def of rangeDefs) {
            const spec = TYPOGRAPHY_CONTROLS[def.key];
            const field = document.createElement('div');
            field.className = 'theme-typo-field';

            const head = document.createElement('div');
            head.className = 'theme-typo-field-head';

            const label = document.createElement('label');
            label.className = 'theme-typo-label';
            label.setAttribute('for', def.inputId);
            label.setAttribute('data-i18n', def.labelKey);
            label.textContent = tr(def.labelKey);

            const readoutGroup = document.createElement('div');
            readoutGroup.className = 'theme-typo-readout-group';

            const readout = document.createElement('span');
            readout.className = 'theme-typo-value';
            readout.dataset.typographyReadout = def.key;
            if (def.titleKey) {
                readout.setAttribute('title', tr(def.titleKey));
                readout.setAttribute('data-i18n', `[title]${escapeI18nKey(def.titleKey)}`);
            }

            const clearBtn = document.createElement('button');
            clearBtn.type = 'button';
            clearBtn.className = 'theme-typo-clear-btn';
            clearBtn.dataset.typographyClear = def.key;
            clearBtn.hidden = true;
            clearBtn.setAttribute('title', tr('Reset to theme defaults'));
            clearBtn.setAttribute('aria-label', tr('Reset to theme defaults'));
            clearBtn.setAttribute('data-i18n', '[title]Reset to theme defaults;[aria-label]Reset to theme defaults');
            const clearIcon = document.createElement('i');
            clearIcon.className = 'fa-solid fa-xmark';
            clearIcon.setAttribute('aria-hidden', 'true');
            clearBtn.appendChild(clearIcon);
            clearBtn.addEventListener('click', (e) => {
                e.preventDefault();
                setTypographyValue(def.key, null, { persist: true });
            });

            readoutGroup.append(readout, clearBtn);
            head.append(label, readoutGroup);

            const input = document.createElement('input');
            input.type = 'range';
            input.id = def.inputId;
            input.className = 'theme-typo-range';
            input.dataset.typographyKey = def.key;
            input.min = String(spec.min);
            input.max = String(spec.max);
            input.step = String(spec.step);

            input.addEventListener('input', () => {
                setTypographyValue(def.key, input.value, { persist: false });
            });
            input.addEventListener('change', () => {
                setTypographyValue(def.key, input.value, { persist: true });
            });

            field.append(head, input);
            typoSection.appendChild(field);
        }

        panel.append(fontsSection, typoSection);
    }

    if (!boundPanels.has(panel)) {
        const bindFontSlot = (slot, selectId, customId, statusId) => {
            const select = /** @type {HTMLSelectElement|null} */ (panel.querySelector(`#${selectId}`));
            const customInput = /** @type {HTMLInputElement|null} */ (panel.querySelector(`#${customId}`));
            if (!select || !customInput) return;

            select.addEventListener('change', () => handleFontSlotSelectChange(slot, select, customInput));
            customInput.addEventListener('input', () => {
                if (select.value === 'custom-local') {
                    updateCustomFontStatus(statusId, 'custom-local', customInput.value);
                }
            });
            customInput.addEventListener('change', () => commitCustomFontSlot(slot, select, customInput));
            customInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    commitCustomFontSlot(slot, select, customInput);
                }
            });
        };

        bindFontSlot('ui', UI_FONT_SELECT_ID, UI_FONT_CUSTOM_ID, UI_FONT_STATUS_ID);
        bindFontSlot('reading', READING_FONT_SELECT_ID, READING_FONT_CUSTOM_ID, READING_FONT_STATUS_ID);
        boundPanels.add(panel);
    }

    return panel;
}

/**
 * Configures callbacks for the theme appearance controller.
 * Passing `null` explicitly clears a previously registered callback; omitting a key preserves it.
 * @param {object} [options]
 * @param {((themeKey: string) => Record<string, any> | null | undefined) | null} [options.getOverride]
 * @param {((themeKey: string, patch: Record<string, any>) => void) | null} [options.patchOverride]
 * @param {(() => void) | null} [options.onUiFontChange]
 * @param {((text: string, key?: string | null) => string) | null} [options.translate]
 */
export function initThemeAppearance({
    getOverride,
    patchOverride,
    onUiFontChange,
    translate,
    openFontManager,
} = {}) {
    if (getOverride !== undefined) {
        getOverrideCallback = typeof getOverride === 'function' ? getOverride : null;
    }
    if (patchOverride !== undefined) {
        patchOverrideCallback = typeof patchOverride === 'function' ? patchOverride : null;
    }
    if (onUiFontChange !== undefined) {
        onUiFontChangeCallback = typeof onUiFontChange === 'function' ? onUiFontChange : null;
    }
    if (translate !== undefined) {
        translateCallback = typeof translate === 'function' ? translate : null;
    }
    if (openFontManager !== undefined) {
        openFontManagerCallback = typeof openFontManager === 'function' ? openFontManager : null;
    }
    onUserFontsChanged(syncUserFontOptionsAndDom);
}

/**
 * Synchronizes UI font, reading font, and per-role reading typography controls and DOM overrides
 * for the active theme. Clears previous theme injections before applying incoming overrides.
 * @param {string} themeKey Active theme override key.
 */
export function syncThemeAppearance(themeKey) {
    activeThemeKey = typeof themeKey === 'string' ? themeKey : '';
    activeReadingRole = 'all';
    clearAppearanceDom();

    const drawer = typeof document !== 'undefined' ? document.getElementById(THEME_APPEARANCE_DRAWER_ID) : null;
    const hasTheme = Boolean(activeThemeKey);

    if (!hasTheme) {
        activeUiFont = { preset: 'theme', custom_family: '' };
        activeReadingRoles = {
            all: createEmptyRoleState(),
            assistant: createEmptyRoleState(),
            user: createEmptyRoleState(),
        };
        if (drawer) drawer.hidden = true;
        updateBadgeAndResetUi();
        return;
    }

    ensurePanelRendered();
    if (drawer) drawer.hidden = false;

    const override = getOverrideCallback?.(activeThemeKey) || null;
    activeUiFont = normalizeFontOverride(override?.ui_font, 'theme');
    const subRoles = normalizeReadingRolesMap(override?.reading_roles);
    activeReadingRoles = {
        all: {
            reading_font: normalizeFontOverride(override?.reading_font, 'inherit'),
            typography: normalizeTypographyOverride(override?.typography, { allowZeroSizeOffset: false }),
        },
        assistant: subRoles.assistant,
        user: subRoles.user,
    };

    applyUiFontDom(activeUiFont);
    applyAllReadingDom();

    if (typeof document !== 'undefined') {
        const uiSelect = /** @type {HTMLSelectElement|null} */ (document.getElementById(UI_FONT_SELECT_ID));
        const uiCustom = /** @type {HTMLInputElement|null} */ (document.getElementById(UI_FONT_CUSTOM_ID));
        if (uiSelect) {
            syncUserFontOptgroupInSelect(uiSelect, activeUiFont.preset);
            uiSelect.value = activeUiFont.preset;
        }
        if (uiCustom) {
            const isCustom = activeUiFont.preset === 'custom-local';
            uiCustom.hidden = !isCustom;
            uiCustom.value = isCustom ? activeUiFont.custom_family : '';
        }
        updateCustomFontStatus(UI_FONT_STATUS_ID, activeUiFont.preset, activeUiFont.custom_family);

        syncActiveRoleControlsUi();
    }

    updateBadgeAndResetUi();
}

/**
 * Updates the active theme preference key tracked by the appearance controller without re-applying DOM styles.
 * Used when a same-name user/built-in theme collision resolves or is introduced while the built-in theme stays active.
 * @param {string} nextThemeKey New preference key for the currently active theme.
 * @returns {boolean} True if the tracked key was updated.
 */
export function rebindActiveThemeAppearanceKey(nextThemeKey) {
    if (!activeThemeKey || typeof nextThemeKey !== 'string' || !nextThemeKey) {
        return false;
    }
    if (activeThemeKey === nextThemeKey) {
        return false;
    }
    activeThemeKey = nextThemeKey;
    return true;
}

/**
 * Refreshes the computed px readout next to the Reading Font Size slider when `--fontScale` changes.
 */
export function refreshTypographySizeReadout() {
    if (!activeThemeKey) return;
    updateRangeControlUi('font_size_offset', activeReadingRole);
}

/**
 * Resets reading font and typography overrides for a single role (`all`, `assistant`, or `user`).
 * @param {'all'|'assistant'|'user'} [role]
 * @returns {boolean} True if reset was performed for an active theme.
 */
export function resetReadingRoleAppearance(role = activeReadingRole) {
    if (!activeThemeKey || !isValidReadingRole(role)) return false;
    activeReadingRoles[role] = createEmptyRoleState();
    applyRoleReadingFontDom(role, activeReadingRoles[role].reading_font);
    applyRoleTypographyDom(role, activeReadingRoles[role].typography);
    if (role === activeReadingRole || (role === 'all' && isSubRole(activeReadingRole))) {
        syncActiveRoleControlsUi();
    }
    persistReadingRole(role);
    return true;
}

/**
 * Resets all UI font, reading font, and per-role reading typography overrides for the active theme.
 * @returns {boolean} True if reset was performed for an active theme.
 */
export function resetThemeAppearance() {
    if (!activeThemeKey) return false;
    const hadUiFont = Boolean(resolveFontStack(activeUiFont, 'theme'));
    activeUiFont = { preset: 'theme', custom_family: '' };
    activeReadingRoles = {
        all: createEmptyRoleState(),
        assistant: createEmptyRoleState(),
        user: createEmptyRoleState(),
    };
    clearAppearanceDom();

    if (typeof document !== 'undefined') {
        const uiSelect = /** @type {HTMLSelectElement|null} */ (document.getElementById(UI_FONT_SELECT_ID));
        const uiCustom = /** @type {HTMLInputElement|null} */ (document.getElementById(UI_FONT_CUSTOM_ID));
        if (uiSelect) uiSelect.value = 'theme';
        if (uiCustom) {
            uiCustom.hidden = true;
            uiCustom.value = '';
        }
        updateCustomFontStatus(UI_FONT_STATUS_ID, 'theme', '');

        syncActiveRoleControlsUi();
    }

    patchOverrideCallback?.(activeThemeKey, {
        ui_font: null,
        reading_font: null,
        typography: null,
        reading_roles: null,
    });
    if (hadUiFont) {
        onUiFontChangeCallback?.();
    }
    updateBadgeAndResetUi();
    return true;
}

/**
 * Returns whether the specified theme (or active theme if omitted) has any active
 * UI font, reading font, or per-role reading typography override.
 * @param {string} [themeKey]
 * @returns {boolean}
 */
export function hasActiveAppearanceOverride(themeKey = activeThemeKey) {
    const key = typeof themeKey === 'string' ? themeKey : '';
    if (!key) return false;
    if (key === activeThemeKey) {
        return Boolean(
            serializeFontOverride(activeUiFont, 'theme')
            || hasRoleOverride('all', activeReadingRoles)
            || hasRoleOverride('assistant', activeReadingRoles)
            || hasRoleOverride('user', activeReadingRoles),
        );
    }
    const override = getOverrideCallback?.(key);
    if (!isPlainObject(override)) return false;
    const uiFont = normalizeFontOverride(override.ui_font, 'theme');
    const allFont = normalizeFontOverride(override.reading_font, 'inherit');
    const allTypo = normalizeTypographyOverride(override.typography, { allowZeroSizeOffset: false });
    const subRoles = normalizeReadingRolesMap(override.reading_roles);
    return Boolean(
        serializeFontOverride(uiFont, 'theme')
        || serializeFontOverride(allFont, 'inherit')
        || buildSparseTypographyPayload(allTypo, { allowZeroSizeOffset: false })
        || buildSparseRoleEntry(subRoles.assistant)
        || buildSparseRoleEntry(subRoles.user),
    );
}
