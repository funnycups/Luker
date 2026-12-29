import bytes from 'bytes';
import ipMatching from 'ip-matching';
import { normalizeWhitelistHost } from './import-whitelist.js';
import { SUPPORTED_PROXY_PROTOCOLS, validateSupportedProxyUrl } from './request-proxy.js';

/**
 * @typedef {'boolean' | 'integer' | 'string' | 'enum' | 'tribool' | 'stringList' | 'hostList' | 'hostPatternList' | 'ipPatternList' | 'proxyUrl' | 'byteSizeOrZero'} RuntimeConfigFieldType
 */

/**
 * @typedef {object} RuntimeConfigFieldConstraints
 * @property {number} [min]
 * @property {number} [max]
 * @property {readonly number[]} [allowValues]
 * @property {readonly (string | number)[]} [values]
 * @property {boolean} [nonEmpty]
 * @property {boolean} [allowWildcard]
 * @property {boolean} [allowAuto]
 */

/**
 * @typedef {object} RuntimeConfigField
 * @property {string} key
 * @property {readonly string[]} path
 * @property {string} section
 * @property {RuntimeConfigFieldType} type
 * @property {unknown} defaultValue
 * @property {'live' | 'restart'} applyMode
 * @property {boolean} [sensitive]
 * @property {RuntimeConfigFieldConstraints} [constraints]
 * @property {readonly string[]} [cliFlags]
 */

/** @type {ReadonlyArray<{ id: string }>} */
export const RUNTIME_CONFIG_SECTIONS = Object.freeze([
    Object.freeze({ id: 'imports' }),
    Object.freeze({ id: 'network' }),
    Object.freeze({ id: 'security' }),
    Object.freeze({ id: 'extensions' }),
    Object.freeze({ id: 'providers' }),
    Object.freeze({ id: 'performance' }),
]);

/**
 * Strict format gate run before `bytes.parse()`, which otherwise falls back to
 * `parseInt(val, 10)` and silently accepts malformed suffixes such as `"10x"`.
 */
const BYTE_SIZE_INTEGER_BYTES_RE = /^\d+(?: *b)?$/i;
const BYTE_SIZE_SCALED_UNIT_RE = /^\d+(?:\.\d+)? *(?:kb|mb|gb|tb|pb)$/i;

/**
 * Freezes a field definition and its nested metadata arrays/objects.
 * @param {Omit<RuntimeConfigField, 'path'>} spec
 * @returns {RuntimeConfigField}
 */
function defineField(spec) {
    const constraints = spec.constraints
        ? Object.freeze({
            ...spec.constraints,
            ...(spec.constraints.allowValues ? { allowValues: Object.freeze([...spec.constraints.allowValues]) } : {}),
            ...(spec.constraints.values ? { values: Object.freeze([...spec.constraints.values]) } : {}),
        })
        : undefined;
    const defaultValue = Array.isArray(spec.defaultValue)
        ? Object.freeze([...spec.defaultValue])
        : spec.defaultValue;
    return Object.freeze({
        key: spec.key,
        path: Object.freeze(spec.key.split('.')),
        section: spec.section,
        type: spec.type,
        defaultValue,
        applyMode: spec.applyMode,
        ...(spec.sensitive ? { sensitive: true } : {}),
        ...(constraints ? { constraints } : {}),
        ...(spec.cliFlags ? { cliFlags: Object.freeze([...spec.cliFlags]) } : {}),
    });
}

