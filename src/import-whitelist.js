import { promises as fsPromises } from 'node:fs';
import fetch from 'node-fetch';
import writeFileAtomic from 'write-file-atomic';
import yaml from 'yaml';
import { withConfigWriteLock } from './config-write-queue.js';
import { getUntrustedRequestAgent } from './private-request-filter.js';
import { getConfigEnvKeys, getConfigValue, reloadConfigCache } from './util.js';

export const IMPORT_WHITELIST_CONFIG_KEY = 'whitelistImportDomains';
export const HOST_NOT_WHITELISTED_ERROR = 'host_not_whitelisted';

// downstream-limit(protocol): WHATWG Fetch Standard 20-hop redirect limit prevents infinite HTTP 3xx redirect loops
export const MAX_REDIRECT_HOPS = 20;

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

/**
 * Error thrown when an outbound import URL (initial or redirect target)
 * points to a host that is not whitelisted or explicitly approved.
 */
export class HostNotWhitelistedError extends Error {
    /**
     * @param {{ host: string, protocol: string, url: string, isRedirect?: boolean }} details
     */
    constructor({ host, protocol, url, isRedirect = false }) {
        super(`Host "${host}" is not in ${IMPORT_WHITELIST_CONFIG_KEY}.`);
        this.name = 'HostNotWhitelistedError';
        this.code = HOST_NOT_WHITELISTED_ERROR;
        this.host = host;
        this.protocol = protocol;
        this.url = url;
        this.isRedirect = Boolean(isRedirect);
    }
}

/**
 * Normalizes and validates a single hostname entry for whitelist matching.
 * Accepts DNS hostnames, IPv4 addresses, and bracketed IPv6 literals.
 * Rejects URLs with schemes, ports, paths, query strings, credentials, or whitespace.
 *
 * @param {unknown} rawHost Candidate host string
 * @returns {string} Canonical lowercase hostname, or empty string if invalid
 */
export function normalizeWhitelistHost(rawHost) {
    if (typeof rawHost !== 'string') {
        return '';
    }

    const trimmed = rawHost.trim();
    if (!trimmed || /[\s/?#@\\]/.test(trimmed)) {
        return '';
    }

    // Reject explicit port suffixes including default ports (:80 / :443), which URL() would otherwise normalize away.
    if (trimmed.startsWith('[')) {
        if (!trimmed.endsWith(']')) {
            return '';
        }
    } else if (trimmed.includes(':')) {
        return '';
    }

    const candidate = trimmed.startsWith('[') ? trimmed : trimmed.replace(/\.+$/, '');
    if (!candidate) {
        return '';
    }

    try {
        const parsed = new URL(`http://${candidate}`);
        if (parsed.port || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
            return '';
        }
        const normalized = parsed.hostname.replace(/\.+$/, '').toLowerCase();
        return normalized || '';
    } catch {
        return '';
    }
}

/**
 * Extracts a canonical hostname from an HTTP(S) URL.
 *
 * @param {unknown} rawUrl URL string to inspect
 * @returns {string} Canonical lowercase hostname, or empty string if invalid or non-HTTP(S)
 */
export function getHostFromUrl(rawUrl) {
    if (typeof rawUrl !== 'string') {
        return '';
    }

    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return '';
        }
        return normalizeWhitelistHost(parsed.hostname);
    } catch {
        return '';
    }
}

/**
 * Extracts the URL protocol ('http:' or 'https:') for a valid HTTP(S) URL.
 *
 * @param {unknown} rawUrl URL string to inspect
 * @returns {string} Protocol string or empty string if invalid
 */
export function getHttpProtocolFromUrl(rawUrl) {
    if (typeof rawUrl !== 'string') {
        return '';
    }

    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return '';
        }
        return parsed.protocol;
    } catch {
        return '';
    }
}

/**
 * Checks whether an environment variable currently overrides `whitelistImportDomains`.
 *
 * @returns {{ envKey: string } | null} Active overriding env var, or null
 */
export function getActiveWhitelistEnvOverride() {
    const envKey = getConfigEnvKeys(IMPORT_WHITELIST_CONFIG_KEY).find(key => key in process.env);
    return envKey ? { envKey } : null;
}

/**
 * Reads the active list of whitelisted import domains from live config.
 *
 * @returns {string[]} Deduplicated canonical hostnames
 */
