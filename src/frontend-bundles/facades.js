// downstream-limit(hardware): bounds memoized facade strings in long-running dev servers undergoing repeated rebuilds
const MAX_FACADE_CACHE_ENTRIES = 2048;
const facadeSourceCache = new Map();

/**
 * Synthesizes thin ESM re-export facade code from a manifest facade descriptor.
 * Preserves native ESM live bindings and shared singletons, and memoizes results
 * by `facadeEntry.hash` when provided.
 * @param {{ hash?: string, chunk: string, exports: Array<[string, string]>, sideEffectOnly?: boolean }} facadeEntry
 * @returns {string}
 */
export function synthesizeFacadeSource(facadeEntry) {
    const cacheKey = (facadeEntry && typeof facadeEntry.hash === 'string' && facadeEntry.hash.length > 0)
        ? facadeEntry.hash
        : null;
    if (cacheKey && facadeSourceCache.has(cacheKey)) {
        const hit = facadeSourceCache.get(cacheKey);
        facadeSourceCache.delete(cacheKey);
        facadeSourceCache.set(cacheKey, hit);
        return hit;
    }

    let source;
    if (facadeEntry.sideEffectOnly || !Array.isArray(facadeEntry.exports) || facadeEntry.exports.length === 0) {
        source = `import '${facadeEntry.chunk}';\n`;
    } else {
        const specifiers = facadeEntry.exports.map(([alias, exportedName]) => (
            alias === exportedName ? exportedName : `${alias} as ${exportedName}`
        ));
        source = `export { ${specifiers.join(', ')} } from '${facadeEntry.chunk}';\n`;
    }

    if (cacheKey) {
        if (facadeSourceCache.size >= MAX_FACADE_CACHE_ENTRIES) {
            const oldestKey = facadeSourceCache.keys().next().value;
            facadeSourceCache.delete(oldestKey);
        }
        facadeSourceCache.set(cacheKey, source);
    }
    return source;
}