/** @type {ReadonlyArray<RuntimeConfigField>} */
export const RUNTIME_CONFIG_FIELDS = Object.freeze([
    // imports (4)
    defineField({
        key: 'whitelistImportDomains',
        section: 'imports',
        type: 'hostList',
        defaultValue: ['cdn.discordapp.com', 'files.catbox.moe', 'raw.githubusercontent.com'],
        applyMode: 'live',
    }),
    defineField({
        key: 'enableDownloadableTokenizers',
        section: 'imports',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'live',
    }),
    defineField({
        key: 'allowKeysExposure',
        section: 'imports',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'live',
    }),
    defineField({
        key: 'skipContentCheck',
        section: 'imports',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'restart',
    }),

    // network (19)
    defineField({
        key: 'requestProxy.enabled',
        section: 'network',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'restart',
        cliFlags: ['--requestProxyEnabled'],
    }),
    defineField({
        key: 'requestProxy.url',
        section: 'network',
        type: 'proxyUrl',
        defaultValue: 'socks5://username:password@example.com:1080',
        applyMode: 'restart',
        sensitive: true,
        cliFlags: ['--requestProxyUrl'],
    }),
    defineField({
        key: 'requestProxy.bypass',
        section: 'network',
        type: 'stringList',
        defaultValue: ['localhost', '127.0.0.1'],
        applyMode: 'restart',
        cliFlags: ['--requestProxyBypass'],
    }),
    defineField({
        key: 'listen',
        section: 'network',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'restart',
        cliFlags: ['--listen'],
    }),
    defineField({
        key: 'port',
        section: 'network',
        type: 'integer',
        defaultValue: 8000,
        applyMode: 'restart',
        constraints: { min: 1, max: 65535 },
        cliFlags: ['--port'],
    }),
    defineField({
        key: 'protocol.ipv4',
        section: 'network',
        type: 'tribool',
        defaultValue: true,
        applyMode: 'restart',
        cliFlags: ['--enableIPv4'],
    }),
    defineField({
        key: 'protocol.ipv6',
        section: 'network',
        type: 'tribool',
        defaultValue: false,
        applyMode: 'restart',
        cliFlags: ['--enableIPv6'],
    }),
    defineField({
        key: 'listenAddress.ipv4',
        section: 'network',
        type: 'string',
        defaultValue: '0.0.0.0',
        applyMode: 'restart',
        cliFlags: ['--listenAddressIPv4'],
    }),
    defineField({
        key: 'listenAddress.ipv6',
        section: 'network',
        type: 'string',
        defaultValue: '[::]',
        applyMode: 'restart',
        cliFlags: ['--listenAddressIPv6'],
    }),
    defineField({
        key: 'browserLaunch.enabled',
        section: 'network',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'restart',
        cliFlags: ['--browserLaunchEnabled', '--autorun'],
    }),
    defineField({
        key: 'browserLaunch.browser',
        section: 'network',
        type: 'enum',
        defaultValue: 'default',
        applyMode: 'restart',
        constraints: { values: ['default', 'chrome', 'firefox', 'edge'] },
    }),
    defineField({
        key: 'browserLaunch.hostname',
        section: 'network',
        type: 'string',
        defaultValue: 'auto',
        applyMode: 'restart',
        constraints: { nonEmpty: true },
        cliFlags: ['--browserLaunchHostname', '--autorunHostname'],
    }),
    defineField({
        key: 'browserLaunch.port',
        section: 'network',
        type: 'integer',
        defaultValue: -1,
        applyMode: 'restart',
        constraints: { allowValues: [-1], min: 1, max: 65535 },
        cliFlags: ['--browserLaunchPort', '--autorunPortOverride'],
    }),
    defineField({
        key: 'browserLaunch.avoidLocalhost',
        section: 'network',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'restart',
        cliFlags: ['--browserLaunchAvoidLocalhost', '--avoidLocalhost'],
    }),
    defineField({
        key: 'forwardedHeaders.xRealIp',
        section: 'network',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'live',
    }),
    defineField({
        key: 'forwardedHeaders.xForwardedFor',
        section: 'network',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'live',
    }),
    defineField({
        key: 'forwardedHeaders.cfConnectingIp',
        section: 'network',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'live',
    }),
    defineField({
        key: 'forwardedHeaders.requireTrustedProxy',
        section: 'network',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'live',
    }),
    defineField({
        key: 'forwardedHeaders.trustedProxies',
        section: 'network',
        type: 'ipPatternList',
        defaultValue: ['::1', '127.0.0.1'],
        applyMode: 'live',
        constraints: { allowWildcard: true },
    }),

    // security (18)
    defineField({
        key: 'enableUserAccounts',
        section: 'security',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'restart',
    }),
    defineField({
        key: 'enableDiscreetLogin',
        section: 'security',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'live',
    }),
    defineField({
        key: 'sessionTimeout',
        section: 'security',
        type: 'integer',
        defaultValue: -1,
        applyMode: 'restart',
        constraints: { min: -1 },
    }),
    defineField({
        key: 'whitelistMode',
        section: 'security',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'restart',
        cliFlags: ['--whitelist'],
    }),
    defineField({
        key: 'whitelist',
        section: 'security',
        type: 'ipPatternList',
        defaultValue: ['::1', '127.0.0.1'],
        applyMode: 'restart',
    }),
    defineField({
        key: 'enableForwardedWhitelist',
        section: 'security',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'restart',
    }),
    defineField({
        key: 'whitelistDockerHosts',
        section: 'security',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'restart',
    }),
    defineField({
        key: 'basicAuthMode',
        section: 'security',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'restart',
        cliFlags: ['--basicAuthMode'],
    }),
    defineField({
        key: 'perUserBasicAuth',
        section: 'security',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'restart',
    }),
    defineField({
        key: 'basicAuthUser.username',
        section: 'security',
        type: 'string',
        defaultValue: 'user',
        applyMode: 'live',
    }),
    defineField({
        key: 'basicAuthUser.password',
        section: 'security',
        type: 'string',
        defaultValue: 'password',
        applyMode: 'live',
        sensitive: true,
    }),
    defineField({
        key: 'hostWhitelist.enabled',
        section: 'security',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'restart',
    }),
    defineField({
        key: 'hostWhitelist.scan',
        section: 'security',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'restart',
    }),
    defineField({
        key: 'hostWhitelist.hosts',
        section: 'security',
        type: 'hostPatternList',
        defaultValue: [],
        applyMode: 'restart',
    }),
    defineField({
        key: 'privateAddressWhitelist.mode',
        section: 'security',
        type: 'tribool',
        defaultValue: 'auto',
        applyMode: 'restart',
    }),
    defineField({
        key: 'privateAddressWhitelist.allowUnresolvedHosts',
        section: 'security',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'restart',
    }),
    defineField({
        key: 'privateAddressWhitelist.allowedRanges',
        section: 'security',
        type: 'ipPatternList',
        defaultValue: ['127.0.0.0/8', '::1/128'],
        applyMode: 'restart',
    }),
    defineField({
        key: 'sync.allowPrivateAddressesForUsers',
        section: 'security',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'live',
    }),

    // extensions (7)
    defineField({
        key: 'extensions.enabled',
        section: 'extensions',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'live',
    }),
    defineField({
        key: 'extensions.autoUpdate',
        section: 'extensions',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'live',
    }),
    defineField({
        key: 'extensions.models.autoDownload',
        section: 'extensions',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'live',
    }),
    defineField({
        key: 'enableServerPlugins',
        section: 'extensions',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'restart',
    }),
    defineField({
        key: 'enableServerPluginsAutoUpdate',
        section: 'extensions',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'restart',
    }),
    defineField({
        key: 'git.backend',
        section: 'extensions',
        type: 'enum',
        defaultValue: 'auto',
        applyMode: 'live',
        constraints: { values: ['auto', 'system', 'builtin'] },
    }),
    defineField({
        key: 'disableUpdateCheck',
        section: 'extensions',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'live',
    }),

    // providers (18)
    defineField({
        key: 'claude.enableSystemPromptCache',
        section: 'providers',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'live',
    }),
    defineField({
        key: 'claude.extendedTTL',
        section: 'providers',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'live',
    }),
    defineField({
        key: 'claude.cachingAtDepth',
        section: 'providers',
        type: 'integer',
        defaultValue: -1,
        applyMode: 'live',
        constraints: { min: -1 },
    }),
    defineField({
        key: 'claude.enableAdaptiveThinking',
        section: 'providers',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'live',
    }),
    defineField({
        key: 'gemini.apiVersion',
        section: 'providers',
        type: 'enum',
        defaultValue: 'v1beta',
        applyMode: 'live',
        constraints: { values: ['v1beta', 'v1alpha'] },
    }),
    defineField({
        key: 'gemini.thoughtSignatures',
        section: 'providers',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'live',
    }),
    defineField({
        key: 'gemini.enableSystemPromptCache',
        section: 'providers',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'live',
    }),
    defineField({
        key: 'gemini.enableHistoryCache',
        section: 'providers',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'live',
    }),
    defineField({
        key: 'gemini.cacheKeepRecentTurns',
        section: 'providers',
        type: 'integer',
        defaultValue: 2,
        applyMode: 'live',
        constraints: { min: 1 },
    }),
    defineField({
        key: 'gemini.image.personGeneration',
        section: 'providers',
        type: 'enum',
        defaultValue: 'allow_adult',
        applyMode: 'live',
        constraints: { values: ['', 'allow_adult', 'allow_all', 'dont_allow'] },
    }),
    defineField({
        key: 'ollama.keepAlive',
        section: 'providers',
        type: 'integer',
        defaultValue: -1,
        applyMode: 'live',
        constraints: { min: -1 },
    }),
    defineField({
        key: 'ollama.batchSize',
        section: 'providers',
        type: 'integer',
        defaultValue: -1,
        applyMode: 'live',
        constraints: { allowValues: [-1], min: 1 },
    }),
    defineField({
        key: 'openai.randomizeUserId',
        section: 'providers',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'live',
    }),
    defineField({
        key: 'openai.captionSystemPrompt',
        section: 'providers',
        type: 'string',
        defaultValue: '',
        applyMode: 'live',
    }),
    defineField({
        key: 'mistral.enablePrefix',
        section: 'providers',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'live',
    }),
    defineField({
        key: 'nanogpt.useDirectApi',
        section: 'providers',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'restart',
    }),
    defineField({
        key: 'deepl.formality',
        section: 'providers',
        type: 'enum',
        defaultValue: 'default',
        applyMode: 'live',
        constraints: { values: ['default', 'more', 'less', 'prefer_more', 'prefer_less'] },
    }),
    defineField({
        key: 'promptPlaceholder',
        section: 'providers',
        type: 'string',
        defaultValue: '[Start a new chat]',
        applyMode: 'live',
    }),

    // performance (14)
    defineField({
        key: 'uploads.maxFileSizeMb',
        section: 'performance',
        type: 'integer',
        defaultValue: 500,
        applyMode: 'restart',
        constraints: { min: 0 },
    }),
    defineField({
        key: 'thumbnails.enabled',
        section: 'performance',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'live',
    }),
    defineField({
        key: 'thumbnails.format',
        section: 'performance',
        type: 'enum',
        defaultValue: 'webp',
        applyMode: 'live',
        constraints: { values: ['webp', 'jpg', 'png'] },
    }),
    defineField({
        key: 'thumbnails.quality',
        section: 'performance',
        type: 'integer',
        defaultValue: 95,
        applyMode: 'live',
        constraints: { min: 1, max: 100 },
    }),
    defineField({
        key: 'performance.lazyLoadCharacters',
        section: 'performance',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'restart',
    }),
    defineField({
        key: 'performance.memoryCacheCapacity',
        section: 'performance',
        type: 'byteSizeOrZero',
        defaultValue: 'auto',
        applyMode: 'restart',
        constraints: { allowAuto: true },
    }),
    defineField({
        key: 'performance.useDiskCache',
        section: 'performance',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'restart',
    }),
    defineField({
        key: 'performance.bundleFrontend',
        section: 'performance',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'restart',
    }),
    defineField({
        key: 'performance.requestCompression.enabled',
        section: 'performance',
        type: 'boolean',
        defaultValue: false,
        applyMode: 'live',
    }),
    defineField({
        key: 'performance.requestCompression.minPayloadSize',
        section: 'performance',
        type: 'byteSizeOrZero',
        defaultValue: '256kb',
        applyMode: 'live',
    }),
    defineField({
        key: 'performance.requestCompression.maxPayloadSize',
        section: 'performance',
        type: 'byteSizeOrZero',
        defaultValue: '8mb',
        applyMode: 'live',
    }),
    defineField({
        key: 'performance.requestCompression.timeout',
        section: 'performance',
        type: 'integer',
        defaultValue: 4000,
        applyMode: 'live',
        constraints: { min: 1 },
    }),
    defineField({
        key: 'logging.enableAccessLog',
        section: 'performance',
        type: 'boolean',
        defaultValue: true,
        applyMode: 'restart',
    }),
    defineField({
        key: 'logging.minLogLevel',
        section: 'performance',
        type: 'enum',
        defaultValue: 0,
        applyMode: 'live',
        constraints: { values: [0, 1, 2, 3] },
    }),
]);

