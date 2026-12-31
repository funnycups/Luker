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

const AUTHORITY_URL_SCHEME_PREFIX_RE = /^\s*(?:(?:pac\+)?(?:https?|ftp)|wss?|socks(?:4a?|5h?)?):/i;
const URL_IN_TEXT_RE = /\b(?:(?:pac\+)?(?:https?|ftp)|wss?|socks(?:4a?|5h?)?):(?:[\\/]+|(?=[^/?#\\\s"'<>`[\]{}@]+@))(?:[^\s"'<>`[\]{}]|\[[0-9a-z:.%_-]+\])+/gi;
const TRAILING_URL_PUNCTUATION_RE = /[.,;:!?]+$/;
const QUERY_CREDENTIAL_RE = /([?&])(key|api[_-]?key|apikey|access_token|token|secret|password|passwd|auth)=([^#&\s"'<>`[\]{}]+)/gi;
const FALLBACK_URL_USERINFO_RE = /^(\s*[a-z][a-z0-9+.-]*:[\\/]+)([^/?#\\\s]+)@/i;
const AUTHORITY_SCHEME_USERINFO_RE = /^(\s*(?:(?:pac\+)?(?:https?|ftp)|wss?|socks(?:4a?|5h?)?):[\\/]*)([^/?#\\\s]+)@/i;

const UNCONDITIONAL_SENSITIVE_PROP_KEYS = new Set([
    'password',
    'passwd',
    'secret',
    'token',
    'access_token',
    'accesstoken',
    'refresh_token',
    'refreshtoken',
    'api_key',
    'api-key',
    'apikey',
    'auth',
    'authorization',
    'proxy-authorization',
    'proxyauthorization',
    'x-api-key',
]);

const CREDENTIAL_IDENTITY_PROP_KEYS = new Set([
    'userid',
    'username',
]);

const TEXT_SECRET_PATTERNS = [
    { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, replacement: 'Bearer ***' },
    { pattern: /(\bauthorization\s*["']?\s*[:=]\s*["']?)Basic\s+[^\s"'\\,;}{]+/gi, replacement: '$1Basic ***' },
    { pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g, replacement: 'sk-***' },
    { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: 'AIza***' },
    { pattern: /\bxai-[A-Za-z0-9_-]{20,}\b/g, replacement: 'xai-***' },
    { pattern: /\bgsk_[A-Za-z0-9]{20,}\b/g, replacement: 'gsk_***' },
    { pattern: /\bhf_[A-Za-z0-9]{20,}\b/g, replacement: 'hf_***' },
];

function safeToString(value) {
    if (typeof value === 'string') {
        return value;
    }
    try {
        return String(value);
    } catch {
        return '';
    }
}

function sanitizeFallbackUrl(raw) {
    const userinfoRe = AUTHORITY_URL_SCHEME_PREFIX_RE.test(raw)
        ? AUTHORITY_SCHEME_USERINFO_RE
        : FALLBACK_URL_USERINFO_RE;
    return raw
        .replace(userinfoRe, (_match, prefix, userinfo) => (
            `${prefix}${userinfo.includes(':') ? '***:***' : '***'}@`
        ))
        .replace(QUERY_CREDENTIAL_RE, '$1$2=***');
}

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
    const raw = safeToString(input);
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

        if (!url.hostname && !url.username && !url.password && AUTHORITY_URL_SCHEME_PREFIX_RE.test(raw)) {
            const fallback = sanitizeFallbackUrl(raw);
            if (fallback !== raw) {
                return fallback;
            }
        }

        return changed ? url.toString() : raw;
    } catch {
        return sanitizeFallbackUrl(raw);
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
    let out = safeToString(input);
    if (!out) {
        return '';
    }

    out = out.replace(URL_IN_TEXT_RE, (match) => {
        const { candidate, trailing } = splitTrailingUrlPunctuation(match);
        return `${sanitizeUrl(candidate)}${trailing}`;
    });

    out = out.replace(QUERY_CREDENTIAL_RE, (_match, prefix, key, rawValue) => {
        const { trailing } = splitTrailingUrlPunctuation(rawValue);
        return `${prefix}${key}=***${trailing}`;
    });

    for (const { pattern, replacement } of TEXT_SECRET_PATTERNS) {
        out = out.replace(pattern, replacement);
    }

    return out;
}

function isErrorInstance(value) {
    return (typeof Error.isError === 'function' && Error.isError(value))
        || value instanceof Error
        || (typeof globalThis.DOMException === 'function' && value instanceof globalThis.DOMException);
}

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function isSensitivePropertyKey(key, lowerKeys) {
    const lower = key.toLowerCase();
    if (UNCONDITIONAL_SENSITIVE_PROP_KEYS.has(lower)) {
        return true;
    }
    if (CREDENTIAL_IDENTITY_PROP_KEYS.has(lower)) {
        return lowerKeys.has('password') || lowerKeys.has('passwd');
    }
    return false;
}

/**
 * Returns a redacted native Error clone when the error (message, stack,
 * own metadata properties, AggregateError sub-errors, or cause chain) contains
 * credentials. Returns the original value untouched when nothing needed redaction.
 *
 * @template T
 * @param {T} err
 * @returns {T | Error | string}
 */
export function redactError(err) {
    if (typeof err === 'string') {
        return redactText(err);
    }
    if (!isErrorInstance(err)) {
        return err;
    }

    /** @type {Map<object, any>} */
    const resolved = new Map();
    /** @type {Set<object>} */
    const active = new Set();
    /** @type {Map<object, any>} */
    const clones = new Map();
    let sawCycle = false;

    const redactValue = (value) => {
        if (typeof value === 'string') {
            return redactText(value);
        }
        if (value instanceof URL) {
            const safeHref = sanitizeUrl(value.href);
            if (safeHref !== value.href) {
                try {
                    return new URL(safeHref);
                } catch {
                    return safeHref;
                }
            }
            return value;
        }
        if (isErrorInstance(value)) {
            return redactErrorNode(value);
        }
        if (Array.isArray(value)) {
            return redactArrayNode(value);
        }
        if (isPlainObject(value)) {
            return redactPlainObjectNode(value);
        }
        return value;
    };

    const redactArrayNode = (arr) => {
        if (resolved.has(arr)) {
            return resolved.get(arr);
        }
        if (active.has(arr)) {
            sawCycle = true;
            return arr;
        }
        active.add(arr);
        let changed = false;
        const next = arr.map((item) => {
            const safeItem = redactValue(item);
            if (safeItem !== item) {
                changed = true;
            }
            return safeItem;
        });
        active.delete(arr);
        const result = changed ? next : arr;
        resolved.set(arr, result);
        if (changed) {
            clones.set(arr, result);
        }
        return result;
    };

    const redactPlainObjectNode = (obj) => {
        if (resolved.has(obj)) {
            return resolved.get(obj);
        }
        if (active.has(obj)) {
            sawCycle = true;
            return obj;
        }
        active.add(obj);
        const ownNames = Object.getOwnPropertyNames(obj);
        const lowerKeys = new Set(ownNames.map(k => k.toLowerCase()));
        let changed = false;
        /** @type {Array<{ key: string, value: unknown, enumerable: boolean, writable: boolean, configurable: boolean }>} */
        const props = [];

        for (const key of ownNames) {
            const desc = Object.getOwnPropertyDescriptor(obj, key);
            if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) {
                continue;
            }
            const rawVal = desc.value;
            let safeVal = rawVal;
            if (typeof rawVal === 'string' && isSensitivePropertyKey(key, lowerKeys)) {
                if (rawVal.length > 0 && rawVal !== '***') {
                    safeVal = '***';
                    changed = true;
                }
            } else {
                safeVal = redactValue(rawVal);
                if (safeVal !== rawVal) {
                    changed = true;
                }
            }
            props.push({
                key,
                value: safeVal,
                enumerable: Boolean(desc.enumerable),
                writable: Boolean(desc.writable),
                configurable: Boolean(desc.configurable),
            });
        }

        active.delete(obj);
        if (!changed) {
            resolved.set(obj, obj);
            return obj;
        }

        const clone = Object.getPrototypeOf(obj) === null ? Object.create(null) : {};
        for (const prop of props) {
            Object.defineProperty(clone, prop.key, {
                value: prop.value,
                enumerable: prop.enumerable,
                writable: prop.writable,
                configurable: prop.configurable,
            });
        }
        resolved.set(obj, clone);
        clones.set(obj, clone);
        return clone;
    };

    const redactErrorNode = (current) => {
        if (resolved.has(current)) {
            return resolved.get(current);
        }
        if (active.has(current)) {
            sawCycle = true;
            return current;
        }
        active.add(current);

        const rawMessage = safeToString(current.message ?? '');
        const redactedMessage = redactText(rawMessage);
        const rawStack = current.stack;
        const redactedStack = typeof rawStack === 'string' ? redactText(rawStack) : rawStack;
        const rawName = typeof current.name === 'string' ? current.name : 'Error';
        const redactedName = redactText(rawName);

        const isCrossRealmError = !(current instanceof Error)
            && !(typeof globalThis.DOMException === 'function' && current instanceof globalThis.DOMException);
        let changed = isCrossRealmError
            || redactedMessage !== rawMessage
            || redactedStack !== rawStack
            || redactedName !== rawName;

        const causeDesc = Object.getOwnPropertyDescriptor(current, 'cause');
        const hasCause = Boolean(causeDesc && Object.prototype.hasOwnProperty.call(causeDesc, 'value') && causeDesc.value !== undefined);
        const redactedCause = hasCause ? redactValue(causeDesc.value) : undefined;
        if (hasCause && redactedCause !== causeDesc.value) {
            changed = true;
        }

        const isAggregate = current instanceof globalThis.AggregateError
            || current?.constructor?.name === 'AggregateError';
        const errorsDesc = Object.getOwnPropertyDescriptor(current, 'errors');
        const hasOwnErrors = Boolean(errorsDesc && Object.prototype.hasOwnProperty.call(errorsDesc, 'value') && Array.isArray(errorsDesc.value));
        const redactedErrors = hasOwnErrors ? redactArrayNode(errorsDesc.value) : undefined;
        if (hasOwnErrors && redactedErrors !== errorsDesc.value) {
            changed = true;
        }

        const ownNames = Object.getOwnPropertyNames(current);
        const lowerKeys = new Set(ownNames.map(k => k.toLowerCase()));
        /** @type {Array<{ key: string, value: unknown, enumerable: boolean }>} */
        const copiedProps = [];

        for (const key of ownNames) {
            if (key === 'message' || key === 'stack' || key === 'name' || key === 'cause' || (key === 'errors' && hasOwnErrors)) {
                continue;
            }
            const desc = Object.getOwnPropertyDescriptor(current, key);
            if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) {
                continue;
            }
            const rawVal = desc.value;
            let safeVal = rawVal;
            if (typeof rawVal === 'string' && isSensitivePropertyKey(key, lowerKeys)) {
                if (rawVal.length > 0 && rawVal !== '***') {
                    safeVal = '***';
                    changed = true;
                }
            } else {
                safeVal = redactValue(rawVal);
                if (safeVal !== rawVal) {
                    changed = true;
                }
            }
            copiedProps.push({
                key,
                value: safeVal,
                enumerable: Boolean(desc.enumerable),
            });
        }

        active.delete(current);
        if (!changed) {
            resolved.set(current, current);
            return current;
        }

        const clone = isAggregate
            ? new globalThis.AggregateError(redactedErrors ?? [], redactedMessage)
            : new Error(redactedMessage);
        clone.name = redactedName;
        if (typeof redactedStack === 'string') {
            clone.stack = redactedStack;
        }
        if (hasCause) {
            Object.defineProperty(clone, 'cause', {
                value: redactedCause,
                writable: true,
                enumerable: Boolean(causeDesc?.enumerable),
                configurable: true,
            });
        }
        if (hasOwnErrors && !isAggregate) {
            Object.defineProperty(clone, 'errors', {
                value: redactedErrors,
                writable: true,
                enumerable: Boolean(errorsDesc?.enumerable),
                configurable: true,
            });
        }
        for (const prop of copiedProps) {
            Object.defineProperty(clone, prop.key, {
                value: prop.value,
                writable: true,
                enumerable: prop.enumerable,
                configurable: true,
            });
        }

        resolved.set(current, clone);
        clones.set(current, clone);
        return clone;
    };

    const result = redactErrorNode(err);

    if (sawCycle && clones.size > 0) {
        for (const clone of clones.values()) {
            if (Array.isArray(clone)) {
                for (let i = 0; i < clone.length; i += 1) {
                    if (clones.has(clone[i])) {
                        clone[i] = clones.get(clone[i]);
                    }
                }
                continue;
            }
            for (const key of Object.getOwnPropertyNames(clone)) {
                const desc = Object.getOwnPropertyDescriptor(clone, key);
                if (desc && Object.prototype.hasOwnProperty.call(desc, 'value') && clones.has(desc.value)) {
                    Object.defineProperty(clone, key, {
                        ...desc,
                        value: clones.get(desc.value),
                    });
                }
            }
        }
    }

    return result;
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
