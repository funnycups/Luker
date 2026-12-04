/** DOM ID of the unified Reading & Appearance collapsible drawer. */
export const THEME_APPEARANCE_DRAWER_ID = 'theme-appearance-drawer';

/** DOM ID of the badge indicator on the Reading & Appearance drawer header. */
export const THEME_APPEARANCE_BADGE_ID = 'theme-appearance-badge';

/** DOM ID of the typography slot section inside #theme-appearance-panel. */
export const THEME_TYPOGRAPHY_SECTION_ID = 'theme-typography-section';

/** DOM ID of the reset button inside #theme-typography-section. */
export const THEME_TYPOGRAPHY_RESET_BTN_ID = 'theme-typography-reset-btn';

/** Class applied to documentElement while a theme with declarative typography is active. */
export const THEME_TYPOGRAPHY_ACTIVE_CLASS = 'theme-typography-active';

const CSS_VAR_PATTERN = /^--[A-Za-z0-9_-]+$/;
const SAFE_UNITS = new Set(['', 'px', 'em', 'rem']);
const FLOAT_EPSILON = 1e-6;

const DEFAULT_WEIGHT_LABELS = Object.freeze({
    300: { text: 'Light', i18nKey: 'font_weight_light' },
    400: { text: 'Regular', i18nKey: 'font_weight_regular' },
    500: { text: 'Medium', i18nKey: 'font_weight_medium' },
});

const STANDARD_TYPOGRAPHY_SHORTHAND = Object.freeze({
    font_size_offset: {
        css_var: '--luker-reading-size',
        mode: 'main_font_offset_px',
        default: 0,
        min: -3,
        max: 9,
        step: 0.5,
        clamp_min_px: 11,
        clamp_max_px: 28,
    },
    font_weight: {
        css_var: '--luker-reading-weight',
        default: 500,
        options: [300, 400, 500],
    },
    line_height: {
        css_var: '--luker-reading-line-height',
        default: 1.6,
        min: 1.2,
        max: 2.6,
        step: 0.05,
    },
    para_spacing: {
        css_var: '--luker-reading-para-spacing',
        unit: 'em',
        default: 0.7,
        min: 0.3,
        max: 2,
        step: 0.1,
    },
});

/** @type {Set<string>} */
const appliedCssVars = new Set();

let activeThemeKey = '';
/** @type {NormalizedTypographyConfig | null} */
let activeConfig = null;
/** @type {Record<string, number>} */
let activeValues = {};
let getOverrideCallback = null;
let patchOverrideCallback = null;
let onBadgeChangeCallback = null;
let translateCallback = null;
/** @type {WeakSet<Element>} */
let boundWeightGroups = new WeakSet();

/**
 * @typedef {object} FontSizeOffsetSpec
 * @property {string} css_var
 * @property {'main_font_offset_px'} mode
 * @property {number} default
 * @property {number} min
 * @property {number} max
 * @property {number} step
 * @property {number} clamp_min_px
 * @property {number} clamp_max_px
 */

/**
 * @typedef {object} FontWeightSpec
 * @property {string} css_var
 * @property {number} default
 * @property {number[]} options
 */

/**
 * @typedef {object} NumericRangeSpec
 * @property {string} css_var
 * @property {number} default
 * @property {number} min
 * @property {number} max
 * @property {number} step
 * @property {string} unit
 */