/** @type {ReadonlyMap<string, RuntimeConfigField>} */
export const RUNTIME_CONFIG_FIELD_MAP = new Map(
    RUNTIME_CONFIG_FIELDS.map(field => [field.key, field]),
);

function cloneDefaultValue(field) {
    return Array.isArray(field.defaultValue) ? [...field.defaultValue] : field.defaultValue;
}

/**
 * Normalizes a single `hostWhitelist.hosts` pattern: accepts bare hostnames
 * or `.subdomain.tld` suffixes and rejects schemes, ports, paths, spaces, and
 * empty labels.
 * @param {unknown} rawPattern
 * @returns {string}
 */
function normalizeHostPattern(rawPattern) {
    if (typeof rawPattern !== 'string') {
        return '';
    }
    const trimmed = rawPattern.trim();
    if (!trimmed || /[\s/?#@\\:]/.test(trimmed)) {
        return '';
    }
    if (trimmed.startsWith('.')) {
        if (trimmed.length === 1 || trimmed.startsWith('..')) {
            return '';
        }
        const base = trimmed.slice(1);
        if (base.includes('..')) {
            return '';
        }
        const normalizedBase = normalizeWhitelistHost(base);
        return normalizedBase ? `.${normalizedBase}` : '';
    }
    if (trimmed.includes('..')) {
        return '';
    }
    return normalizeWhitelistHost(trimmed);
}

/**
 * Formats integer constraint bounds into an actionable error clause.
 * @param {RuntimeConfigFieldConstraints | undefined} constraints
 * @returns {string}
 */
function formatIntegerConstraint(constraints) {
    if (!constraints) {
        return 'an integer';
    }
    const parts = [];
    if (constraints.allowValues && constraints.allowValues.length > 0) {
        parts.push(constraints.allowValues.join(', '));
    }
    if (constraints.min !== undefined && constraints.max !== undefined) {
        parts.push(`an integer between ${constraints.min} and ${constraints.max}`);
    } else if (constraints.min !== undefined) {
        parts.push(`an integer >= ${constraints.min}`);
    } else if (constraints.max !== undefined) {
        parts.push(`an integer <= ${constraints.max}`);
    } else if (parts.length === 0) {
        parts.push('an integer');
    }
    return parts.join(' or ');
}

function dedupeStrings(items) {
    const result = [];
    const seen = new Set();
    for (const item of items) {
        if (!seen.has(item)) {
            seen.add(item);
            result.push(item);
        }
    }
    return result;
}

function normalizeDiskList(raw, normalizeItem) {
    if (!Array.isArray(raw)) {
        return raw;
    }
    const result = [];
    const seen = new Set();
    for (const entry of raw) {
        if (typeof entry !== 'string') {
            result.push(entry);
            continue;
        }
        const normalized = normalizeItem(entry);
        const value = normalized || entry.trim();
        if (!seen.has(value)) {
            seen.add(value);
            result.push(value);
        }
    }
    return result;
}

/**
 * Reads an existing `config.yaml` value for a managed field, falling back to a
 * cloned `defaultValue` only when the key is omitted (`undefined`) or `null`.
 * Unexpected corrupted value types are returned unchanged so validation can
 * surface them rather than masking corruption.
 * @param {RuntimeConfigField} field
 * @param {unknown} raw
 * @returns {unknown}
 */
export function normalizeDiskValue(field, raw) {
    if (raw === undefined || raw === null) {
        return cloneDefaultValue(field);
    }

    switch (field.type) {
        case 'tribool':
            if (typeof raw === 'boolean') {
                return raw;
            }
            if (typeof raw === 'string') {
                const lower = raw.trim().toLowerCase();
                if (lower === 'true') {
                    return true;
                }
                if (lower === 'false') {
                    return false;
                }
                if (lower === 'auto') {
                    return 'auto';
                }
            }
            return raw;
        case 'hostList':
            return normalizeDiskList(raw, normalizeWhitelistHost);
        case 'hostPatternList':
            return normalizeDiskList(raw, normalizeHostPattern);
        case 'stringList':
        case 'ipPatternList':
            return normalizeDiskList(raw, entry => entry.trim());
        case 'proxyUrl':
            return typeof raw === 'string' ? raw.trim() : raw;
        case 'byteSizeOrZero':
            if (typeof raw === 'string') {
                const trimmed = raw.trim();
                if (field.constraints?.allowAuto && trimmed.toLowerCase() === 'auto') {
                    return 'auto';
                }
                return trimmed;
            }
            if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
                return String(raw === 0 ? 0 : raw);
            }
            return raw;
        default:
            return raw;
    }
}

