import { buildScopedI18n } from './lib/scoped-i18n.js';
import { resolvePublicAssetUrl } from './util/asset-url.js';
import { registerLensSharedLocaleData } from './lens-shared/locale-data.js';
import { registerRunPanelLocaleData } from './run-panel/locale-data.js';

const storageKey = 'language';
const overrideLanguage = typeof localStorage !== 'undefined' ? localStorage.getItem(storageKey) : null;
const navigatorLanguage = typeof navigator !== 'undefined' ? (navigator.language || navigator.userLanguage) : '';
const localeFile = String(overrideLanguage || navigatorLanguage || 'en').toLowerCase();
const localeFallbacks = {
    'zh-cn': ['zh-tw'],
    'zh-tw': ['zh-cn'],
};
var langs;
// Don't change to let/const! It will break module loading.
// eslint-disable-next-line prefer-const
var localeData;

/** @type {Set<string>|null} Array of translations keys if they should be tracked - if not tracked then null */
let trackMissingDynamicTranslate = null;

export const getCurrentLocale = () => localeFile;

/**
 * Adds additional localization data to the current locale file.
 * @param {string} localeId Locale ID (e.g. 'fr-fr' or 'zh-cn')
 * @param {Record<string, string>} data Localization data to add
 */
export function addLocaleData(localeId, data) {
    if (!localeData) {
        console.warn('Localization data not loaded yet. Additional data will not be added.');
        return;
    }

    const localeLoadOrder = getLocaleLoadOrder(localeFile);

    if (!localeLoadOrder.includes(localeId)) {
        console.debug('Ignoring addLocaleData call for different locale', localeId);
        return;
    }

    const isPrimaryLocale = localeId === localeFile;

    for (const [key, value] of Object.entries(data)) {
        if (isPrimaryLocale || !Object.hasOwn(localeData, key)) {
            localeData[key] = value;
        }
    }
}

/**
 * Gets the locale load order for the given language.
 * Fallback locales are loaded first and the requested locale is loaded last.
 * @param {string} language Language code
 * @returns {string[]} Locale IDs to load in order
 */
function getLocaleLoadOrder(language) {
    return [...new Set([...(localeFallbacks[language] || []), language])];
}

/**
 * An observer that will check if any new i18n elements are added to the document.
 * Created lazily in initLocales() so pure translator imports stay DOM-free.
 * @type {MutationObserver|null}
 */
let observer = null;

function hasAncestorInSet(el, roots) {
    let parent = el.parentElement;
    while (parent) {
        if (roots.has(parent)) {
            return true;
        }
        parent = parent.parentElement;
    }
    return false;
}

function ensureObserver() {
    if (!observer && typeof MutationObserver !== 'undefined') {
        observer = new MutationObserver(mutations => {
            /** @type {Set<Element>} */
            const addedRoots = new Set();
            /** @type {Set<Element>} */
            const attrTargets = new Set();

            for (let i = 0; i < mutations.length; i += 1) {
                const mutation = mutations[i];
                if (mutation.type === 'childList') {
                    for (const node of mutation.addedNodes) {
                        if (node.nodeType === Node.ELEMENT_NODE && node instanceof Element && node.isConnected) {
                            addedRoots.add(node);
                        }
                    }
                } else if (mutation.attributeName === 'data-i18n' && mutation.target instanceof Element && mutation.target.isConnected) {
                    attrTargets.add(mutation.target);
                }
            }

            if (addedRoots.size > 1) {
                for (const root of Array.from(addedRoots)) {
                    if (hasAncestorInSet(root, addedRoots)) {
                        addedRoots.delete(root);
                    }
                }
            }

            for (const root of addedRoots) {
                if (root.hasAttribute('data-i18n')) {
                    translateElement(root);
                }
                if (root.childElementCount > 0) {
                    root.querySelectorAll('[data-i18n]').forEach(element => {
                        translateElement(element);
                    });
                }
            }

            for (const target of attrTargets) {
                if (addedRoots.size > 0 && (addedRoots.has(target) || hasAncestorInSet(target, addedRoots))) {
                    continue;
                }
                if (target.hasAttribute('data-i18n')) {
                    translateElement(target);
                }
            }
        });
    }
    return observer;
}

