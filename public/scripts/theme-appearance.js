/**
 * Per-theme UI font, reading font, and reading typography overrides.
 *
 * Persists sparsely under `power_user.theme_overrides[themeKey]` (`ui_font`,
 * `reading_font`, `typography`) via injected `getOverride` / `patchOverride`
 * callbacks. All defaults are zero-injection: when an option follows the active
 * theme, its corresponding root attribute and CSS variable are omitted entirely.
 */

export const THEME_APPEARANCE_DRAWER_ID = 'theme-appearance-drawer';
export const THEME_APPEARANCE_BADGE_ID = 'theme-appearance-badge';
export const THEME_APPEARANCE_PANEL_ID = 'theme-appearance-panel';
export const THEME_APPEARANCE_RESET_BTN_ID = 'theme-appearance-reset-btn';

const UI_FONT_SELECT_ID = 'theme_ui_font_preset';
const UI_FONT_CUSTOM_ID = 'theme_ui_font_custom';
const UI_FONT_STATUS_ID = 'theme_ui_font_status';
const READING_FONT_SELECT_ID = 'theme_reading_font_preset';
const READING_FONT_CUSTOM_ID = 'theme_reading_font_custom';
const READING_FONT_STATUS_ID = 'theme_reading_font_status';

const UI_FONT_ATTR = 'data-ui-font';
const READING_FONT_ATTR = 'data-reading-font';
const READING_SIZE_ATTR = 'data-reading-size';
const READING_WEIGHT_ATTR = 'data-reading-weight';
const READING_LINE_HEIGHT_ATTR = 'data-reading-line-height';
const READING_PARA_SPACING_ATTR = 'data-reading-para-spacing';

const UI_FONT_CSS_VAR = '--luker-ui-font';
const READING_FONT_CSS_VAR = '--luker-reading-font';
const READING_SIZE_CSS_VAR = '--luker-reading-size';
const READING_WEIGHT_CSS_VAR = '--luker-reading-weight';
const READING_LINE_HEIGHT_CSS_VAR = '--luker-reading-line-height';
const READING_PARA_SPACING_CSS_VAR = '--luker-reading-para-spacing';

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

let activeThemeKey = '';
/** @type {{ preset: string, custom_family: string }} */
let activeUiFont = { preset: 'theme', custom_family: '' };
/** @type {{ preset: string, custom_family: string }} */
let activeReadingFont = { preset: 'inherit', custom_family: '' };
/** @type {{ font_size_offset: number | null, font_weight: number | null, line_height: number | null, para_spacing: number | null }} */
let activeTypography = {
    font_size_offset: null,
    font_weight: null,
    line_height: null,
    para_spacing: null,
};

let getOverrideCallback = null;
let patchOverrideCallback = null;
let onUiFontChangeCallback = null;
let translateCallback = null;

/** @type {WeakSet<Element>} */
let boundPanels = new WeakSet();

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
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
 * @returns {{ preset: string, custom_family: string }}
 */
export function normalizeFontOverride(rawFont, defaultPreset = 'theme') {
    if (!isPlainObject(rawFont)) {
        return { preset: defaultPreset, custom_family: '' };
    }
    const rawPreset = typeof rawFont.preset === 'string' ? rawFont.preset.trim() : '';
    if (rawPreset === defaultPreset) {
        return { preset: defaultPreset, custom_family: '' };
    }
    if (!FONT_PRESET_MAP.has(rawPreset)) {
        return { preset: defaultPreset, custom_family: '' };
    }
    if (rawPreset === 'custom-local') {
        return { preset: 'custom-local', custom_family: sanitizeCustomFontName(rawFont.custom_family) };
    }
    return { preset: rawPreset, custom_family: '' };
}

function resolveFontStack(fontConfig, defaultPreset) {
    if (!fontConfig || fontConfig.preset === defaultPreset) {
        return null;
    }
    if (fontConfig.preset === 'custom-local') {
        const clean = sanitizeCustomFontName(fontConfig.custom_family);
        return clean ? buildCustomFontStack(clean) : null;
    }
    return FONT_PRESET_MAP.get(fontConfig.preset)?.stack || null;
}

