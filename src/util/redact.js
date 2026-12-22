// SPDX-License-Identifier: AGPL-3.0-or-later

const SENSITIVE_URL_QUERY_KEYS = new Set([
    'key',
    'api_key',
    'apikey',
    'api-key',
    'access_token',
    'token',
    'secret',
    'password',
    'passwd',
    'auth',
]);

const URL_IN_TEXT_RE = /\b(?:(?:pac\+)?(?:https?|ftp)|wss?|socks(?:4a?|5h?)?):\/\/(?:[^\s"'<>`()[\]{}]|\[[0-9a-f:.%]+\])+/gi;
const TRAILING_URL_PUNCTUATION_RE = /[.,;:!?]+$/;
const QUERY_CREDENTIAL_RE = /([?&])(key|api[_-]?key|apikey|access_token|token|secret|password|passwd|auth)=([^&\s"'<>`()[\]{}]+)/gi;
const FALLBACK_URL_USERINFO_RE = /^(\s*[a-z][a-z0-9+.-]*:\/\/)([^/?#\s]+)@/i;

const TEXT_SECRET_PATTERNS = [
    { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, replacement: 'Bearer ***' },
    { pattern: /(\bauthorization\s*["']?\s*[:=]\s*["']?)Basic\s+[^\s"'\\,;}{]+/gi, replacement: '$1Basic ***' },
    { pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g, replacement: 'sk-***' },
    { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: 'AIza***' },
    { pattern: /\bxai-[A-Za-z0-9_-]{20,}\b/g, replacement: 'xai-***' },
    { pattern: /\bgsk_[A-Za-z0-9]{20,}\b/g, replacement: 'gsk_***' },
    { pattern: /\bhf_[A-Za-z0-9]{20,}\b/g, replacement: 'hf_***' },
];

/**
 * Redacts credentials (userinfo and sensitive query parameters) from a URL
 * while preserving scheme, host, path, and non-sensitive query parameters.
 * Returns the original string unchanged when no credentials are present.
 *
 * @param {string | URL | null | undefined} input
 * @returns {string}
 */
export function sanitizeUrl(input) {
    if (input === null || input === undefined) {
        return '';
    }
    const raw = String(input);
    if (!raw) {
        return '';
    }

    try {
        const url = new URL(raw);
        let changed = false;

        if (url.username || url.password) {
            url.username = '***';
            url.password = url.password ? '***' : '';
            changed = true;
        }

        const matchedKeys = new Set();
        for (const name of url.searchParams.keys()) {
            if (SENSITIVE_URL_QUERY_KEYS.has(name.toLowerCase())) {
                matchedKeys.add(name);
            }
        }
        for (const name of matchedKeys) {
            url.searchParams.set(name, '***');
            changed = true;
        }

        return changed ? url.toString() : raw;
    } catch {
        return raw
            .replace(FALLBACK_URL_USERINFO_RE, (_match, prefix, userinfo) => (
                `${prefix}${userinfo.includes(':') ? '***:***' : '***'}@`
            ))
            .replace(QUERY_CREDENTIAL_RE, '$1$2=***');
    }
}

/**
 * Redacts credentials from error messages, URLs, and log strings.
 *
 * @param {unknown} input
 * @returns {string}
 */
export function redactText(input) {
    if (input === null || input === undefined) {
        return '';
    }
    let out = String(input);
    if (!out) {
        return '';
    }

    out = out.replace(URL_IN_TEXT_RE, (match) => {
        const trailingMatch = match.match(TRAILING_URL_PUNCTUATION_RE);
        const trailing = trailingMatch ? trailingMatch[0] : '';
        const candidate = trailing ? match.slice(0, -trailing.length) : match;
        return `${sanitizeUrl(candidate)}${trailing}`;
    });

    out = out.replace(QUERY_CREDENTIAL_RE, '$1$2=***');

    for (const { pattern, replacement } of TEXT_SECRET_PATTERNS) {
        out = out.replace(pattern, replacement);
    }

    return out;
}

/**
 * Returns a redacted native Error clone when the error (message, stack,
 * enumerable string properties, or cause chain) contains credentials.
 * Returns the original value untouched when nothing needed redaction.
 *
 * @template T
 * @param {T} err
 * @param {WeakSet<object>} [seen]
 * @returns {T | Error | string}
 */
export function redactError(err, seen = new WeakSet()) {
    if (typeof err === 'string') {
        return redactText(err);
    }
    if (!(err instanceof Error)) {
        return err;
    }
    if (seen.has(err)) {
        return err;
    }
    seen.add(err);

    const redactedMessage = redactText(err.message);
    const redactedStack = typeof err.stack === 'string' ? redactText(err.stack) : err.stack;
    const hasCause = Object.prototype.hasOwnProperty.call(err, 'cause') && err.cause !== undefined;
    const redactedCause = hasCause ? redactError(err.cause, seen) : undefined;

    let changed = redactedMessage !== err.message
        || redactedStack !== err.stack
        || (hasCause && redactedCause !== err.cause);

    /** @type {[string, unknown][]} */
    const copiedProps = [];
    for (const [key, value] of Object.entries(err)) {
        if (key === 'cause') continue;
        if (typeof value === 'string') {
            const safeVal = redactText(value);
            if (safeVal !== value) changed = true;
            copiedProps.push([key, safeVal]);
        } else if (value instanceof Error) {
            const safeVal = redactError(value, seen);
            if (safeVal !== value) changed = true;
            copiedProps.push([key, safeVal]);
        } else {
            copiedProps.push([key, value]);
        }
    }

    if (!changed) {
        return err;
    }

    const clone = hasCause
        ? new Error(redactedMessage, { cause: redactedCause })
        : new Error(redactedMessage);
    clone.name = err.name;
    if (typeof redactedStack === 'string') {
        clone.stack = redactedStack;
    }
    for (const [key, value] of copiedProps) {
        clone[key] = value;
    }
    return clone;
}

// Additional patterns for debug export bundles beyond runtime URL/key redaction
// (covers raw config key/value pairs, JWTs, and long hex tokens).
const DEBUG_EXPORT_EXTRA_PATTERNS = [
    { pattern: /(api[_-]?key|apikey|token|secret|password|passwd)\s*[=:]\s*["']?[^\s"',&]+/gi, replacement: '$1=***REDACTED***' },
    { pattern: /eyJ[a-zA-Z0-9\-_]{20,}\.[a-zA-Z0-9\-_]{20,}\.[a-zA-Z0-9\-_]{20,}/g, replacement: '***JWT-REDACTED***' },
    { pattern: /\b[a-f0-9]{40,}\b/gi, replacement: '***HEX-TOKEN-REDACTED***' },
];

/**
 * Redacts a string for debug export bundles, combining runtime URL/credential
 * redaction with broader export-only secret patterns.
 *
 * @param {unknown} input
 * @returns {string}
 */
export function redactDebugExportString(input) {
    let out = redactText(input);
    for (const { pattern, replacement } of DEBUG_EXPORT_EXTRA_PATTERNS) {
        out = out.replace(pattern, replacement);
    }
    return out;
}

/**
 * Recursively redacts strings inside a JSON-compatible debug export payload.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactDebugExportValue(value) {
    if (typeof value === 'string') return redactDebugExportString(value);
    if (Array.isArray(value)) return value.map(redactDebugExportValue);
    if (value && typeof value === 'object') {
        const cleaned = {};
        for (const [k, v] of Object.entries(value)) cleaned[k] = redactDebugExportValue(v);
        return cleaned;
    }
    return value;
}