/**
 * Strictly validates and normalizes a candidate field value without silent
 * clamping or fallback coercion.
 * @param {RuntimeConfigField} field
 * @param {unknown} raw
 * @returns {{ ok: true, value: unknown } | { ok: false, error: string }}
 */
export function validateFieldValue(field, raw) {
    switch (field.type) {
        case 'boolean':
            if (typeof raw !== 'boolean') {
                return { ok: false, error: `${field.key} must be a boolean.` };
            }
            return { ok: true, value: raw };

        case 'tribool':
            if (raw !== true && raw !== false && raw !== 'auto') {
                return { ok: false, error: `${field.key} must be true, false, or "auto".` };
            }
            return { ok: true, value: raw };

        case 'integer': {
            if (typeof raw !== 'number' || !Number.isInteger(raw)) {
                return { ok: false, error: `${field.key} must be ${formatIntegerConstraint(field.constraints)}.` };
            }
            const value = raw === 0 ? 0 : raw;
            const constraints = field.constraints;
            if (constraints?.allowValues?.includes(value)) {
                return { ok: true, value };
            }
            if (constraints?.min !== undefined && value < constraints.min) {
                return { ok: false, error: `${field.key} must be ${formatIntegerConstraint(constraints)}.` };
            }
            if (constraints?.max !== undefined && value > constraints.max) {
                return { ok: false, error: `${field.key} must be ${formatIntegerConstraint(constraints)}.` };
            }
            return { ok: true, value };
        }

        case 'string': {
            if (typeof raw !== 'string') {
                return { ok: false, error: `${field.key} must be a string.` };
            }
            if (field.constraints?.nonEmpty) {
                const trimmed = raw.trim();
                if (!trimmed) {
                    return { ok: false, error: `${field.key} must be a non-empty string.` };
                }
                return { ok: true, value: trimmed };
            }
            return { ok: true, value: raw };
        }

        case 'enum': {
            const allowed = field.constraints?.values ?? [];
            if (!allowed.includes(raw)) {
                const formatted = allowed.map(value => JSON.stringify(value)).join(', ');
                return { ok: false, error: `${field.key} must be one of: ${formatted}.` };
            }
            return { ok: true, value: raw };
        }

        case 'proxyUrl': {
            if (typeof raw !== 'string') {
                return { ok: false, error: `${field.key} must be a string.` };
            }
            const trimmed = raw.trim();
            if (!trimmed) {
                return { ok: true, value: '' };
            }
            const validated = validateSupportedProxyUrl(trimmed);
            if (!validated) {
                return {
                    ok: false,
                    error: `${field.key} must be a valid proxy URL using a supported protocol (${SUPPORTED_PROXY_PROTOCOLS.join(', ')}).`,
                };
            }
            return { ok: true, value: validated };
        }

        case 'byteSizeOrZero': {
            const allowAuto = Boolean(field.constraints?.allowAuto);
            const expectedLabel = allowAuto
                ? '"auto", 0, or a non-negative byte size (for example, "256kb" or "100mb")'
                : '0 or a non-negative byte size (for example, "256kb" or "100mb")';
            if (typeof raw === 'number') {
                if (!Number.isInteger(raw) || raw < 0) {
                    return { ok: false, error: `${field.key} must be ${expectedLabel}.` };
                }
                return { ok: true, value: raw === 0 ? 0 : raw };
            }
            if (typeof raw !== 'string') {
                return { ok: false, error: `${field.key} must be ${expectedLabel}.` };
            }
            const trimmed = raw.trim();
            if (allowAuto && trimmed.toLowerCase() === 'auto') {
                return { ok: true, value: 'auto' };
            }
            if (!trimmed || (!BYTE_SIZE_INTEGER_BYTES_RE.test(trimmed) && !BYTE_SIZE_SCALED_UNIT_RE.test(trimmed))) {
                return { ok: false, error: `${field.key} must be ${expectedLabel}.` };
            }
            const parsed = bytes.parse(trimmed);
            if (parsed === null || !Number.isFinite(parsed) || parsed < 0) {
                return { ok: false, error: `${field.key} must be ${expectedLabel}.` };
            }
            return { ok: true, value: trimmed };
        }

        case 'hostList': {
            if (!Array.isArray(raw)) {
                return { ok: false, error: `${field.key} must be an array of hostnames.` };
            }
            const normalized = [];
            for (const entry of raw) {
                if (typeof entry !== 'string') {
                    return { ok: false, error: `${field.key} entries must be hostname strings.` };
                }
                const host = normalizeWhitelistHost(entry);
                if (!host) {
                    return {
                        ok: false,
                        error: `Invalid domain entry in ${field.key}: "${entry}". Expected a bare hostname without protocol, port, or path.`,
                    };
                }
                normalized.push(host);
            }
            return { ok: true, value: dedupeStrings(normalized) };
        }

        case 'stringList': {
            if (!Array.isArray(raw)) {
                return { ok: false, error: `${field.key} must be an array of strings.` };
            }
            const normalized = [];
            for (const entry of raw) {
                if (typeof entry !== 'string') {
                    return { ok: false, error: `${field.key} entries must be strings.` };
                }
                const trimmed = entry.trim();
                if (!trimmed) {
                    return { ok: false, error: `${field.key} entries must not be empty.` };
                }
                if (/\s/.test(trimmed)) {
                    return { ok: false, error: `Invalid entry in ${field.key}: "${entry}". Entries must not contain whitespace.` };
                }
                normalized.push(trimmed);
            }
            return { ok: true, value: dedupeStrings(normalized) };
        }

        case 'ipPatternList': {
            if (!Array.isArray(raw)) {
                return { ok: false, error: `${field.key} must be an array of IP patterns.` };
            }
            const normalized = [];
            for (const entry of raw) {
                if (typeof entry !== 'string') {
                    return { ok: false, error: `${field.key} entries must be IP pattern strings.` };
                }
                const trimmed = entry.trim();
                if (!trimmed) {
                    return { ok: false, error: `${field.key} entries must not be empty.` };
                }
                if (trimmed === '*' && field.constraints?.allowWildcard) {
                    normalized.push(trimmed);
                    continue;
                }
                try {
                    ipMatching.getMatch(trimmed);
                } catch (err) {
                    return {
                        ok: false,
                        error: `Invalid IP pattern in ${field.key}: "${trimmed}" (${err?.message || 'Invalid pattern'}).`,
                    };
                }
                normalized.push(trimmed);
            }
            return { ok: true, value: dedupeStrings(normalized) };
        }

        case 'hostPatternList': {
            if (!Array.isArray(raw)) {
                return { ok: false, error: `${field.key} must be an array of host patterns.` };
            }
            const normalized = [];
            for (const entry of raw) {
                if (typeof entry !== 'string') {
                    return { ok: false, error: `${field.key} entries must be host pattern strings.` };
                }
                const pattern = normalizeHostPattern(entry);
                if (!pattern) {
                    return {
                        ok: false,
                        error: `Invalid host pattern in ${field.key}: "${entry}". Expected a hostname or leading-dot subdomain pattern without protocol, port, path, or spaces.`,
                    };
                }
                normalized.push(pattern);
            }
            return { ok: true, value: dedupeStrings(normalized) };
        }

        default:
            throw new Error(`Unsupported runtime config field type: ${field.type}`);
    }
}