/**
 * Translates a template string with named arguments
 *
 * Uses the template literal with all values replaced by index placeholder for translation key.
 *
 * @example
 * ```js
 * toastr.warning(t`Tag ${tagName} not found.`);
 * ```
 * Should be translated in the translation files as:
 * ```
 * Tag ${0} not found. -> Tag ${0} nicht gefunden.
 * ```
 *
 * @param {TemplateStringsArray} strings - Template strings array
 * @param  {...any} values - Values for placeholders in the template string
 * @returns {string} Translated and formatted string
 */
export function t(strings, ...values) {
    let str = strings.reduce((result, string, i) => result + string + (values[i] !== undefined ? `\${${i}}` : ''), '');
    let translatedStr = translate(str);

    // Replace indexed placeholders with actual values
    return translatedStr.replace(/\$\{(\d+)\}/g, (match, index) => values[index]);
}

/**
 * Translates a given key or text
 *
 * If the translation is based on a key, that one is used to find a possible translation in the translation file.
 * The original text still has to be provided, as that is the default value being returned if no translation is found.
 *
 * For in-code text translation on a format string, using the template literal `t` is preferred.
 *
 * @param {string} text - The text to translate
 * @param {string?} key - The key to use for translation. If not provided, text is used as the key.
 * @returns {string} - The translated text
 */
export function translate(text, key = null) {
    const translationKey = key || text;
    if (translationKey === null || translationKey === undefined) {
        console.trace('WARN: No translation key provided');
        return '';
    }
    if (trackMissingDynamicTranslate && localeData && !Object.hasOwn(localeData, translationKey)) {
        trackMissingDynamicTranslate.add(translationKey);
    }
    return localeData?.[translationKey] || text;
}

/**
 * Creates a translator bound to an extension's own translation tables.
 * Lookups read the tables first, merged in the core locale load order
 * (fallback locale, then the active locale), and fall back to `translate`.
 * The tables never enter the global locale data.
 * @param {Record<string, Record<string, string>>} tables Locale ID → key → translation
 * @returns {Readonly<{ t: typeof t, translate: typeof translate, format: (template: string, ...values: any[]) => string, has: (key: string) => boolean }>}
 */
export function createScopedI18n(tables) {
    return buildScopedI18n({ tables, loadOrder: getLocaleLoadOrder(localeFile), fallback: translate });
}

// Expose i18n helpers for early-loaded classic scripts and third-party
// extensions that cannot import ESM modules directly. Use a namespaced global
// because `globalThis.translate` is also assigned by the translate extension
// as a different function (signature `translate(text, lang, provider)`);
// since the extension loads later, the bare name would always be the
// extension's, and strings passed by classic scripts would be sent to
// /api/translate/* as language codes.
globalThis.__i18n = Object.freeze({ t, translate });

/**
 * Fetches the raw locale data for the given language.
 * @param {string} language Language code
 * @returns {Promise<Record<string, string>>} Locale data
 */
async function loadLocaleData(language) {
    let supportedLang = findLang(language);
    if (!supportedLang) {
        return {};
    }

    const localeUrl = resolvePublicAssetUrl(`locales/${language}.json`);
    const data = await fetch(localeUrl).then(response => {
        console.log(`Loading locale data from ${localeUrl}`);
        if (!response.ok) {
            return {};
        }
        return response.json();
    });

    return data;
}

/**
 * Fetches the locale data for the given language.
 * Core locale JSON files (`zh-cn.json` and `zh-tw.json`) maintain complete key
 * parity, so core boot loads only the active locale by default rather than
 * downloading and parsing both 850 KB payloads on startup. Scoped extension
 * dictionaries still use `getLocaleLoadOrder()` for cross-variant fallback.
 * @param {string} language Language code
 * @param {{ withFallback?: boolean }} [options] Options
 * @returns {Promise<Record<string, string>>} Locale data
 */
async function getLocaleData(language, { withFallback = false } = {}) {
    const localeLoadOrder = withFallback ? getLocaleLoadOrder(language) : [language];
    const mergedData = {};
    const localePayloads = await Promise.all(localeLoadOrder.map((localeId) => loadLocaleData(localeId)));

    for (const localePayload of localePayloads) {
        Object.assign(mergedData, localePayload);
    }

    return mergedData;
}