export function getWhitelistedImportDomains() {
    const raw = getConfigValue(IMPORT_WHITELIST_CONFIG_KEY, []);
    if (!Array.isArray(raw)) {
        return [];
    }

    const hosts = [];
    const seen = new Set();
    for (const entry of raw) {
        const normalized = normalizeWhitelistHost(entry);
        if (normalized && !seen.has(normalized)) {
            seen.add(normalized);
            hosts.push(normalized);
        }
    }
    return hosts;
}

/**
 * Normalizes a request-supplied list of one-time approved hosts.
 * Callers must only accept this list from authenticated administrators.
 *
 * @param {unknown} rawHosts Candidate host list
 * @returns {Set<string>} Set of valid canonical hostnames
 */
export function normalizeApprovedHosts(rawHosts) {
    const result = new Set();
    if (!Array.isArray(rawHosts)) {
        return result;
    }

    for (const entry of rawHosts) {
        const normalized = normalizeWhitelistHost(entry);
        if (normalized) {
            result.add(normalized);
        }
    }
    return result;
}

/**
 * Checks whether a host is permitted by live config or an optional per-request approval set.
 *
 * @param {string} host Candidate host
 * @param {Iterable<string> | null} [approvedHosts=null] Optional per-request approved hosts
 * @returns {boolean} True if allowed
 */
export function isHostWhitelisted(host, approvedHosts = null) {
    const normalized = normalizeWhitelistHost(host);
    if (!normalized) {
        return false;
    }

    if (getWhitelistedImportDomains().includes(normalized)) {
        return true;
    }

    if (approvedHosts) {
        for (const candidate of approvedHosts) {
            if (normalizeWhitelistHost(candidate) === normalized) {
                return true;
            }
        }
    }

    return false;
}

/**
 * Builds the structured 403 JSON payload returned when an import host is not whitelisted.
 *
 * @param {{ host: string, protocol: string, isRedirect?: boolean, canApprove?: boolean }} details
 * @returns {{
 *   error: string,
 *   host: string,
 *   protocol: string,
 *   isRedirect: boolean,
 *   canApprove: boolean,
 *   envLocked: boolean,
 *   envKey?: string,
 *   message: string,
 * }}
 */
export function buildHostNotWhitelistedPayload({ host, protocol, isRedirect = false, canApprove = false }) {
    const envOverride = getActiveWhitelistEnvOverride();
    const normalizedHost = normalizeWhitelistHost(host) || String(host || '');
    return {
        error: HOST_NOT_WHITELISTED_ERROR,
        host: normalizedHost,
        protocol: String(protocol || ''),
        isRedirect: Boolean(isRedirect),
        canApprove: Boolean(canApprove),
        envLocked: Boolean(envOverride),
        ...(envOverride ? { envKey: envOverride.envKey } : {}),
        message: `Host "${normalizedHost}" is not in ${IMPORT_WHITELIST_CONFIG_KEY}.`,
    };
}

/**
 * Fetches an HTTP(S) URL while following redirects hop by hop and checking
 * every hop's hostname against the whitelist before issuing the request.
 *
 * @param {string} initialUrl Target URL
 * @param {object} [options]
 * @param {Iterable<string> | null} [options.approvedHosts=null] Per-request admin-approved hosts
 * @param {typeof fetch} [options.fetchImpl=fetch] Fetch implementation
 * @param {object} [options.fetchOptions={}] Extra fetch options (redirect is always forced to 'manual')
 * @param {number} [options.maxRedirects=MAX_REDIRECT_HOPS] Maximum redirect hops to follow
 * @returns {Promise<{ response: import('node-fetch').Response, finalUrl: string }>}
 */
export async function fetchFromWhitelistedHost(initialUrl, {
    approvedHosts = null,
    fetchImpl = fetch,
    fetchOptions = {},
    maxRedirects = MAX_REDIRECT_HOPS,
} = {}) {
    let currentUrlString = initialUrl;

    for (let hop = 0; hop <= maxRedirects; hop++) {
        let parsedUrl;
        try {
            parsedUrl = new URL(currentUrlString);
        } catch {
            throw new Error(`Invalid import URL: ${currentUrlString}`);
        }

        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
            throw new Error(`Unsupported URL protocol: ${parsedUrl.protocol}`);
        }

        const host = normalizeWhitelistHost(parsedUrl.hostname);
        if (!host) {
            throw new Error(`Invalid host in URL: ${parsedUrl.href}`);
        }

        if (!isHostWhitelisted(host, approvedHosts)) {
            throw new HostNotWhitelistedError({
                host,
                protocol: parsedUrl.protocol,
                url: parsedUrl.href,
                isRedirect: hop > 0,
            });
        }

        const response = await fetchImpl(parsedUrl.href, {
            agent: getUntrustedRequestAgent(),
            ...fetchOptions,
            redirect: 'manual',
        });

        const location = response.headers?.get?.('location');
        if (REDIRECT_STATUS_CODES.has(response.status) && location) {
            response.body?.resume?.();
            if (hop >= maxRedirects) {
                throw new Error(`Too many redirects (exceeded ${maxRedirects} hops) while fetching ${initialUrl}`);
            }
            currentUrlString = new URL(location, parsedUrl.href).href;
            continue;
        }

        return { response, finalUrl: parsedUrl.href };
    }

    throw new Error(`Too many redirects (exceeded ${maxRedirects} hops) while fetching ${initialUrl}`);
}

