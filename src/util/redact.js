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

const URL_IN_TEXT_RE = /\b(?:(?:pac\+)?(?:https?|ftp)|wss?|socks(?:4a?|5h?)?):\/\/(?:[^\s"'<>`[\]{}]|\[[0-9a-z:.%_-]+\])+/gi;
const TRAILING_URL_PUNCTUATION_RE = /[.,;:!?]+$/;
const QUERY_CREDENTIAL_RE = /([?&])(key|api[_-]?key|apikey|access_token|token|secret|password|passwd|auth)=([^&\s"'<>`()[\]{}]+)/gi;
const FALLBACK_URL_USERINFO_RE = /^(\s*[a-z][a-z0-9+.-]*:\/\/)([^/?#\s]+)@/i;
const NON_ENUMERABLE_ERROR_META_KEYS = [
    'code',
    'status',
    'statusCode',
    'syscall',
    'errno',
    'address',
    'port',
    'hostname',
];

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

function countChar(str, target) {
    let count = 0;
    for (let i = 0; i < str.length; i += 1) {
        if (str[i] === target) {
            count += 1;
        }
    }
    return count;
}

function splitTrailingUrlPunctuation(match) {
    let candidate = match;
    let trailing = '';
    while (candidate) {
        const punctMatch = candidate.match(TRAILING_URL_PUNCTUATION_RE);
        if (punctMatch) {
            trailing = `${punctMatch[0]}${trailing}`;
            candidate = candidate.slice(0, -punctMatch[0].length);
            continue;
        }
        if (candidate.endsWith(')') && countChar(candidate, ')') > countChar(candidate, '(')) {
            trailing = `)${trailing}`;
            candidate = candidate.slice(0, -1);
            continue;
        }
        break;
    }
    return { candidate, trailing };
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
        const { candidate, trailing } = splitTrailingUrlPunctuation(match);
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
    const hasOwnErrors = Object.prototype.hasOwnProperty.call(err, 'errors') && Array.isArray(err.errors);

    let changed = redactedMessage !== err.message
        || redactedStack !== err.stack
        || (hasCause && redactedCause !== err.cause);

    /** @type {unknown[] | undefined} */
    let redactedErrors;
    if (hasOwnErrors) {
        redactedErrors = err.errors.map((item) => {
            const safeItem = typeof item === 'string' ? redactText(item) : redactError(item, seen);
            if (safeItem !== item) changed = true;
            return safeItem;
        });
    }

    /** @type {[string, unknown][]} */
    const copiedProps = [];
    for (const [key, value] of Object.entries(err)) {
        if (key === 'cause' || key === 'errors') continue;
        if (typeof value === 'string') {
            const safeVal = redactText(value);
            if (safeVal !== value) changed = true;
            copiedProps.push([key, safeVal]);
        } else if (value instanceof Error) {
            const safeVal = redactError(value, seen);
            if (safeVal !== value) changed = true;
            copiedProps.push([key, safeVal]);
        } else if (Array.isArray(value)) {
            const safeArr = value.map((item) => {
                if (typeof item === 'string') return redactText(item);
                if (item instanceof Error) return redactError(item, seen);
                return item;
            });
            if (safeArr.some((item, idx) => item !== value[idx])) {
                changed = true;
                copiedProps.push([key, safeArr]);
            } else {
                copiedProps.push([key, value]);
            }
        } else {
            copiedProps.push([key, value]);
        }
    }

    const nonEnumerableMeta = [];
    for (const metaKey of NON_ENUMERABLE_ERROR_META_KEYS) {
        if (
            Object.prototype.hasOwnProperty.call(err, metaKey)
            && !Object.prototype.propertyIsEnumerable.call(err, metaKey)
        ) {
            const rawMeta = err[metaKey];
            const safeMeta = typeof rawMeta === 'string' ? redactText(rawMeta) : rawMeta;
            if (safeMeta !== rawMeta) changed = true;
            nonEnumerableMeta.push([metaKey, safeMeta]);
        }
    }

    if (!changed) {
        return err;
    }

    const isAggregate = err instanceof globalThis.AggregateError;
    const clone = isAggregate
        ? (hasCause
            ? new globalThis.AggregateError(redactedErrors ?? [], redactedMessage, { cause: redactedCause })
            : new globalThis.AggregateError(redactedErrors ?? [], redactedMessage))
        : (hasCause
            ? new Error(redactedMessage, { cause: redactedCause })
            : new Error(redactedMessage));
    clone.name = err.name;
    if (typeof redactedStack === 'string') {
        clone.stack = redactedStack;
    }
    if (hasOwnErrors && !isAggregate) {
        clone.errors = redactedErrors;
    }
    for (const [key, value] of copiedProps) {
        clone[key] = value;
    }
    for (const [metaKey, safeMeta] of nonEnumerableMeta) {
        Object.defineProperty(clone, metaKey, {
            value: safeMeta,
            writable: true,
            enumerable: false,
            configurable: true,
        });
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
