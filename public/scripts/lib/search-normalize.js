import { normalizeLookupText } from '../util/lookup-name.js';

// Characters guaranteed unchanged by NFC + variation-selector strip + NFD + [\u0300-\u036f] strip:
// ASCII, CJK punctuation (excluding U+302A..U+302F combining tone marks), CJK Unified Ideographs, Fullwidth forms.
const NEEDS_UNICODE_FOLD_RE = /[^\x00-\x7f\u3000-\u3029\u3030-\u303f\u4e00-\u9fff\uff00-\uffef]/;
const COMBINING_DIACRITICS_RE = /[\u0300-\u036f]/g;

/**
 * Page size for Select2 infinite-scroll dropdown batches.
 * Keeps initial dropdown DOM creation small while allowing all items to load on scroll.
 */
export const SELECT2_AJAX_PAGE_SIZE = 50;

/**
 * Normalizes text for case-insensitive and accent-insensitive matching.
 * Takes a zero-NFD fast path for ASCII/CJK strings while remaining identical
 * to full Unicode NFC/NFD folding for accented Latin, Kana, Hangul, and emoji.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeSearchText(value) {
    if (value === null || value === undefined) {
        return '';
    }
    const text = String(value).trim();
    if (!text) {
        return '';
    }
    if (!NEEDS_UNICODE_FOLD_RE.test(text)) {
        return text.toLowerCase();
    }
    return normalizeLookupText(text).normalize('NFD').replace(COMBINING_DIACRITICS_RE, '').toLowerCase();
}

/**
 * Filters and paginates a Select2 option list for `ajax.transport` infinite scroll.
 * Pre-normalizes the query string once outside the item loop.
 *
 * @template {{ text?: string }} T
 * @param {T[]} items
 * @param {object} [options]
 * @param {string} [options.query='']
 * @param {number} [options.page=1]
 * @param {number} [options.pageSize=SELECT2_AJAX_PAGE_SIZE]
 * @returns {{ results: T[], pagination: { more: boolean } }}
 */
export function paginateSelect2Options(items, { query = '', page = 1, pageSize = SELECT2_AJAX_PAGE_SIZE } = {}) {
    const source = Array.isArray(items) ? items : [];
    const normalizedQuery = normalizeSearchText(query);
    const filtered = normalizedQuery
        ? source.filter((item) => normalizeSearchText(item?.text).includes(normalizedQuery))
        : source;

    const safePage = Number.isInteger(Number(page)) && Number(page) > 0 ? Number(page) : 1;
    const safePageSize = Number.isInteger(Number(pageSize)) && Number(pageSize) > 0
        ? Number(pageSize)
        : SELECT2_AJAX_PAGE_SIZE;
    const start = (safePage - 1) * safePageSize;
    const end = start + safePageSize;

    return {
        results: filtered.slice(start, end),
        pagination: { more: end < filtered.length },
    };
}
