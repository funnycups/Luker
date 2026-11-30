const VARIATION_SELECTORS_RE = /[\uFE0E\uFE0F\u{E0100}-\u{E01EF}]/gu;
const COMBINING_DIACRITICS_RE = /[\u0300-\u036f]/g;

/**
 * Page size for Select2 infinite-scroll dropdown batches.
 * Keeps initial dropdown DOM creation small while allowing all items to load on scroll.
 */
export const SELECT2_AJAX_PAGE_SIZE = 50;

/**
 * Normalizes text for case-insensitive and accent-insensitive matching.
 * Directly decomposes with native NFD (skipping the redundant NFC pass since
 * NFD(NFC(x)) === NFD(x) and variation selectors have combining class 0), then
 * strips variation selectors and combining diacritical marks before lowercasing.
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
    return text
        .normalize('NFD')
        .replace(VARIATION_SELECTORS_RE, '')
        .replace(COMBINING_DIACRITICS_RE, '')
        .toLowerCase();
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