/**
 * Gets a language object for the given language code.
 * @param {string} language Language code
 */
function findLang(language) {
    const supportedLang = langs.find(x => x.lang === language);

    const isEn = language.startsWith('en'); // includes 'en', and more specific locales like 'en-us', 'en-au', etc
    if (!supportedLang && !isEn) {
        console.warn(`Unsupported language: ${language}`);
    }
    return supportedLang;
}

/**
 * Splits a `data-i18n` attribute value into individual keys. Multi-key entries
 * are `;`-delimited; backslash-escaped semicolons (`\;`) are preserved as
 * literal semicolons in the key. This lets translation values legitimately
 * contain semicolons without breaking the `[attr]value;[attr2]value2` syntax.
 * @param {string} raw
 * @returns {string[]}
 */
function splitI18nKeys(raw) {
    const parts = [];
    let current = '';
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch === '\\' && raw[i + 1] === ';') {
            current += ';';
            i++;
            continue;
        }
        if (ch === ';') {
            parts.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    parts.push(current);
    return parts;
}

/**
 * Translates a given element based on its data-i18n attribute.
 * @param {Element} element The element to translate
 */
function translateElement(element) {
    const raw = element.getAttribute('data-i18n');
    if (raw === null) {
        return;
    }
    const keys = splitI18nKeys(raw);
    for (const key of keys) {
        const attributeMatch = key.match(/\[(\S+)\](.+)/); // [attribute]key
        if (attributeMatch) { // attribute-tagged key
            const localizedValue = localeData?.[attributeMatch[2]];
            if (localizedValue || localizedValue === '') {
                element.setAttribute(attributeMatch[1], localizedValue);
            }
        } else { // No attribute tag, treat as 'text'
            const localizedValue = localeData?.[key];
            if (localizedValue || localizedValue === '') {
                element.textContent = localizedValue;
            }
        }
    }
}

/**
 * Checks if the given locale is supported and not English.
 * @param {string} [locale=null] The locale to check (defaults to the current locale)
 * @returns {boolean} True if the locale is not English and supported
 */
function isSupportedNonEnglish(locale = null) {
    const lang = locale || localeFile;
    return lang && lang != 'en' && findLang(lang);
}

async function getMissingTranslations() {
    /** @type {Array<{key: string, language: string, value: string}>} */
    const missingData = [];

    if (trackMissingDynamicTranslate) {
        missingData.push(...Array.from(trackMissingDynamicTranslate).map(key => ({ key, language: localeFile, value: key })));
    }

    // Determine locales to search for untranslated strings
    const langsToProcess = isSupportedNonEnglish() ? [findLang(localeFile)] : langs;

    for (const language of langsToProcess) {
        const localeData = await getLocaleData(language.lang, { withFallback: false });
        $(document).find('[data-i18n]').each(function () {
            const keys = splitI18nKeys($(this).data('i18n'));
            for (const key of keys) {
                const attributeMatch = key.match(/\[(\S+)\](.+)/); // [attribute]key
                if (attributeMatch) { // attribute-tagged key
                    const localizedValue = localeData?.[attributeMatch[2]];
                    if (!localizedValue) {
                        missingData.push({ key, language: language.lang, value: String($(this).attr(attributeMatch[1])) });
                    }
                } else { // No attribute tag, treat as 'text'
                    const localizedValue = localeData?.[key];
                    if (!localizedValue) {
                        missingData.push({ key, language: language.lang, value: $(this).text().trim() });
                    }
                }
            }
        });
    }

    // Remove duplicates
    const uniqueMissingData = [];
    for (const { key, language, value } of missingData) {
        if (!uniqueMissingData.some(x => x.key === key && x.language === language && x.value === value)) {
            uniqueMissingData.push({ key, language, value });
        }
    }

    // Sort by language, then key
    uniqueMissingData.sort((a, b) => a.language.localeCompare(b.language) || a.key.localeCompare(b.key));

    // Map to { language: { key: value } }
    const missingDataMap = Object.fromEntries(uniqueMissingData.map(({ key, value }) => [key, value]));

    console.log(`Missing Translations (${uniqueMissingData.length}):`);
    console.table(uniqueMissingData);
    console.log(`Full map of missing data (${Object.keys(missingDataMap).length}):`);
    console.log(missingDataMap);

    if (trackMissingDynamicTranslate) {
        const trackMissingDynamicTranslateMap = Object.fromEntries(Array.from(trackMissingDynamicTranslate).map(key => [key, key]));
        console.log(`Dynamic translations missing (${Object.keys(trackMissingDynamicTranslateMap).length}):`);
        console.log(trackMissingDynamicTranslateMap);
    }

    toastr.success(`Found ${uniqueMissingData.length} missing translations. See browser console for details.`);
}

