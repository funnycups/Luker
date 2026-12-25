import {
    getCachedResourceAccount,
    invalidateResourceReads,
    invalidateResourceReadsByPrefix,
    invalidateResourceReadsWhere,
    loadResourceBootstrap,
    readResourceJson,
} from './resource-read.js';

export function normalizeStateNamespace(namespace) {
    return String(namespace || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_');
}

function stateResourceUrl(path, params, account) {
    const { namespace, ...target } = params;
    const query = new URLSearchParams({ account });
    for (const key of Object.keys(target).sort()) {
        const value = target[key];
        if (value === undefined || value === null || value === '') {
            continue;
        }
        query.set(key, String(value));
    }
    if (namespace !== undefined) {
        const normalized = path === '/api/state/get'
            ? String(namespace || '').trim()
            : normalizeStateNamespace(namespace);
        query.set('namespace', normalized);
    }
    return `${path}?${query}`;
}

/**
 * Reads one account-scoped state resource through the browser HTTP cache.
 * The returned value is the legacy state envelope for the requested target.
 */
export async function readStateEnvelope(path, params = {}, { signal } = {}) {
    const { account } = await loadResourceBootstrap({ signal });
    const { value } = await readResourceJson(stateResourceUrl(path, params, account), { signal });
    return value;
}

/** Invalidates matching pending reads; omitted namespaces select the whole target. */
export async function invalidateStateResources(path, targetParams, namespaces) {
    if (namespaces?.length === 0) {
        return;
    }
    const normalizedTargets = Object.entries(targetParams || {})
        .filter(([, value]) => value !== undefined && value !== null && value !== '')
        .map(([key, value]) => [key, String(value)]);
    const account = getCachedResourceAccount();
    const canUseExactUrl = Boolean(account) && (path === '/api/state/get' || normalizedTargets.length > 0);
    if (canUseExactUrl) {
        if (namespaces === undefined) {
            invalidateResourceReadsByPrefix(`${stateResourceUrl(path, targetParams, account)}&namespace=`);
        } else {
            invalidateResourceReads(namespaces.map(namespace => stateResourceUrl(path, { ...targetParams, namespace }, account)));
        }
        return;
    }
    const namespaceSet = namespaces === undefined
        ? null
        : new Set(namespaces.map(namespace => (
            path === '/api/state/get'
                ? String(namespace || '').trim()
                : normalizeStateNamespace(namespace)
        )));
    invalidateResourceReadsWhere((url) => {
        if (!url.startsWith(`${path}?`)) {
            return false;
        }
        const query = new URLSearchParams(url.slice(path.length + 1));
        for (const [key, expected] of normalizedTargets) {
            if (query.get(key) !== expected) {
                return false;
            }
        }
        if (namespaceSet !== null) {
            const rawNs = query.get('namespace') ?? '';
            const actualNs = path === '/api/state/get' ? rawNs.trim() : normalizeStateNamespace(rawNs);
            return namespaceSet.has(actualNs);
        }
        return true;
    });
}