function serializeFontOverride(fontConfig, defaultPreset) {
    if (!fontConfig || fontConfig.preset === defaultPreset) {
        return null;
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
 * @param {unknown} raw
 * @returns {{ font_size_offset: number | null, font_weight: number | null, line_height: number | null, para_spacing: number | null }}
 */
export function normalizeTypographyOverride(raw) {
    const out = {
        font_size_offset: null,
        font_weight: null,
        line_height: null,
        para_spacing: null,
    };
    if (!isPlainObject(raw)) {
        return out;
    }

    const sizeNum = parseFiniteNumber(raw.font_size_offset);
    if (sizeNum !== null) {
        const spec = TYPOGRAPHY_CONTROLS.font_size_offset;
        const snapped = roundToStep(clamp(sizeNum, spec.min, spec.max), spec.min, spec.step);
        out.font_size_offset = nearlyEqual(snapped, 0) ? null : snapped;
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

function buildSparseTypographyPayload(values = activeTypography) {
    /** @type {Record<string, number>} */
    const sparse = {};
    if (values.font_size_offset !== null && !nearlyEqual(values.font_size_offset, 0)) {
        sparse.font_size_offset = values.font_size_offset;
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

function clearAppearanceDom() {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const root = document.documentElement;
    root.removeAttribute(UI_FONT_ATTR);
    root.removeAttribute(READING_FONT_ATTR);
    root.removeAttribute(READING_SIZE_ATTR);
    root.removeAttribute(READING_WEIGHT_ATTR);
    root.removeAttribute(READING_LINE_HEIGHT_ATTR);
    root.removeAttribute(READING_PARA_SPACING_ATTR);
    root.style.removeProperty(UI_FONT_CSS_VAR);
    root.style.removeProperty(READING_FONT_CSS_VAR);
    root.style.removeProperty(READING_SIZE_CSS_VAR);
    root.style.removeProperty(READING_WEIGHT_CSS_VAR);
    root.style.removeProperty(READING_LINE_HEIGHT_CSS_VAR);
    root.style.removeProperty(READING_PARA_SPACING_CSS_VAR);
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

function applyReadingFontDom(fontConfig) {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const root = document.documentElement;
    const stack = resolveFontStack(fontConfig, 'inherit');
    if (stack) {
        root.style.setProperty(READING_FONT_CSS_VAR, stack);
        root.setAttribute(READING_FONT_ATTR, 'custom');
    } else {
        root.removeAttribute(READING_FONT_ATTR);
        root.style.removeProperty(READING_FONT_CSS_VAR);
    }
}

function applyTypographyDom(values = activeTypography) {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const root = document.documentElement;

    if (values.font_size_offset !== null && !nearlyEqual(values.font_size_offset, 0)) {
        const spec = TYPOGRAPHY_CONTROLS.font_size_offset;
        const sign = values.font_size_offset > 0 ? '+' : '-';
        const abs = formatNumber(Math.abs(values.font_size_offset));
        root.style.setProperty(
            READING_SIZE_CSS_VAR,
            `clamp(${spec.clampMinPx}px, calc(var(--mainFontSize) ${sign} ${abs}px), ${spec.clampMaxPx}px)`,
        );
        root.setAttribute(READING_SIZE_ATTR, 'custom');
    } else {
        root.removeAttribute(READING_SIZE_ATTR);
        root.style.removeProperty(READING_SIZE_CSS_VAR);
    }

    if (values.font_weight !== null) {
        root.style.setProperty(READING_WEIGHT_CSS_VAR, String(values.font_weight));
        root.setAttribute(READING_WEIGHT_ATTR, 'custom');
    } else {
        root.removeAttribute(READING_WEIGHT_ATTR);
        root.style.removeProperty(READING_WEIGHT_CSS_VAR);
    }

    if (values.line_height !== null) {
        root.style.setProperty(READING_LINE_HEIGHT_CSS_VAR, formatNumber(values.line_height));
        root.setAttribute(READING_LINE_HEIGHT_ATTR, 'custom');
    } else {
        root.removeAttribute(READING_LINE_HEIGHT_ATTR);
        root.style.removeProperty(READING_LINE_HEIGHT_CSS_VAR);
    }

    if (values.para_spacing !== null) {
        root.style.setProperty(
            READING_PARA_SPACING_CSS_VAR,
            `${formatNumber(values.para_spacing)}${TYPOGRAPHY_CONTROLS.para_spacing.unit}`,
        );
        root.setAttribute(READING_PARA_SPACING_ATTR, 'custom');
    } else {
        root.removeAttribute(READING_PARA_SPACING_ATTR);
        root.style.removeProperty(READING_PARA_SPACING_CSS_VAR);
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

function formatSizeReadout(offset) {
    const basePx = getBaseMainFontSizePx();
    if (offset === null || nearlyEqual(offset, 0)) {
        const roundedBase = Math.round((basePx + 1e-9) * 10) / 10;
        return `${roundedBase}px · ${tr('Follow Theme')}`;
    }
    const spec = TYPOGRAPHY_CONTROLS.font_size_offset;
    const effectivePx = clamp(Math.round((basePx + offset) * 100) / 100, spec.clampMinPx, spec.clampMaxPx);
    const roundedPx = Math.round((effectivePx + 1e-9) * 10) / 10;
    const sign = offset > 0 ? '+' : '';
    return `${roundedPx}px (${sign}${formatNumber(offset)})`;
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
}

function updateCustomFontStatus(statusId, presetId, rawInput) {
    if (typeof document === 'undefined') return;
    const statusEl = document.getElementById(statusId);
    if (!statusEl) return;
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

function updateRangeControlUi(key) {
    if (typeof document === 'undefined') return;
    const panel = document.getElementById(THEME_APPEARANCE_PANEL_ID);
    if (!panel) return;
    const input = /** @type {HTMLInputElement|null} */ (panel.querySelector(`input[data-typography-key="${key}"]`));
    const readout = panel.querySelector(`[data-typography-readout="${key}"]`);
    const clearBtn = /** @type {HTMLButtonElement|null} */ (panel.querySelector(`button[data-typography-clear="${key}"]`));
    const value = activeTypography[key];

    if (key === 'font_size_offset') {
        if (input) input.value = String(value ?? 0);
        if (readout) readout.textContent = formatSizeReadout(value);
        if (clearBtn) clearBtn.hidden = value === null;
        return;
    }

    if (key === 'line_height') {
        if (input) input.value = String(value ?? TYPOGRAPHY_CONTROLS.line_height.fallbackSliderValue);
        if (readout) readout.textContent = value === null ? tr('Follow Theme') : formatNumber(value, 2);
        if (clearBtn) clearBtn.hidden = value === null;
        return;
    }

    if (key === 'para_spacing') {
        if (input) input.value = String(value ?? TYPOGRAPHY_CONTROLS.para_spacing.fallbackSliderValue);
        if (readout) readout.textContent = value === null
            ? tr('Follow Theme')
            : `${formatNumber(value, 1)}${TYPOGRAPHY_CONTROLS.para_spacing.unit}`;
        if (clearBtn) clearBtn.hidden = value === null;
    }
}

function persistTypography() {
    if (!activeThemeKey) return;
    patchOverrideCallback?.(activeThemeKey, { typography: buildSparseTypographyPayload() });
    updateBadgeAndResetUi();
}

function setTypographyValue(key, rawValue, { persist = true } = {}) {
    if (key === 'font_weight') {
        if (rawValue === null || rawValue === 'default') {
            activeTypography.font_weight = null;
        } else {
            const num = parseFiniteNumber(rawValue);
            const rounded = num !== null ? Math.round(num) : null;
            activeTypography.font_weight = rounded !== null && TYPOGRAPHY_CONTROLS.font_weight.options.includes(rounded)
                ? rounded
                : null;
        }
        applyTypographyDom();
        updateWeightButtonsUi(activeTypography.font_weight);
        if (persist) persistTypography();
        else updateBadgeAndResetUi();
        return;
    }

    if (rawValue === null) {
        activeTypography[key] = null;
    } else {
        const num = parseFiniteNumber(rawValue);
        if (num === null) {
            activeTypography[key] = null;
        } else {
            const spec = TYPOGRAPHY_CONTROLS[key];
            const snapped = roundToStep(clamp(num, spec.min, spec.max), spec.min, spec.step);
            activeTypography[key] = (key === 'font_size_offset' && nearlyEqual(snapped, 0)) ? null : snapped;
        }
    }

    applyTypographyDom();
    updateRangeControlUi(key);
    if (persist) persistTypography();
    else updateBadgeAndResetUi();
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

function handleFontSlotSelectChange(slot, selectEl, customInputEl) {
    const defaultPreset = slot === 'ui' ? 'theme' : 'inherit';
    const statusId = slot === 'ui' ? UI_FONT_STATUS_ID : READING_FONT_STATUS_ID;
    const rawValue = selectEl.value;
    const preset = (rawValue === defaultPreset || FONT_PRESET_MAP.has(rawValue)) ? rawValue : defaultPreset;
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
        activeReadingFont = nextConfig;
        applyReadingFontDom(activeReadingFont);
        if (activeThemeKey) {
            patchOverrideCallback?.(activeThemeKey, { reading_font: serializeFontOverride(activeReadingFont, 'inherit') });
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

    const prev = slot === 'ui' ? activeUiFont : activeReadingFont;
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
        activeReadingFont = nextConfig;
        if (changed) {
            applyReadingFontDom(activeReadingFont);
            if (activeThemeKey) {
                patchOverrideCallback?.(activeThemeKey, { reading_font: serializeFontOverride(activeReadingFont, 'inherit') });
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

        // Top actions row with one-click reset
        const topHeader = document.createElement('div');
        topHeader.className = 'theme-appearance-header';

        const fontsTitle = document.createElement('span');
        fontsTitle.className = 'theme-appearance-section-title';
        fontsTitle.setAttribute('data-i18n', 'Fonts');
        fontsTitle.textContent = tr('Fonts');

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

        topHeader.append(fontsTitle, resetBtn);

        // Fonts section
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
            buildFontControlField({
                labelKey: 'Reading Font',
                selectId: READING_FONT_SELECT_ID,
                customId: READING_FONT_CUSTOM_ID,
                statusId: READING_FONT_STATUS_ID,
                defaultPreset: 'inherit',
                defaultLabelKey: 'Follow UI Font',
            }),
        );

        // Reading typography section
        const typoSection = document.createElement('section');
        typoSection.className = 'theme-appearance-section';

        const typoTitle = document.createElement('span');
        typoTitle.className = 'theme-appearance-section-title';
        typoTitle.setAttribute('data-i18n', 'Reading Typography');
        typoTitle.textContent = tr('Reading Typography');
        typoSection.appendChild(typoTitle);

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
 * @param {object} [options]
 * @param {(themeKey: string) => Record<string, any> | null | undefined} [options.getOverride]
 * @param {(themeKey: string, patch: Record<string, any>) => void} [options.patchOverride]
 * @param {() => void} [options.onUiFontChange]
 * @param {(text: string, key?: string | null) => string} [options.translate]
 */
export function initThemeAppearance({
    getOverride,
    patchOverride,
    onUiFontChange,
    translate,
} = {}) {
    if (typeof getOverride === 'function') getOverrideCallback = getOverride;
    if (typeof patchOverride === 'function') patchOverrideCallback = patchOverride;
    if (typeof onUiFontChange === 'function') onUiFontChangeCallback = onUiFontChange;
    if (typeof translate === 'function') translateCallback = translate;
}

/**
 * Synchronizes UI font, reading font, and reading typography controls and DOM overrides
 * for the active theme. Clears previous theme injections before applying incoming overrides.
 * @param {string} themeKey Active theme override key.
 */
export function syncThemeAppearance(themeKey) {
    activeThemeKey = typeof themeKey === 'string' ? themeKey : '';
    clearAppearanceDom();

    const drawer = typeof document !== 'undefined' ? document.getElementById(THEME_APPEARANCE_DRAWER_ID) : null;
    const hasTheme = Boolean(activeThemeKey);

    if (!hasTheme) {
        activeUiFont = { preset: 'theme', custom_family: '' };
        activeReadingFont = { preset: 'inherit', custom_family: '' };
        activeTypography = normalizeTypographyOverride(null);
        if (drawer) drawer.hidden = true;
        updateBadgeAndResetUi();
        return;
    }

    ensurePanelRendered();
    if (drawer) drawer.hidden = false;

    const override = getOverrideCallback?.(activeThemeKey) || null;
    activeUiFont = normalizeFontOverride(override?.ui_font, 'theme');
    activeReadingFont = normalizeFontOverride(override?.reading_font, 'inherit');
    activeTypography = normalizeTypographyOverride(override?.typography);

    applyUiFontDom(activeUiFont);
    applyReadingFontDom(activeReadingFont);
    applyTypographyDom(activeTypography);

    if (typeof document !== 'undefined') {
        const uiSelect = /** @type {HTMLSelectElement|null} */ (document.getElementById(UI_FONT_SELECT_ID));
        const uiCustom = /** @type {HTMLInputElement|null} */ (document.getElementById(UI_FONT_CUSTOM_ID));
        if (uiSelect) uiSelect.value = activeUiFont.preset;
        if (uiCustom) {
            const isCustom = activeUiFont.preset === 'custom-local';
            uiCustom.hidden = !isCustom;
            uiCustom.value = isCustom ? activeUiFont.custom_family : '';
        }
        updateCustomFontStatus(UI_FONT_STATUS_ID, activeUiFont.preset, activeUiFont.custom_family);

        const readingSelect = /** @type {HTMLSelectElement|null} */ (document.getElementById(READING_FONT_SELECT_ID));
        const readingCustom = /** @type {HTMLInputElement|null} */ (document.getElementById(READING_FONT_CUSTOM_ID));
        if (readingSelect) readingSelect.value = activeReadingFont.preset;
        if (readingCustom) {
            const isCustom = activeReadingFont.preset === 'custom-local';
            readingCustom.hidden = !isCustom;
            readingCustom.value = isCustom ? activeReadingFont.custom_family : '';
        }
        updateCustomFontStatus(READING_FONT_STATUS_ID, activeReadingFont.preset, activeReadingFont.custom_family);

        updateWeightButtonsUi(activeTypography.font_weight);
        updateRangeControlUi('font_size_offset');
        updateRangeControlUi('line_height');
        updateRangeControlUi('para_spacing');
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
    updateRangeControlUi('font_size_offset');
}

/**
 * Resets all UI font, reading font, and reading typography overrides for the active theme.
 * @returns {boolean} True if reset was performed for an active theme.
 */
export function resetThemeAppearance() {
    if (!activeThemeKey) return false;
    const hadUiFont = Boolean(resolveFontStack(activeUiFont, 'theme'));
    activeUiFont = { preset: 'theme', custom_family: '' };
    activeReadingFont = { preset: 'inherit', custom_family: '' };
    activeTypography = normalizeTypographyOverride(null);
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

        const readingSelect = /** @type {HTMLSelectElement|null} */ (document.getElementById(READING_FONT_SELECT_ID));
        const readingCustom = /** @type {HTMLInputElement|null} */ (document.getElementById(READING_FONT_CUSTOM_ID));
        if (readingSelect) readingSelect.value = 'inherit';
        if (readingCustom) {
            readingCustom.hidden = true;
            readingCustom.value = '';
        }
        updateCustomFontStatus(READING_FONT_STATUS_ID, 'inherit', '');

        updateWeightButtonsUi(null);
        updateRangeControlUi('font_size_offset');
        updateRangeControlUi('line_height');
        updateRangeControlUi('para_spacing');
    }

    patchOverrideCallback?.(activeThemeKey, {
        ui_font: null,
        reading_font: null,
        typography: null,
    });
    if (hadUiFont) {
        onUiFontChangeCallback?.();
    }
    updateBadgeAndResetUi();
    return true;
}

/**
 * Returns whether the specified theme (or active theme if omitted) has any active
 * UI font, reading font, or reading typography override.
 * @param {string} [themeKey]
 * @returns {boolean}
 */
export function hasActiveAppearanceOverride(themeKey = activeThemeKey) {
    const key = typeof themeKey === 'string' ? themeKey : '';
    if (!key) return false;
    if (key === activeThemeKey) {
        return Boolean(
            serializeFontOverride(activeUiFont, 'theme')
            || serializeFontOverride(activeReadingFont, 'inherit')
            || buildSparseTypographyPayload(activeTypography),
        );
    }
    const override = getOverrideCallback?.(key);
    if (!isPlainObject(override)) return false;
    const uiFont = normalizeFontOverride(override.ui_font, 'theme');
    const readingFont = normalizeFontOverride(override.reading_font, 'inherit');
    const typo = normalizeTypographyOverride(override.typography);
    return Boolean(
        serializeFontOverride(uiFont, 'theme')
        || serializeFontOverride(readingFont, 'inherit')
        || buildSparseTypographyPayload(typo),
    );
}

/**
 * Resets internal module state and clears injected root attributes/variables for tests.
 */
export function __resetThemeAppearanceForTests() {
    clearAppearanceDom();
    activeThemeKey = '';
    activeUiFont = { preset: 'theme', custom_family: '' };
    activeReadingFont = { preset: 'inherit', custom_family: '' };
    activeTypography = normalizeTypographyOverride(null);
    getOverrideCallback = null;
    patchOverrideCallback = null;
    onUiFontChangeCallback = null;
    translateCallback = null;
    boundPanels = new WeakSet();
}
