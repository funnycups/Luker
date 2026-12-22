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
const NON_ENUMERABLE_ERROR_META_KEYS = [
    'code',
    'status',
    'statusCode',
    'syscall',
    'errno',
    'address',
    'port',
    'hostname',
    'input',
    'options',
];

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

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function isSensitivePlainObjectProperty(key, desc, lowerKeys) {
    const lower = key.toLowerCase();
    if (UNCONDITIONAL_SENSITIVE_PROP_KEYS.has(lower)) {
        return true;
    }
    if (CREDENTIAL_IDENTITY_PROP_KEYS.has(lower)) {
        return !desc.enumerable
            || lowerKeys.has('password')
            || lowerKeys.has('passwd')
            || ((lowerKeys.has('host') || lowerKeys.has('hostname')) && lowerKeys.has('port'));
    }
    return false;
}

/**
 * Returns a redacted native Error clone when the error (message, stack,
 * enumerable or metadata properties, sub-errors, or cause graph) contains credentials.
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

    /** @type {Map<object, any>} */
    const nodes = new Map();

    const inspectValue = (value, ownerRecord) => {
        if (typeof value === 'string') {
            const safeVal = redactText(value);
            if (safeVal !== value) {
                ownerRecord.selfChanged = true;
            }
            return { kind: 'primitive', value: safeVal };
        }
        if (value instanceof Error || Array.isArray(value) || isPlainObject(value)) {
            ownerRecord.children.push(value);
            visit(value);
            return { kind: 'ref', target: value };
        }
        return { kind: 'primitive', value };
    };

    function visit(current) {
        if (nodes.has(current)) {
            return;
        }

        if (Array.isArray(current)) {
            const record = {
                nodeKind: 'array',
                source: current,
                entries: [],
                children: [],
                selfChanged: false,
                needsClone: false,
                clone: current,
            };
            nodes.set(current, record);
            record.entries = current.map(item => inspectValue(item, record));
            return;
        }

        if (isPlainObject(current)) {
            const record = {
                nodeKind: 'object',
                source: current,
                nullProto: Object.getPrototypeOf(current) === null,
                props: [],
                children: [],
                selfChanged: false,
                needsClone: false,
                clone: current,
            };
            nodes.set(current, record);

            const ownKeys = Reflect.ownKeys(current);
            const lowerKeys = new Set(
                ownKeys
                    .filter(k => typeof k === 'string')
                    .map(k => /** @type {string} */ (k).toLowerCase()),
            );

            for (const key of ownKeys) {
                const desc = Object.getOwnPropertyDescriptor(current, key);
                if (!desc) continue;
                if (!Object.prototype.hasOwnProperty.call(desc, 'value')) {
                    record.props.push({ key, accessor: true, desc });
                    continue;
                }
                if (
                    typeof key === 'string'
                    && typeof desc.value === 'string'
                    && isSensitivePlainObjectProperty(key, desc, lowerKeys)
                ) {
                    if (desc.value.length > 0 && desc.value !== '***') {
                        record.selfChanged = true;
                        record.props.push({
                            key,
                            accessor: false,
                            desc,
                            forceMutable: true,
                            entry: { kind: 'primitive', value: '***' },
                        });
                    } else {
                        record.props.push({
                            key,
                            accessor: false,
                            desc,
                            forceMutable: false,
                            entry: { kind: 'primitive', value: desc.value },
                        });
                    }
                    continue;
                }
                record.props.push({
                    key,
                    accessor: false,
                    desc,
                    forceMutable: false,
                    entry: inspectValue(desc.value, record),
                });
            }
            return;
        }

        const record = {
            nodeKind: 'error',
            source: current,
            isAggregate: current instanceof globalThis.AggregateError,
            redactedMessage: redactText(current.message),
            redactedStack: typeof current.stack === 'string' ? redactText(current.stack) : current.stack,
            hasCause: Object.prototype.hasOwnProperty.call(current, 'cause') && current.cause !== undefined,
            causeEntry: undefined,
            hasOwnErrors: Object.prototype.hasOwnProperty.call(current, 'errors') && Array.isArray(current.errors),
            errorEntries: undefined,
            copiedProps: [],
            nonEnumerableMeta: [],
            children: [],
            selfChanged: false,
            needsClone: false,
            clone: current,
        };
        nodes.set(current, record);

        if (record.redactedMessage !== current.message || record.redactedStack !== current.stack) {
            record.selfChanged = true;
        }

        if (record.hasCause) {
            record.causeEntry = inspectValue(current.cause, record);
        }

        if (record.hasOwnErrors) {
            record.errorEntries = current.errors.map(item => inspectValue(item, record));
        }

        for (const [key, value] of Object.entries(current)) {
            if (key === 'cause' || key === 'errors') continue;
            record.copiedProps.push({ key, entry: inspectValue(value, record) });
        }

        for (const metaKey of NON_ENUMERABLE_ERROR_META_KEYS) {
            if (
                Object.prototype.hasOwnProperty.call(current, metaKey)
                && !Object.prototype.propertyIsEnumerable.call(current, metaKey)
            ) {
                record.nonEnumerableMeta.push({
                    key: metaKey,
                    entry: inspectValue(current[metaKey], record),
                });
            }
        }
    }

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
            if (record.children.some(child => nodes.get(child)?.needsClone)) {
                record.needsClone = true;
                propagated = true;
            }
        }
    }

    const resolveEntry = entry => (
        entry.kind === 'ref' ? nodes.get(entry.target).clone : entry.value
    );

    for (const record of nodes.values()) {
        if (!record.needsClone) continue;
        if (record.nodeKind === 'array') {
            record.clone = new Array(record.source.length);
        } else if (record.nodeKind === 'object') {
            record.clone = record.nullProto ? Object.create(null) : {};
        } else {
            record.clone = record.isAggregate
                ? new globalThis.AggregateError([], record.redactedMessage)
                : new Error(record.redactedMessage);
        }
    }

    for (const record of nodes.values()) {
        if (!record.needsClone) continue;
        if (record.nodeKind === 'array') {
            for (let i = 0; i < record.entries.length; i += 1) {
                record.clone[i] = resolveEntry(record.entries[i]);
            }
            continue;
        }
        if (record.nodeKind === 'object') {
            for (const prop of record.props) {
                if (prop.accessor) {
                    Object.defineProperty(record.clone, prop.key, prop.desc);
                } else {
                    Object.defineProperty(record.clone, prop.key, {
                        value: resolveEntry(prop.entry),
                        enumerable: prop.desc.enumerable,
                        writable: prop.forceMutable ? true : prop.desc.writable,
                        configurable: prop.forceMutable ? true : prop.desc.configurable,
                    });
                }
            }
            continue;
        }

        const { clone, source } = record;
        clone.name = source.name;
        if (typeof record.redactedStack === 'string') {
            clone.stack = record.redactedStack;
        }
        if (record.hasCause) {
            Object.defineProperty(clone, 'cause', {
                value: resolveEntry(record.causeEntry),
                writable: true,
                enumerable: Object.prototype.propertyIsEnumerable.call(source, 'cause'),
                configurable: true,
            });
        }
        if (record.hasOwnErrors) {
            const resolvedErrors = record.errorEntries.map(resolveEntry);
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
            clone[prop.key] = resolveEntry(prop.entry);
        }
        for (const meta of record.nonEnumerableMeta) {
            Object.defineProperty(clone, meta.key, {
                value: resolveEntry(meta.entry),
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
