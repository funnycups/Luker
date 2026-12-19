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
        return facadeSourceCache.get(cacheKey);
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
        facadeSourceCache.set(cacheKey, source);
    }
    return source;
}
