// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Find the end index of a reasoning opening tag at the start of `parseTarget`,
 * allowing leading whitespace (matching `parseReasoningFromString`'s `^\s*?`
 * non-greedy behavior) and case-insensitive tag matching.
 *
 * Returns `-1` when `parseTarget` does not start with optional whitespace
 * followed by `prefix`.
 *
 * @param {string} parseTarget
 * @param {string} prefix
 * @returns {number}
 */
export function findStreamingReasoningPrefixEnd(parseTarget, prefix) {
    if (typeof parseTarget !== 'string' || typeof prefix !== 'string' || !prefix || !parseTarget) {
        return -1;
    }

    const lowerTarget = parseTarget.toLowerCase();
    const lowerPrefix = prefix.toLowerCase();

    // Non-greedy leading whitespace match: check index 0 first so a prefix
    // that itself begins with whitespace matches immediately at index 0.
    if (lowerTarget.startsWith(lowerPrefix)) {
        return prefix.length;
    }

    let idx = 0;
    while (idx < parseTarget.length && /\s/.test(parseTarget[idx])) {
        idx++;
        if (lowerTarget.startsWith(lowerPrefix, idx)) {
            return idx + prefix.length;
        }
    }

    return -1;
}