/**
 * Applies localization to a given root element or HTML string.
 * @param {Document|string} root The root element or HTML string to apply localization to
 * @returns {Document|string} Translated root, in the same format as the input (Document or HTML string)
 */
export function applyLocale(root = document) {
    if (!localeData || Object.keys(localeData).length === 0) {
        return root;
    }

    const $root = root instanceof Document ? $(root) : $(new DOMParser().parseFromString(root, 'text/html'));

    //find all the elements with `data-i18n` attribute
    $root.find('[data-i18n]').each(function () {
        translateElement(this);
    });

    if (root !== document) {
        return $root.get(0).body.innerHTML;
    }
}

function addLanguagesToDropdown() {
    const uiLanguageSelects = $('#ui_language_select, #onboarding_ui_language_select');
    for (const langObj of langs) { // Set the value to the language code
        const option = document.createElement('option');
        option.value = langObj.lang; // Set the value to the language code
        option.innerText = langObj.display; // Set the display text to the language name
        uiLanguageSelects.append(option);
    }

    const selectedLanguage = localStorage.getItem(storageKey);
    if (selectedLanguage) {
        uiLanguageSelects.val(selectedLanguage);
    }
}

export async function initLocales() {
    const [{ registerDebugFunction }, { updateSecretDisplay }] = await Promise.all([
        import('./power-user.js'),
        import('./secrets.js'),
    ]);
    langs = await fetch(resolvePublicAssetUrl('locales/lang.json')).then(response => response.json());
    localeData = await getLocaleData(localeFile);
    registerLensSharedLocaleData(addLocaleData);
    registerRunPanelLocaleData(addLocaleData);
    document.documentElement.lang = localeFile;
    applyLocale();
    addLanguagesToDropdown();
    updateSecretDisplay();

    $('#ui_language_select, #onboarding_ui_language_select').on('change', async function () {
        const language = String($(this).val());

        if (language) {
            localStorage.setItem(storageKey, language);
        } else {
            localStorage.removeItem(storageKey);
        }

        location.reload();
    });

    ensureObserver()?.observe(document, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-i18n'],
    });

    if (localStorage.getItem('trackDynamicTranslate') === 'true' && isSupportedNonEnglish()) {
        trackMissingDynamicTranslate = new Set();
    }

    registerDebugFunction('getMissingTranslations', 'Get missing translations',
        'Detects missing localization data in the current locale and dumps the data into the browser console. ' +
        'If the current locale is English, searches all other locales.',
        getMissingTranslations);
    registerDebugFunction('trackDynamicTranslate', 'Track dynamic translation',
        'Toggles tracking of dynamic translations, which will be dumped into the missing translations translations too. ' +
        'This includes things translated via the t`...` function and translate(). It will only track strings translated <b>after</b> this is toggled on, '
        + 'and when they actually pop up, so refreshing the page and opening popups, etc, is needed. Will only track if the current locale is not English.',
        () => {
            const isTracking = localStorage.getItem('trackDynamicTranslate') !== 'true';
            localStorage.setItem('trackDynamicTranslate', isTracking ? 'true' : 'false');
            if (isTracking && isSupportedNonEnglish()) {
                trackMissingDynamicTranslate = new Set();
                toastr.success('Dynamic translation tracking enabled.');
            } else if (isTracking) {
                trackMissingDynamicTranslate = null;
                toastr.warning('Dynamic translation tracking enabled, but will not be tracked with locale English.');
            } else {
                trackMissingDynamicTranslate = null;
                toastr.info('Dynamic translation tracking disabled.');
            }
        });
    registerDebugFunction('applyLocale', 'Apply locale', 'Reapplies the currently selected locale to the page.', applyLocale);
}