/**
 * Validates conditional cross-field requirements across the merged config map.
 * Startup crash-safety checks (`CONFIG_UNSAFE_NO_AUTH`, `CONFIG_UNSAFE_NO_PROTOCOL`)
 * live in `src/config-safety.js`.
 * @param {Record<string, unknown>} mergedValues
 * @returns {Record<string, string>} Field-keyed validation error messages
 */
export function validateCrossFieldRules(mergedValues) {
    /** @type {Record<string, string>} */
    const errors = {};

    if (mergedValues['requestProxy.enabled'] === true) {
        const rawUrl = mergedValues['requestProxy.url'];
        const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
        if (!url) {
            errors['requestProxy.url'] = 'requestProxy.url is required when requestProxy.enabled is true.';
        } else if (!validateSupportedProxyUrl(url)) {
            errors['requestProxy.url'] = `requestProxy.url must be a valid proxy URL using a supported protocol (${SUPPORTED_PROXY_PROTOCOLS.join(', ')}).`;
        }
    }

    if (mergedValues.listen === true) {
        const ipv4Enabled = (mergedValues['protocol.ipv4'] ?? RUNTIME_CONFIG_FIELD_MAP.get('protocol.ipv4').defaultValue) !== false;
        const ipv6Enabled = (mergedValues['protocol.ipv6'] ?? RUNTIME_CONFIG_FIELD_MAP.get('protocol.ipv6').defaultValue) !== false;

        if (ipv4Enabled) {
            const rawIpv4 = mergedValues['listenAddress.ipv4'];
            if (typeof rawIpv4 !== 'string' || !rawIpv4.trim()) {
                errors['listenAddress.ipv4'] = 'listenAddress.ipv4 is required when listen is enabled and protocol.ipv4 is not false.';
            }
        }
        if (ipv6Enabled) {
            const rawIpv6 = mergedValues['listenAddress.ipv6'];
            if (typeof rawIpv6 !== 'string' || !rawIpv6.trim()) {
                errors['listenAddress.ipv6'] = 'listenAddress.ipv6 is required when listen is enabled and protocol.ipv6 is not false.';
            }
        }
    }

    return errors;
}