/**
 * Pure YAML transform that adds a normalized host to `whitelistImportDomains`
 * while preserving comments, formatting, and unrelated keys.
 *
 * @param {string} yamlContent Existing `config.yaml` text
 * @param {string} rawHost Hostname to add
 * @returns {string} Updated YAML text
 */
export function rewriteImportWhitelistBlock(yamlContent, rawHost) {
    const normalizedHost = normalizeWhitelistHost(rawHost);
    if (!normalizedHost) {
        throw new Error(`Invalid whitelist host: "${rawHost}"`);
    }

    const doc = yaml.parseDocument(yamlContent);
    if (!yaml.isMap(doc.contents)) {
        doc.contents = doc.createNode({});
    }

    const existing = doc.get(IMPORT_WHITELIST_CONFIG_KEY, true);
    if (existing === undefined || existing === null || (yaml.isScalar(existing) && existing.value === null)) {
        doc.set(IMPORT_WHITELIST_CONFIG_KEY, doc.createNode([normalizedHost]));
        return doc.toString();
    }

    if (!yaml.isSeq(existing)) {
        throw new Error(`"${IMPORT_WHITELIST_CONFIG_KEY}" in config.yaml must be a list of domains.`);
    }

    const alreadyPresent = existing.items.some((item) => {
        const val = yaml.isScalar(item) ? item.value : item;
        return normalizeWhitelistHost(val) === normalizedHost;
    });

    if (!alreadyPresent) {
        existing.add(normalizedHost);
    }

    return doc.toString();
}

/**
 * Persists an admin-approved import host into `config.yaml`, validates config
 * safety, writes atomically in sequence, and hot-reloads the runtime config cache.
 *
 * @param {object} opts
 * @param {string} opts.configPath Absolute path to `config.yaml`
 * @param {(parsed: unknown) => { codes: string[], errors: string[] }} opts.safetyCheck Safety validator
 * @param {string} opts.host Candidate hostname to add
 * @returns {Promise<
 *   { ok: true, host: string, domains: string[] }
 *   | { ok: false, status: number, error: string, code?: string, envKey?: string, codes?: string[] }
 * >}
 */
export function persistApprovedImportHost(opts) {
    const { configPath, safetyCheck, host } = opts;
    if (typeof configPath !== 'string' || !configPath) {
        return Promise.resolve({ ok: false, status: 500, error: 'Config path not initialized.' });
    }
    if (typeof safetyCheck !== 'function') {
        return Promise.resolve({ ok: false, status: 500, error: 'Config safety check is required.' });
    }

    const normalizedHost = normalizeWhitelistHost(host);
    if (!normalizedHost) {
        return Promise.resolve({ ok: false, status: 400, error: 'Invalid host name.' });
    }

    const envOverride = getActiveWhitelistEnvOverride();
    if (envOverride) {
        return Promise.resolve({
            ok: false,
            status: 409,
            code: 'ENV_OVERRIDE_ACTIVE',
            envKey: envOverride.envKey,
            error: `${IMPORT_WHITELIST_CONFIG_KEY} is controlled by environment variable ${envOverride.envKey} and cannot be modified from the UI.`,
        });
    }

    return withConfigWriteLock(async () => {
        try {
            const content = await fsPromises.readFile(configPath, 'utf8');
            const updatedContent = rewriteImportWhitelistBlock(content, normalizedHost);

            const parsedAfter = yaml.parse(updatedContent);
            const { codes, errors } = safetyCheck(parsedAfter);
            if (codes.length > 0) {
                return { ok: false, status: 400, error: errors.join(' '), codes };
            }

            await writeFileAtomic(configPath, updatedContent, { encoding: 'utf8' });
            reloadConfigCache();

            return {
                ok: true,
                host: normalizedHost,
                domains: getWhitelistedImportDomains(),
            };
        } catch (error) {
            return { ok: false, status: 500, error: String(error?.message || error) };
        }
    });
}
