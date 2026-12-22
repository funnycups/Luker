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
    if (value instanceof Error) {
        return true;
    }
    if (typeof (/** @type {any} */ (Error)).isError === 'function' && (/** @type {any} */ (Error)).isError(value)) {
        return true;
    }
    return typeof globalThis.DOMException === 'function' && value instanceof globalThis.DOMException;
}

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function safeGetProperty(target, key) {
    try {
        return { ok: true, value: target[key] };
    } catch {
        return { ok: false, value: undefined };
    }
}

function isSensitiveObjectProperty(key, desc, lowerKeys, isErrorNode = false) {
    const lower = key.toLowerCase();
    if (UNCONDITIONAL_SENSITIVE_PROP_KEYS.has(lower)) {
        return true;
    }
    if (CREDENTIAL_IDENTITY_PROP_KEYS.has(lower)) {
        if (isErrorNode) {
            return lowerKeys.has('password') || lowerKeys.has('passwd');
        }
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
    if (!isErrorInstance(err)) {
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
        if (value instanceof URL) {
            const rawHref = value.href;
            const safeHref = sanitizeUrl(rawHref);
            if (safeHref !== rawHref) {
                ownerRecord.selfChanged = true;
                try {
                    return { kind: 'primitive', value: new URL(safeHref) };
                } catch {
                    return { kind: 'primitive', value: safeHref };
                }
            }
            return { kind: 'primitive', value };
        }
        if (value instanceof URLSearchParams) {
            let paramsChanged = false;
            const nextParams = new URLSearchParams();
            for (const [paramKey, paramVal] of value.entries()) {
                const safeParamVal = SENSITIVE_URL_QUERY_KEYS.has(paramKey.toLowerCase())
                    ? (paramVal.length > 0 ? '***' : paramVal)
                    : redactText(paramVal);
                if (safeParamVal !== paramVal) {
                    paramsChanged = true;
                }
                nextParams.append(paramKey, safeParamVal);
            }
            if (paramsChanged) {
                ownerRecord.selfChanged = true;
                return { kind: 'primitive', value: nextParams };
            }
            return { kind: 'primitive', value };
        }
        if (typeof globalThis.Headers === 'function' && value instanceof globalThis.Headers) {
            let headersChanged = false;
            /** @type {Array<[string, string]>} */
            const nextEntries = [];
            for (const [headerKey, headerVal] of value.entries()) {
                const safeHeaderVal = UNCONDITIONAL_SENSITIVE_PROP_KEYS.has(headerKey.toLowerCase())
                    ? (headerVal.length > 0 ? '***' : headerVal)
                    : redactText(headerVal);
                if (safeHeaderVal !== headerVal) {
                    headersChanged = true;
                }
                nextEntries.push([headerKey, safeHeaderVal]);
            }
            if (headersChanged) {
                ownerRecord.selfChanged = true;
                const nextHeaders = new globalThis.Headers();
                for (const [headerKey, safeHeaderVal] of nextEntries) {
                    nextHeaders.append(headerKey, safeHeaderVal);
                }
                return { kind: 'primitive', value: nextHeaders };
            }
            return { kind: 'primitive', value };
        }
        if (isErrorInstance(value) || Array.isArray(value) || isPlainObject(value)) {
            ownerRecord.children.push(value);
            visit(value);
            return { kind: 'ref', target: value };
        }
        return { kind: 'primitive', value };
    };

    const isCanonicalArrayIndex = (key, length) => {
        if (typeof key !== 'string') {
            return false;
        }
        const idx = Number(key);
        return Number.isInteger(idx) && idx >= 0 && idx < length && String(idx) === key;
    };

    const inspectArrayElements = (arr, ownerRecord) => {
        const len = arr.length;
        const entries = new Array(len);
        for (let i = 0; i < len; i += 1) {
            if (!Object.prototype.hasOwnProperty.call(arr, i)) {
                continue;
            }
            const elemDesc = Object.getOwnPropertyDescriptor(arr, i);
            if (!elemDesc) {
                continue;
            }
            if (!Object.prototype.hasOwnProperty.call(elemDesc, 'value')) {
                if (typeof elemDesc.get !== 'function') {
                    continue;
                }
                const read = safeGetProperty(arr, i);
                entries[i] = read.ok
                    ? inspectValue(read.value, ownerRecord)
                    : { kind: 'primitive', value: undefined };
                continue;
            }
            entries[i] = inspectValue(elemDesc.value, ownerRecord);
        }
        return entries;
    };

    const inspectObjectProperty = (current, key, lowerKeys, record, explicitDesc = undefined) => {
        const desc = explicitDesc ?? Object.getOwnPropertyDescriptor(current, key);
        if (!desc) {
            return;
        }
        const isErrorNode = record.nodeKind === 'error';
        const isDataDescriptor = Object.prototype.hasOwnProperty.call(desc, 'value');

        let val;
        if (!isDataDescriptor) {
            if (typeof desc.get !== 'function') {
                if (!isErrorNode) {
                    record.props.push({ key, setterOnlyDesc: desc });
                }
                return;
            }
            const read = safeGetProperty(current, key);
            if (!read.ok) {
                record.props.push({
                    key,
                    enumerable: Boolean(desc.enumerable),
                    writable: true,
                    configurable: true,
                    entry: { kind: 'primitive', value: undefined },
                });
                return;
            }
            val = read.value;
        } else {
            val = desc.value;
        }

        if (
            typeof key === 'string'
            && typeof val === 'string'
            && isSensitiveObjectProperty(key, desc, lowerKeys, isErrorNode)
        ) {
            if (val.length > 0 && val !== '***') {
                record.selfChanged = true;
                record.props.push({
                    key,
                    enumerable: Boolean(desc.enumerable),
                    writable: true,
                    configurable: true,
                    entry: { kind: 'primitive', value: '***' },
                });
            } else {
                record.props.push({
                    key,
                    enumerable: Boolean(desc.enumerable),
                    writable: (isErrorNode || !isDataDescriptor) ? true : Boolean(desc.writable),
                    configurable: (isErrorNode || !isDataDescriptor) ? true : Boolean(desc.configurable),
                    entry: { kind: 'primitive', value: val },
                });
            }
            return;
        }

        record.props.push({
            key,
            enumerable: Boolean(desc.enumerable),
            writable: (isErrorNode || !isDataDescriptor) ? true : Boolean(desc.writable),
            configurable: (isErrorNode || !isDataDescriptor) ? true : Boolean(desc.configurable),
            entry: inspectValue(val, record),
        });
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
                props: [],
                children: [],
                selfChanged: false,
                needsClone: false,
                clone: current,
            };
            nodes.set(current, record);
            record.entries = inspectArrayElements(current, record);

            const ownKeys = Reflect.ownKeys(current);
            const extraKeys = ownKeys.filter(k => k !== 'length' && !isCanonicalArrayIndex(k, current.length));
            if (extraKeys.length > 0) {
                const lowerKeys = new Set(
                    extraKeys
                        .filter(k => typeof k === 'string')
                        .map(k => /** @type {string} */ (k).toLowerCase()),
                );
                for (const key of extraKeys) {
                    inspectObjectProperty(current, key, lowerKeys, record);
                }
            }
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
                inspectObjectProperty(current, key, lowerKeys, record);
            }
            return;
        }

        const msgRead = safeGetProperty(current, 'message');
        const rawMessage = msgRead.ok ? safeToString(msgRead.value ?? '') : '';
        const redactedMessage = redactText(rawMessage);

        const stackRead = safeGetProperty(current, 'stack');
        const rawStack = stackRead.ok ? stackRead.value : undefined;
        const redactedStack = typeof rawStack === 'string' ? redactText(rawStack) : rawStack;

        const nameRead = safeGetProperty(current, 'name');
        const rawName = (nameRead.ok && typeof nameRead.value === 'string') ? nameRead.value : 'Error';
        const redactedName = redactText(rawName);

        const record = {
            nodeKind: 'error',
            source: current,
            isAggregate: current instanceof globalThis.AggregateError,
            redactedName,
            redactedMessage,
            redactedStack,
            hasCause: false,
            causeEnumerable: false,
            causeEntry: undefined,
            hasOwnErrors: false,
            errorsEnumerable: false,
            errorEntries: undefined,
            props: [],
            children: [],
            selfChanged: false,
            needsClone: false,
            clone: current,
        };
        nodes.set(current, record);

        if (
            (msgRead.ok && redactedMessage !== rawMessage)
            || (stackRead.ok && redactedStack !== rawStack)
            || (nameRead.ok && redactedName !== rawName)
        ) {
            record.selfChanged = true;
        }

        const ownNames = Object.getOwnPropertyNames(current);
        const seenNames = new Set(ownNames);
        /** @type {Array<{ key: string, desc: PropertyDescriptor }>} */
        const protoGetters = [];
        let proto = Object.getPrototypeOf(current);
        while (
            proto
            && proto !== Error.prototype
            && proto !== Object.prototype
            && proto.constructor?.name !== 'Error'
            && proto.constructor?.name !== 'Object'
        ) {
            for (const key of Object.getOwnPropertyNames(proto)) {
                if (key === 'constructor' || seenNames.has(key)) {
                    continue;
                }
                const desc = Object.getOwnPropertyDescriptor(proto, key);
                if (desc && !Object.prototype.hasOwnProperty.call(desc, 'value') && typeof desc.get === 'function') {
                    seenNames.add(key);
                    protoGetters.push({ key, desc });
                }
            }
            proto = Object.getPrototypeOf(proto);
        }

        const findErrorDesc = (targetKey) => {
            if (Object.prototype.hasOwnProperty.call(current, targetKey)) {
                return Object.getOwnPropertyDescriptor(current, targetKey);
            }
            return protoGetters.find(item => item.key === targetKey)?.desc;
        };

        const causeDesc = findErrorDesc('cause');
        if (causeDesc) {
            const causeRead = safeGetProperty(current, 'cause');
            if (causeRead.ok && causeRead.value !== undefined) {
                record.hasCause = true;
                record.causeEnumerable = Boolean(causeDesc.enumerable);
                record.causeEntry = inspectValue(causeRead.value, record);
            }
        }

        let skipErrorsKey = false;
        const errorsDesc = findErrorDesc('errors');
        if (errorsDesc) {
            const errorsRead = safeGetProperty(current, 'errors');
            if (!errorsRead.ok) {
                skipErrorsKey = true;
            } else if (Array.isArray(errorsRead.value)) {
                skipErrorsKey = true;
                record.hasOwnErrors = true;
                record.errorsEnumerable = Boolean(errorsDesc.enumerable);
                record.errorEntries = inspectArrayElements(errorsRead.value, record);
            }
        }

        const lowerKeys = new Set([
            ...ownNames.map(k => k.toLowerCase()),
            ...protoGetters.map(item => item.key.toLowerCase()),
        ]);
        for (const key of ownNames) {
            if (key === 'message' || key === 'stack' || key === 'name' || key === 'cause') {
                continue;
            }
            if (key === 'errors' && skipErrorsKey) {
                continue;
            }
            inspectObjectProperty(current, key, lowerKeys, record);
        }
        for (const { key, desc } of protoGetters) {
            if (key === 'message' || key === 'stack' || key === 'name' || key === 'cause') {
                continue;
            }
            if (key === 'errors' && skipErrorsKey) {
                continue;
            }
            inspectObjectProperty(current, key, lowerKeys, record, desc);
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
                if (Object.prototype.hasOwnProperty.call(record.entries, i)) {
                    record.clone[i] = resolveEntry(record.entries[i]);
                }
            }
            for (const prop of record.props) {
                if (prop.setterOnlyDesc) {
                    Object.defineProperty(record.clone, prop.key, prop.setterOnlyDesc);
                } else {
                    Object.defineProperty(record.clone, prop.key, {
                        value: resolveEntry(prop.entry),
                        enumerable: prop.enumerable,
                        writable: prop.writable,
                        configurable: prop.configurable,
                    });
                }
            }
            continue;
        }
        if (record.nodeKind === 'object') {
            for (const prop of record.props) {
                if (prop.setterOnlyDesc) {
                    Object.defineProperty(record.clone, prop.key, prop.setterOnlyDesc);
                } else {
                    Object.defineProperty(record.clone, prop.key, {
                        value: resolveEntry(prop.entry),
                        enumerable: prop.enumerable,
                        writable: prop.writable,
                        configurable: prop.configurable,
                    });
                }
            }
            continue;
        }

        const { clone } = record;
        clone.name = record.redactedName;
        if (typeof record.redactedStack === 'string') {
            clone.stack = record.redactedStack;
        }
        if (record.hasCause) {
            Object.defineProperty(clone, 'cause', {
                value: resolveEntry(record.causeEntry),
                writable: true,
                enumerable: record.causeEnumerable,
                configurable: true,
            });
        }
        if (record.hasOwnErrors) {
            const resolvedErrors = new Array(record.errorEntries.length);
            for (let i = 0; i < record.errorEntries.length; i += 1) {
                if (Object.prototype.hasOwnProperty.call(record.errorEntries, i)) {
                    resolvedErrors[i] = resolveEntry(record.errorEntries[i]);
                }
            }
            if (record.isAggregate || !record.errorsEnumerable) {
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
        for (const prop of record.props) {
            Object.defineProperty(clone, prop.key, {
                value: resolveEntry(prop.entry),
                enumerable: prop.enumerable,
                writable: true,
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
