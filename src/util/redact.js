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
const QUERY_CREDENTIAL_RE = /([?&])(key|api[_-]?key|apikey|access_token|token|secret|password|passwd|auth)=([^#&\s"'<>`[\]{}]+)/gi;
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

    out = out.replace(QUERY_CREDENTIAL_RE, (_match, prefix, key, rawValue) => {
        const { trailing } = splitTrailingUrlPunctuation(rawValue);
        return `${prefix}${key}=***${trailing}`;
    });

    for (const { pattern, replacement } of TEXT_SECRET_PATTERNS) {
        out = out.replace(pattern, replacement);
    }

    return out;
}

/**
 * Returns a redacted native Error clone when the error (message, stack,
 * enumerable string properties, sub-errors, or cause graph) contains credentials.
 * Returns the original value untouched when nothing needed redaction.
 *
 * @template T
 * @param {T} err
 * @returns {T | Error | string}
 */
export function redactError(err) {
    if (typeof err === 'string') {
        return redactText(err);
    }
    if (!(err instanceof Error)) {
        return err;
    }

    /** @type {Map<Error, any>} */
    const nodes = new Map();

    const visit = (current) => {
        if (nodes.has(current)) {
            return;
        }
        const record = {
            err: current,
            isAggregate: current instanceof globalThis.AggregateError,
            redactedMessage: redactText(current.message),
            redactedStack: typeof current.stack === 'string' ? redactText(current.stack) : current.stack,
            hasCause: Object.prototype.hasOwnProperty.call(current, 'cause') && current.cause !== undefined,
            rawCause: undefined,
            redactedStringCause: undefined,
            hasOwnErrors: Object.prototype.hasOwnProperty.call(current, 'errors') && Array.isArray(current.errors),
            rawErrors: undefined,
            copiedProps: [],
            nonEnumerableMeta: [],
            childErrors: [],
            selfChanged: false,
            needsClone: false,
            clone: current,
        };
        nodes.set(current, record);

        if (record.redactedMessage !== current.message || record.redactedStack !== current.stack) {
            record.selfChanged = true;
        }

        if (record.hasCause) {
            record.rawCause = current.cause;
            if (typeof current.cause === 'string') {
                record.redactedStringCause = redactText(current.cause);
                if (record.redactedStringCause !== current.cause) {
                    record.selfChanged = true;
                }
            } else if (current.cause instanceof Error) {
                record.childErrors.push(current.cause);
                visit(current.cause);
            }
        }

        if (record.hasOwnErrors) {
            record.rawErrors = current.errors.map((item) => {
                if (typeof item === 'string') {
                    const safeItem = redactText(item);
                    if (safeItem !== item) record.selfChanged = true;
                    return { kind: 'value', value: safeItem };
                }
                if (item instanceof Error) {
                    record.childErrors.push(item);
                    visit(item);
                    return { kind: 'error', error: item };
                }
                return { kind: 'value', value: item };
            });
        }

        for (const [key, value] of Object.entries(current)) {
            if (key === 'cause' || key === 'errors') continue;
            if (typeof value === 'string') {
                const safeVal = redactText(value);
                if (safeVal !== value) record.selfChanged = true;
                record.copiedProps.push({ key, kind: 'value', value: safeVal });
            } else if (value instanceof Error) {
                record.childErrors.push(value);
                visit(value);
                record.copiedProps.push({ key, kind: 'error', error: value });
            } else if (Array.isArray(value)) {
                let arrayStringChanged = false;
                let hasErrorItems = false;
                const entries = value.map((item) => {
                    if (typeof item === 'string') {
                        const safeItem = redactText(item);
                        if (safeItem !== item) {
                            arrayStringChanged = true;
                            record.selfChanged = true;
                        }
                        return { kind: 'value', value: safeItem };
                    }
                    if (item instanceof Error) {
                        hasErrorItems = true;
                        record.childErrors.push(item);
                        visit(item);
                        return { kind: 'error', error: item };
                    }
                    return { kind: 'value', value: item };
                });
                record.copiedProps.push({
                    key,
                    kind: 'array',
                    rawArray: value,
                    arrayStringChanged,
                    hasErrorItems,
                    entries,
                });
            } else {
                record.copiedProps.push({ key, kind: 'value', value });
            }
        }

        for (const metaKey of NON_ENUMERABLE_ERROR_META_KEYS) {
            if (
                Object.prototype.hasOwnProperty.call(current, metaKey)
                && !Object.prototype.propertyIsEnumerable.call(current, metaKey)
            ) {
                const rawMeta = current[metaKey];
                const safeMeta = typeof rawMeta === 'string' ? redactText(rawMeta) : rawMeta;
                if (safeMeta !== rawMeta) record.selfChanged = true;
                record.nonEnumerableMeta.push([metaKey, safeMeta]);
            }
        }
    };

    visit(err);

    let anyChanged = false;
    for (const record of nodes.values()) {
        if (record.selfChanged) {
            record.needsClone = true;
            anyChanged = true;
        }
    }
    if (!anyChanged) {
        return err;
    }

    let propagated = true;
    while (propagated) {
        propagated = false;
        for (const record of nodes.values()) {
            if (record.needsClone) continue;
            if (record.childErrors.some(child => nodes.get(child)?.needsClone)) {
                record.needsClone = true;
                propagated = true;
            }
        }
    }

    for (const record of nodes.values()) {
        if (!record.needsClone) continue;
        record.clone = record.isAggregate
            ? new globalThis.AggregateError([], record.redactedMessage)
            : new Error(record.redactedMessage);
    }

    for (const record of nodes.values()) {
        if (!record.needsClone) continue;
        const { clone, err: source } = record;
        clone.name = source.name;
        if (typeof record.redactedStack === 'string') {
            clone.stack = record.redactedStack;
        }
        if (record.hasCause) {
            const resolvedCause = typeof record.rawCause === 'string'
                ? record.redactedStringCause
                : (record.rawCause instanceof Error ? nodes.get(record.rawCause).clone : record.rawCause);
            Object.defineProperty(clone, 'cause', {
                value: resolvedCause,
                writable: true,
                enumerable: Object.prototype.propertyIsEnumerable.call(source, 'cause'),
                configurable: true,
            });
        }
        if (record.hasOwnErrors) {
            const resolvedErrors = record.rawErrors.map(entry => (
                entry.kind === 'error' ? nodes.get(entry.error).clone : entry.value
            ));
            if (record.isAggregate || !Object.prototype.propertyIsEnumerable.call(source, 'errors')) {
                Object.defineProperty(clone, 'errors', {
                    value: resolvedErrors,
                    writable: true,
                    enumerable: false,
                    configurable: true,
                });
            } else {
                clone.errors = resolvedErrors;
            }
        }
        for (const prop of record.copiedProps) {
            if (prop.kind === 'error') {
                clone[prop.key] = nodes.get(prop.error).clone;
            } else if (prop.kind === 'array') {
                const childChanged = prop.hasErrorItems
                    && prop.entries.some(e => e.kind === 'error' && nodes.get(e.error).needsClone);
                clone[prop.key] = (prop.arrayStringChanged || childChanged)
                    ? prop.entries.map(e => (e.kind === 'error' ? nodes.get(e.error).clone : e.value))
                    : prop.rawArray;
            } else {
                clone[prop.key] = prop.value;
            }
        }
        for (const [metaKey, safeMeta] of record.nonEnumerableMeta) {
            Object.defineProperty(clone, metaKey, {
                value: safeMeta,
                writable: true,
                enumerable: false,
                configurable: true,
            });
        }
    }

    return nodes.get(err).clone;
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