/**
 * @typedef {object} NormalizedTypographyConfig
 * @property {FontSizeOffsetSpec} [font_size_offset]
 * @property {FontWeightSpec} [font_weight]
 * @property {NumericRangeSpec} [line_height]
 * @property {NumericRangeSpec} [para_spacing]
 */

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSafeCssVar(name) {
    return typeof name === 'string' && CSS_VAR_PATTERN.test(name.trim());
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function roundToStep(value, min, step) {
    if (!Number.isFinite(step) || step <= 0) return value;
    const steps = Math.round((value - min) / step);
    const snapped = min + steps * step;
    return Number(snapped.toFixed(4));
}

function formatNumber(value, fixedDigits = null) {
    if (!Number.isFinite(value)) return '0';
    if (fixedDigits !== null) {
        return value.toFixed(fixedDigits);
    }
    return String(Number(value.toFixed(2)));
}

function nearlyEqual(a, b) {
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < FLOAT_EPSILON;
}

function escapeI18nKey(key) {
    return String(key).replace(/;/g, '\\;');
}

function translateText(text, key = null) {
    const fn = translateCallback || globalThis.__i18n?.translate;
    if (typeof fn === 'function') {
        const translated = key ? fn(text, key) : fn(text);
        if (translated) return translated;
    }
    return text;
}

function normalizeCssVar(rawVar, fallbackVar) {
    if (rawVar === undefined || rawVar === null || rawVar === '') {
        return fallbackVar;
    }
    if (!isSafeCssVar(rawVar)) {
        return null;
    }
    return rawVar.trim();
}

function normalizeFontSizeOffset(raw) {
    if (!isPlainObject(raw)) return null;
    const cssVar = normalizeCssVar(raw.css_var, STANDARD_TYPOGRAPHY_SHORTHAND.font_size_offset.css_var);
    if (!cssVar) return null;

    const min = Number.isFinite(Number(raw.min)) ? clamp(Number(raw.min), -10, 0) : -3;
    const max = Number.isFinite(Number(raw.max)) ? clamp(Number(raw.max), 1, 24) : 9;
    if (max <= min) return null;

    const rawStep = Number(raw.step);
    const step = Number.isFinite(rawStep) && rawStep > 0 && rawStep <= (max - min) ? rawStep : 0.5;
    const rawDefault = Number(raw.default);
    const def = Number.isFinite(rawDefault) ? roundToStep(clamp(rawDefault, min, max), min, step) : 0;

    const rawClampMin = Number(raw.clamp_min_px);
    const clampMinPx = Number.isFinite(rawClampMin) ? clamp(rawClampMin, 8, 24) : 11;
    const rawClampMax = Number(raw.clamp_max_px);
    const clampMaxPx = Number.isFinite(rawClampMax) ? clamp(rawClampMax, clampMinPx + 4, 48) : 28;

    return {
        css_var: cssVar,
        mode: 'main_font_offset_px',
        default: def,
        min,
        max,
        step,
        clamp_min_px: clampMinPx,
        clamp_max_px: clampMaxPx,
    };
}

function normalizeFontWeight(raw) {
    if (!isPlainObject(raw)) return null;
    const cssVar = normalizeCssVar(raw.css_var, STANDARD_TYPOGRAPHY_SHORTHAND.font_weight.css_var);
    if (!cssVar) return null;

    const rawOptions = Array.isArray(raw.options) ? raw.options : [300, 400, 500];
    /** @type {number[]} */
    const options = [];
    const seen = new Set();

    for (const item of rawOptions) {
        const candidate = isPlainObject(item) ? Number(item.value) : Number(item);
        if (!Number.isFinite(candidate)) continue;
        const rounded = Math.round(candidate);
        if (rounded < 100 || rounded > 900 || seen.has(rounded)) continue;
        seen.add(rounded);
        options.push(rounded);
    }

    if (options.length < 2) {
        return null;
    }

    const rawDefault = Math.round(Number(raw.default));
    const def = seen.has(rawDefault)
        ? rawDefault
        : (seen.has(400) ? 400 : options[0]);

    return {
        css_var: cssVar,
        default: def,
        options,
    };
}

function normalizeRangeControl(raw, defaults) {
    if (!isPlainObject(raw)) return null;
    const cssVar = normalizeCssVar(raw.css_var, defaults.css_var);
    if (!cssVar) return null;

    const unit = raw.unit === undefined ? defaults.unit : String(raw.unit).trim();
    if (!SAFE_UNITS.has(unit)) return null;

    const rawMin = Number(raw.min);
    const rawMax = Number(raw.max);
    const min = Number.isFinite(rawMin) ? clamp(rawMin, defaults.absMin, defaults.absMax) : defaults.min;
    const max = Number.isFinite(rawMax) ? clamp(rawMax, defaults.absMin, defaults.absMax) : defaults.max;
    if (max <= min) return null;

    const rawStep = Number(raw.step);
    const step = Number.isFinite(rawStep) && rawStep > 0 && rawStep <= (max - min) ? rawStep : defaults.step;
    const rawDefault = Number(raw.default);
    const def = Number.isFinite(rawDefault)
        ? roundToStep(clamp(rawDefault, min, max), min, step)
        : clamp(defaults.default, min, max);

    return {
        css_var: cssVar,
        default: def,
        min,
        max,
        step,
        unit,
    };
}

/**
 * Validates and normalizes a declarative theme `typography` specification.
 * Accepts either `true` (standard `--luker-reading-*` shorthand) or a structured object.
 * Returns `null` when absent or no valid control definitions remain.
 * @param {unknown} raw Raw `typography` field from a theme JSON object.
 * @returns {NormalizedTypographyConfig | null}
 */
export function normalizeThemeTypography(raw) {
    if (raw === true) {
        return normalizeThemeTypography(STANDARD_TYPOGRAPHY_SHORTHAND);
    }
    if (!isPlainObject(raw)) {
        return null;
    }

    /** @type {NormalizedTypographyConfig} */
    const normalized = {};

    if (raw.font_size_offset !== undefined) {
        const spec = normalizeFontSizeOffset(raw.font_size_offset);
        if (spec) normalized.font_size_offset = spec;
    }
    if (raw.font_weight !== undefined) {
        const spec = normalizeFontWeight(raw.font_weight);
        if (spec) normalized.font_weight = spec;
    }
    if (raw.line_height !== undefined) {
        const spec = normalizeRangeControl(raw.line_height, {
            css_var: STANDARD_TYPOGRAPHY_SHORTHAND.line_height.css_var,
            unit: '',
            default: 2.1,
            min: 1.3,
            max: 2.6,
            step: 0.05,
            absMin: 0.8,
            absMax: 4.0,
        });
        if (spec) normalized.line_height = spec;
    }
    if (raw.para_spacing !== undefined) {
        const spec = normalizeRangeControl(raw.para_spacing, {
            css_var: STANDARD_TYPOGRAPHY_SHORTHAND.para_spacing.css_var,
            unit: 'em',
            default: 1,
            min: 0.3,
            max: 2,
            step: 0.1,
            absMin: 0,
            absMax: 5,
        });
        if (spec) normalized.para_spacing = spec;
    }

    return Object.keys(normalized).length > 0 ? normalized : null;
}

function sanitizeControlValue(key, spec, rawValue) {
    if (rawValue === undefined || rawValue === null || rawValue === '') {
        return spec.default;
    }
    const num = Number(rawValue);
    if (!Number.isFinite(num)) {
        return spec.default;
    }
    if (key === 'font_weight') {
        const rounded = Math.round(num);
        return spec.options.includes(rounded) ? rounded : spec.default;
    }
    return roundToStep(clamp(num, spec.min, spec.max), spec.min, spec.step);
}

function clearAppliedCssVars() {
    if (typeof document !== 'undefined' && document.documentElement) {
        const root = document.documentElement;
        for (const varName of appliedCssVars) {
            root.style.removeProperty(varName);
        }
    }
    appliedCssVars.clear();
}

function formatCssValue(key, spec, value) {
    if (key === 'font_size_offset') {
        const sign = value >= 0 ? '+' : '-';
        const abs = formatNumber(Math.abs(value));
        return `clamp(${spec.clamp_min_px}px, calc(var(--mainFontSize) ${sign} ${abs}px), ${spec.clamp_max_px}px)`;
    }
    if (key === 'font_weight') {
        return String(Math.round(value));
    }
    if (key === 'line_height') {
        return formatNumber(value);
    }
    return `${formatNumber(value)}${spec.unit || ''}`;
}

function applyControlCssVar(key, spec, value) {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const root = document.documentElement;

    if (nearlyEqual(value, spec.default)) {
        root.style.removeProperty(spec.css_var);
        appliedCssVars.delete(spec.css_var);
        return;
    }

    const cssValue = formatCssValue(key, spec, value);
    root.style.setProperty(spec.css_var, cssValue);
    appliedCssVars.add(spec.css_var);
}

function applyAllActiveCssVars() {
    clearAppliedCssVars();
    if (!activeConfig) return;
    for (const [key, spec] of Object.entries(activeConfig)) {
        applyControlCssVar(key, spec, activeValues[key]);
    }
}

function getBaseMainFontSizePx() {
    if (typeof document === 'undefined' || !document.documentElement) return 15;
    const root = document.documentElement;

    const inlineScale = root.style.getPropertyValue('--fontScale').trim();
    if (inlineScale) {
        const scale = Number(inlineScale);
        if (Number.isFinite(scale) && scale > 0) {
            return Math.round(scale * 15 * 100) / 100;
        }
    }

    if (typeof getComputedStyle === 'function') {
        const cs = getComputedStyle(root);
        const computedScale = cs.getPropertyValue('--fontScale').trim();
        if (computedScale) {
            const scale = Number(computedScale);
            if (Number.isFinite(scale) && scale > 0) {
                return Math.round(scale * 15 * 100) / 100;
            }
        }
        const computedMainSize = cs.getPropertyValue('--mainFontSize').trim();
        const pxMatch = computedMainSize.match(/^([0-9]+(?:\.[0-9]+)?)px$/i);
        if (pxMatch) {
            const parsed = Number(pxMatch[1]);
            if (Number.isFinite(parsed) && parsed > 0) {
                return Math.round(parsed * 100) / 100;
            }
        }
    }

    return 15;
}

function formatSizeReadout(spec, offset) {
    const basePx = getBaseMainFontSizePx();
    const effectivePx = clamp(Math.round((basePx + offset) * 100) / 100, spec.clamp_min_px, spec.clamp_max_px);
    const roundedPx = Math.round((effectivePx + 1e-9) * 10) / 10;
    const pxLabel = `${roundedPx}px`;
    if (nearlyEqual(offset, 0)) {
        return `${pxLabel} · ${translateText('Default')}`;
    }
    const sign = offset > 0 ? '+' : '';
    return `${pxLabel} (${sign}${formatNumber(offset)})`;
}

function buildSparseTypographyPayload() {
    if (!activeConfig) return null;
    /** @type {Record<string, number>} */
    const sparse = {};
    for (const [key, spec] of Object.entries(activeConfig)) {
        const val = activeValues[key];
        if (!nearlyEqual(val, spec.default)) {
            sparse[key] = val;
        }
    }
    return Object.keys(sparse).length > 0 ? sparse : null;
}

function persistCurrentTypography() {
    if (!activeThemeKey || !activeConfig) return;
    const payload = buildSparseTypographyPayload();
    if (typeof patchOverrideCallback === 'function') {
        patchOverrideCallback(activeThemeKey, { typography: payload });
    }
    if (typeof onBadgeChangeCallback === 'function') {
        onBadgeChangeCallback();
    }
}

function updateResetButtonState() {
    if (typeof document === 'undefined') return;
    const btn = document.getElementById(THEME_TYPOGRAPHY_RESET_BTN_ID);
    if (!btn) return;
    const hasCustom = Boolean(buildSparseTypographyPayload());
    if ('disabled' in btn) {
        /** @type {HTMLButtonElement} */ (btn).disabled = !hasCustom;
    }
    btn.setAttribute('aria-disabled', String(!hasCustom));
}

function updateWeightSelection(weight) {
    if (typeof document === 'undefined') return;
    const section = document.getElementById(THEME_TYPOGRAPHY_SECTION_ID);
    if (!section) return;
    const buttons = Array.from(section.querySelectorAll('.theme-weight-item'));
    let matched = false;
    for (const btn of buttons) {
        const isSelected = Number(btn.dataset.weight) === weight;
        if (isSelected) matched = true;
        btn.classList.toggle('is-active', isSelected);
        btn.setAttribute('aria-checked', isSelected ? 'true' : 'false');
        btn.setAttribute('tabindex', isSelected ? '0' : '-1');
    }
    if (!matched && buttons.length > 0) {
        buttons[0].setAttribute('tabindex', '0');
    }
}

function updateRangeControlDom(key, spec, value) {
    if (typeof document === 'undefined') return;
    const section = document.getElementById(THEME_TYPOGRAPHY_SECTION_ID);
    if (!section) return;

    const input = /** @type {HTMLInputElement|null} */ (section.querySelector(`input[data-typography-key="${key}"]`));
    if (input) {
        input.value = String(value);
    }

    const readout = section.querySelector(`[data-typography-readout="${key}"]`);
    if (readout) {
        if (key === 'font_size_offset') {
            readout.textContent = formatSizeReadout(spec, value);
        } else if (key === 'line_height') {
            readout.textContent = formatNumber(value, 2);
        } else {
            readout.textContent = `${formatNumber(value, 1)}${spec.unit || ''}`;
        }
    }
}

function setControlValue(key, rawValue, { persist = true } = {}) {
    if (!activeConfig || !activeConfig[key]) return;
    const spec = activeConfig[key];
    const nextValue = sanitizeControlValue(key, spec, rawValue);
    activeValues[key] = nextValue;
    applyControlCssVar(key, spec, nextValue);

    if (key === 'font_weight') {
        updateWeightSelection(nextValue);
    } else {
        updateRangeControlDom(key, spec, nextValue);
    }
    updateResetButtonState();

    if (persist) {
        persistCurrentTypography();
    }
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
    const nextWeight = Number(target.dataset.weight);
    if (Number.isFinite(nextWeight)) {
        setControlValue('font_weight', nextWeight, { persist: true });
        target.focus();
    }
}

function renderTypographyControls(config) {
    if (typeof document === 'undefined') return;
    const section = document.getElementById(THEME_TYPOGRAPHY_SECTION_ID);
    if (!section) return;

    section.replaceChildren();

    const header = document.createElement('div');
    header.className = 'theme-typo-header';

    const title = document.createElement('span');
    title.className = 'theme-typo-title';
    title.setAttribute('data-i18n', 'Reading Typography');
    title.textContent = translateText('Reading Typography');

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.id = THEME_TYPOGRAPHY_RESET_BTN_ID;
    resetBtn.className = 'menu_button menu_button_icon theme-typo-reset-btn';
    resetBtn.setAttribute('title', translateText('Reset to theme defaults'));
    resetBtn.setAttribute('aria-label', translateText('Reset to theme defaults'));
    resetBtn.setAttribute('data-i18n', '[title]Reset to theme defaults;[aria-label]Reset to theme defaults');

    const resetIcon = document.createElement('i');
    resetIcon.className = 'fa-solid fa-rotate-left';
    resetIcon.setAttribute('aria-hidden', 'true');
    resetBtn.appendChild(resetIcon);
    resetBtn.addEventListener('click', (e) => {
        e.preventDefault();
        resetThemeTypography();
    });

    header.append(title, resetBtn);
    section.appendChild(header);

    if (config.font_weight) {
        const spec = config.font_weight;
        const field = document.createElement('div');
        field.className = 'theme-typo-field';

        const head = document.createElement('div');
        head.className = 'theme-typo-field-head';

        const label = document.createElement('span');
        label.className = 'theme-typo-label';
        label.setAttribute('data-i18n', 'Font Weight');
        label.textContent = translateText('Font Weight');

        head.appendChild(label);

        const group = document.createElement('div');
        group.className = 'theme-weight-group';
        group.setAttribute('role', 'radiogroup');
        group.setAttribute('aria-label', translateText('Font Weight'));
        const weightHint = 'Some fonts without a light weight will fall back to regular.';
        group.setAttribute('title', translateText(weightHint));
        group.setAttribute('data-i18n', `[aria-label]Font Weight;[title]${escapeI18nKey(weightHint)}`);

        if (!boundWeightGroups.has(group)) {
            group.addEventListener('keydown', handleWeightGroupKeyDown);
            boundWeightGroups.add(group);
        }

        for (const weight of spec.options) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'theme-weight-item';
            btn.dataset.weight = String(weight);
            btn.setAttribute('role', 'radio');
            btn.setAttribute('aria-checked', 'false');
            btn.setAttribute('tabindex', '-1');

            const weightMeta = DEFAULT_WEIGHT_LABELS[weight];
            const labelSpan = document.createElement('span');
            labelSpan.className = 'theme-weight-label';
            if (weightMeta) {
                labelSpan.setAttribute('data-i18n', weightMeta.i18nKey);
                labelSpan.textContent = translateText(weightMeta.text, weightMeta.i18nKey);
            } else {
                labelSpan.textContent = String(weight);
            }

            const numSpan = document.createElement('span');
            numSpan.className = 'theme-weight-num';
            numSpan.textContent = String(weight);

            btn.append(labelSpan, numSpan);
            btn.addEventListener('click', () => {
                setControlValue('font_weight', weight, { persist: true });
            });
            group.appendChild(btn);
        }

        field.append(head, group);
        section.appendChild(field);
    }

    const rangeDefinitions = [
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

    for (const def of rangeDefinitions) {
        const spec = config[def.key];
        if (!spec) continue;

        const field = document.createElement('div');
        field.className = 'theme-typo-field';

        const head = document.createElement('div');
        head.className = 'theme-typo-field-head';

        const label = document.createElement('label');
        label.className = 'theme-typo-label';
        label.setAttribute('for', def.inputId);
        label.setAttribute('data-i18n', def.labelKey);
        label.textContent = translateText(def.labelKey);

        const readout = document.createElement('span');
        readout.className = 'theme-typo-value';
        readout.dataset.typographyReadout = def.key;
        if (def.titleKey) {
            readout.setAttribute('title', translateText(def.titleKey));
            readout.setAttribute('data-i18n', `[title]${escapeI18nKey(def.titleKey)}`);
        }

        head.append(label, readout);

        const input = document.createElement('input');
        input.type = 'range';
        input.id = def.inputId;
        input.className = 'theme-typo-range';
        input.dataset.typographyKey = def.key;
        input.min = String(spec.min);
        input.max = String(spec.max);
        input.step = String(spec.step);
        input.value = String(activeValues[def.key]);

        input.addEventListener('input', () => {
            setControlValue(def.key, input.value, { persist: false });
        });
        input.addEventListener('change', () => {
            setControlValue(def.key, input.value, { persist: true });
        });

        field.append(head, input);
        section.appendChild(field);
    }

    if (config.font_weight) {
        updateWeightSelection(activeValues.font_weight);
    }
    for (const def of rangeDefinitions) {
        if (config[def.key]) {
            updateRangeControlDom(def.key, config[def.key], activeValues[def.key]);
        }
    }
    updateResetButtonState();
}

/**
 * Synchronizes the parent `#theme-appearance-drawer` visibility based on its `[data-appearance-slot]` children.
 * Hides the drawer only when every slot is hidden.
 * @returns {boolean} True if at least one appearance slot is visible.
 */
export function syncThemeAppearanceDrawerVisibility() {
    if (typeof document === 'undefined') return false;
    const drawer = document.getElementById(THEME_APPEARANCE_DRAWER_ID);
    if (!drawer) return false;
    const slots = Array.from(drawer.querySelectorAll('[data-appearance-slot]'));
    const hasVisibleSlot = slots.some((slot) => !(/** @type {HTMLElement} */ (slot)).hidden);
    drawer.hidden = !hasVisibleSlot;
    return hasVisibleSlot;
}

/**
 * Refreshes the computed `px` readout next to the Reading Font Size slider (call when `font_scale` changes).
 */
export function refreshTypographySizeReadout() {
    if (!activeConfig?.font_size_offset) return;
    updateRangeControlDom('font_size_offset', activeConfig.font_size_offset, activeValues.font_size_offset);
}

/**
 * Checks whether the given theme key currently has any non-default typography override.
 * @param {string} [themeKey] Theme key to inspect (defaults to active theme key).
 * @returns {boolean}
 */
export function hasActiveTypographyOverride(themeKey = activeThemeKey) {
    if (themeKey === activeThemeKey && activeConfig) {
        return Boolean(buildSparseTypographyPayload());
    }
    if (!themeKey || typeof getOverrideCallback !== 'function') {
        return false;
    }
    const saved = getOverrideCallback(themeKey)?.typography;
    return isPlainObject(saved) && Object.keys(saved).length > 0;
}

/**
 * Resets all active typography controls back to the active theme's declared defaults
 * and clears its sparse override entry.
 * @returns {boolean} True if reset was performed for an active typography-enabled theme.
 */
export function resetThemeTypography() {
    if (!activeConfig) return false;

    for (const [key, spec] of Object.entries(activeConfig)) {
        activeValues[key] = spec.default;
    }
    clearAppliedCssVars();

    if (activeConfig.font_weight) {
        updateWeightSelection(activeValues.font_weight);
    }
    for (const key of ['font_size_offset', 'line_height', 'para_spacing']) {
        if (activeConfig[key]) {
            updateRangeControlDom(key, activeConfig[key], activeValues[key]);
        }
    }
    updateResetButtonState();

    if (activeThemeKey && typeof patchOverrideCallback === 'function') {
        patchOverrideCallback(activeThemeKey, { typography: null });
    }
    if (typeof onBadgeChangeCallback === 'function') {
        onBadgeChangeCallback();
    }
    return true;
}

/**
 * Synchronizes declarative typography controls and `:root` inline CSS overrides for the active theme.
 * Always clears previously injected variables first so switching away leaves zero residue.
 * @param {string} themeKey Preference key of the active theme (theme name or `builtin:<name>`).
 * @param {unknown} rawTypography Optional `typography` declaration from the active theme document.
 * @returns {boolean} True if declarative typography is active for this theme.
 */
export function syncThemeTypography(themeKey, rawTypography) {
    clearAppliedCssVars();

    const nextConfig = normalizeThemeTypography(rawTypography);
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    const section = typeof document !== 'undefined' ? document.getElementById(THEME_TYPOGRAPHY_SECTION_ID) : null;

    if (!nextConfig) {
        activeThemeKey = '';
        activeConfig = null;
        activeValues = {};
        root?.classList.remove(THEME_TYPOGRAPHY_ACTIVE_CLASS);
        if (section) {
            section.replaceChildren();
            section.hidden = true;
        }
        syncThemeAppearanceDrawerVisibility();
        if (typeof onBadgeChangeCallback === 'function') {
            onBadgeChangeCallback();
        }
        return false;
    }

    activeThemeKey = String(themeKey || '');
    activeConfig = nextConfig;
    const saved = typeof getOverrideCallback === 'function' && activeThemeKey
        ? getOverrideCallback(activeThemeKey)?.typography
        : null;
    const savedMap = isPlainObject(saved) ? saved : {};

    activeValues = {};
    for (const [key, spec] of Object.entries(nextConfig)) {
        activeValues[key] = sanitizeControlValue(key, spec, savedMap[key]);
    }

    applyAllActiveCssVars();
    root?.classList.add(THEME_TYPOGRAPHY_ACTIVE_CLASS);

    if (section) {
        renderTypographyControls(nextConfig);
        section.hidden = false;
    }
    syncThemeAppearanceDrawerVisibility();
    if (typeof onBadgeChangeCallback === 'function') {
        onBadgeChangeCallback();
    }
    return true;
}

/**
 * Initializes the declarative typography controller with persistence and localization callbacks.
 * @param {object} [options]
 * @param {(themeKey: string) => Record<string, any>|null|undefined} [options.getOverride]
 * @param {(themeKey: string, patch: Record<string, any>) => void} [options.patchOverride]
 * @param {() => void} [options.onBadgeChange]
 * @param {(text: string, key?: string|null) => string} [options.translate]
 */
export function initThemeTypography({ getOverride, patchOverride, onBadgeChange, translate } = {}) {
    if (typeof getOverride === 'function') {
        getOverrideCallback = getOverride;
    }
    if (typeof patchOverride === 'function') {
        patchOverrideCallback = patchOverride;
    }
    if (typeof onBadgeChange === 'function') {
        onBadgeChangeCallback = onBadgeChange;
    }
    if (typeof translate === 'function') {
        translateCallback = translate;
    }
}

/**
 * Resets internal module state and clears any injected `:root` variables for unit test isolation.
 */
export function __resetThemeTypographyForTests() {
    clearAppliedCssVars();
    if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.classList.remove(THEME_TYPOGRAPHY_ACTIVE_CLASS);
    }
    activeThemeKey = '';
    activeConfig = null;
    activeValues = {};
    getOverrideCallback = null;
    patchOverrideCallback = null;
    onBadgeChangeCallback = null;
    translateCallback = null;
    boundWeightGroups = new WeakSet();
}
