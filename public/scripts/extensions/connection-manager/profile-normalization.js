// SPDX-License-Identifier: AGPL-3.0-or-later

import { MANUAL_RESPONSES_PROFILE_FIELDS } from '../../lib/chatgpt-plan.js';
import {
    CHAT_PROVIDER_CONNECTION_PROFILE_KEYS,
    CHAT_SOURCE_API_URL_FIELDS,
    resolveChatSourceFromAlias,
} from '../../lib/connection-field-registry.js';

// Commands that can record an empty value into the profile
export const ALLOW_EMPTY = [
    'api-url',
    'stop-strings',
    'start-reply-with',
    'reasoning-template',
    'additional-parameters',
    'custom-include-body',
    'custom-exclude-body',
    'custom-include-headers',
];

export const CC_COMMANDS = [
    'api',
    // Keep duplicated API application for legacy command sequencing consistency.
    'api',
    'proxy',
    'base-url',
    'custom-include-body',
    'custom-exclude-body',
    'custom-include-headers',
    'additional-parameters',
    'api-url',
    ...CHAT_PROVIDER_CONNECTION_PROFILE_KEYS,
    'secret-id',
    'custom-models',
    'model',
    'stop-strings',
    'start-reply-with',
    'reasoning-template',
    'prompt-post-processing',
    'function-calling-plain-text',
    'function-calling-plain-text-error-retry',
    'function-calling-plain-text-error-retry-max-attempts',
    'claude-enable-system-prompt-cache',
    'claude-extended-ttl',
    'claude-caching-at-depth',
    'gemini-enable-system-prompt-cache',
    'gemini-enable-history-cache',
    'gemini-cache-keep-recent-turns',
    'openrouter-providers',
    'openrouter-quantizations',
    'openrouter-allow-fallbacks',
    'openrouter-use-fallback',
    'openrouter-middleout',
];

export const TC_COMMANDS = [
    'api',
    'api-url',
    'secret-id',
    'preset',
    'model',
    'sysprompt',
    'sysprompt-state',
    'instruct',
    'context',
    'instruct-state',
    'tokenizer',
    'stop-strings',
    'start-reply-with',
    'reasoning-template',
];

// Pure-data fields stored on embedding-mode profiles. These are NOT slash commands —
// embedding profiles are not "applied" globally; consumers look them up by id and
// hand them to the EmbeddingService. The list is used by normalization.
export const EMBED_COMMANDS = [
    'source',
    'model',
    'api-url',
    'proxy-password',
    'secret-id',
    // Per-provider knobs:
    'jina-late-chunking',
    'jina-dimensions',
    'jina-task',
    'ollama-keep',
    'siliconflow-endpoint',
    'workers-ai-account-id',
    'vertexai-region',
    'vertexai-auth-mode',
    'vertexai-express-project-id',
];

// Pure-data fields stored on rerank-mode profiles.
export const RERANK_COMMANDS = [
    'source',
    'model',
    'api-url',
    'proxy-password',
    'secret-id',
];

/**
 * Return the ordered command/field list owned by a connection profile mode.
 * @param {string} mode
 * @returns {string[]}
 */
export function getCommandsForMode(mode) {
    switch (mode) {
        case 'cc': return CC_COMMANDS;
        case 'tc': return TC_COMMANDS;
        case 'embed': return EMBED_COMMANDS;
        case 'rerank': return RERANK_COMMANDS;
        default: return TC_COMMANDS;
    }
}

/**
 * Resolve the canonical mode (`cc` | `tc` | `embed` | `rerank`) of a profile.
 * @param {any} profile
 * @param {{ connectApiMap?: Record<string, any>, mainApi?: string }} [context]
 * @returns {'cc'|'tc'|'embed'|'rerank'}
 */
export function resolveProfileMode(profile, { connectApiMap = {}, mainApi = '' } = {}) {
    const explicitMode = String(profile?.mode || '').trim().toLowerCase();
    if (explicitMode === 'cc' || explicitMode === 'tc' || explicitMode === 'embed' || explicitMode === 'rerank') {
        return explicitMode;
    }

    const apiAlias = String(profile?.api || '').trim().toLowerCase();
    const selectedApi = String(connectApiMap?.[apiAlias]?.selected || '').trim().toLowerCase();
    if (selectedApi === 'openai') {
        return 'cc';
    }
    if (selectedApi) {
        return 'tc';
    }

    return mainApi === 'openai' ? 'cc' : 'tc';
}

// Canonical per-profile cc defaults shared across normalization, profile
// creation, and isolated request resolution so switching profiles or invoking
// background requests never inherits stale values from active oai_settings.
export const CC_PROFILE_DEFAULTS = Object.freeze({
    'api-url': '',
    'stop-strings': '[]',
    'start-reply-with': '',
    'reasoning-template': '',
    'prompt-post-processing': 'none',
    'function-calling-plain-text': 'false',
    'function-calling-plain-text-error-retry': 'false',
    'function-calling-plain-text-error-retry-max-attempts': '3',
    'claude-enable-system-prompt-cache': 'false',
    'claude-extended-ttl': 'false',
    'claude-caching-at-depth': '-1',
    'gemini-enable-system-prompt-cache': 'false',
    'gemini-enable-history-cache': 'false',
    'gemini-cache-keep-recent-turns': '2',
    'openrouter-providers': '[]',
    'openrouter-quantizations': '[]',
    'openrouter-allow-fallbacks': 'true',
    'openrouter-use-fallback': 'false',
    'openrouter-middleout': 'on',
    'custom-models': '[]',
    'additional-parameters': '',
    'custom-include-body': '',
    'custom-exclude-body': '',
    'custom-include-headers': '',
});

const LEGACY_CREDENTIAL_HEADER_KEY_RE = /(?:^|[[,{]\s*|\r?\n\s*)(?:-\s*)?["']?(?:authorization|x-api-key|api-key|x-goog-api-key)["']?\s*:\s*([^\r\n,}\]]+)/gi;

/**
 * Returns true when an additional-parameters mapping contains at least one non-empty YAML field.
 * @param {unknown} parameters
 * @returns {boolean}
 */
export function hasAdditionalParametersValue(parameters) {
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
        return false;
    }
    return ['include_body', 'exclude_body', 'include_headers'].some(
        (field) => typeof parameters[field] === 'string' && parameters[field].trim().length > 0,
    );
}

/**
 * Detects whether a legacy `custom-include-headers` YAML/JSON snippet supplies an explicit
 * upstream credential header (`authorization`, `x-api-key`, `api-key`, `x-goog-api-key`).
 * @param {unknown} rawYaml
 * @returns {boolean}
 */
export function hasLegacySelfSuppliedAuthHeader(rawYaml) {
    if (typeof rawYaml !== 'string' || !rawYaml.trim()) {
        return false;
    }
    LEGACY_CREDENTIAL_HEADER_KEY_RE.lastIndex = 0;
    let match;
    while ((match = LEGACY_CREDENTIAL_HEADER_KEY_RE.exec(rawYaml)) !== null) {
        const rawVal = match[1].replace(/\s+#.*$/, '').trim();
        if (!rawVal || /^["']\s*["']$/.test(rawVal) || /^(?:null|~)$/i.test(rawVal)) {
            continue;
        }
        return true;
    }
    return false;
}

/**
 * Resolves a Connection Profile's `additional-parameters`, falling back to legacy beta.1
 * top-level `custom-include-*` fields when `additional-parameters` is missing or empty
 * (unless the legacy profile relies on self-supplied credential headers without a `secret-id`).
 *
 * @param {Record<string, any> | null | undefined} profile
 * @param {{ strictJson?: boolean, includeLegacyCustomFields?: boolean }} [options]
 * @returns {{ include_body: string, exclude_body: string, include_headers: string }}
 */
export function resolveProfileAdditionalParameters(
    profile,
    { strictJson = false, includeLegacyCustomFields = true } = {},
) {
    const empty = { include_body: '', exclude_body: '', include_headers: '' };
    if (!profile || typeof profile !== 'object') {
        return empty;
    }

    const profileLabel = profile.name || profile.id || 'unknown';
    const saved = profile['additional-parameters'];
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        const normalized = {
            include_body: String(saved.include_body ?? ''),
            exclude_body: String(saved.exclude_body ?? ''),
            include_headers: String(saved.include_headers ?? ''),
        };
        if (hasAdditionalParametersValue(normalized)) {
            return normalized;
        }
    } else if (typeof saved === 'string') {
        const trimmed = saved.trim();
        if (trimmed) {
            let parsed;
            try {
                parsed = JSON.parse(trimmed);
            } catch (error) {
                if (strictJson) {
                    throw new Error(
                        `Invalid JSON in connection profile "${profileLabel}" additional-parameters: ${error?.message || error}`,
                        { cause: error },
                    );
                }
                return empty;
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                if (strictJson) {
                    throw new Error(
                        `Invalid JSON in connection profile "${profileLabel}" additional-parameters: expected a JSON object.`,
                    );
                }
                return empty;
            }
            const normalized = {
                include_body: String(parsed.include_body ?? ''),
                exclude_body: String(parsed.exclude_body ?? ''),
                include_headers: String(parsed.include_headers ?? ''),
            };
            if (hasAdditionalParametersValue(normalized)) {
                return normalized;
            }
        }
    } else if (saved !== undefined && saved !== null && strictJson) {
        throw new Error(
            `Invalid JSON in connection profile "${profileLabel}" additional-parameters: expected a JSON object.`,
        );
    }

    if (!includeLegacyCustomFields) {
        return empty;
    }

    const legacy = {
        include_body: String(profile['custom-include-body'] ?? ''),
        exclude_body: String(profile['custom-exclude-body'] ?? ''),
        include_headers: String(profile['custom-include-headers'] ?? ''),
    };
    if (!hasAdditionalParametersValue(legacy)) {
        return empty;
    }

    const hasSecretId = Boolean(String(profile['secret-id'] || '').trim());
    if (!hasSecretId && hasLegacySelfSuppliedAuthHeader(legacy.include_headers)) {
        return empty;
    }

    return legacy;
}

/**
 * Parse a profile boolean field stored as boolean or string ('true'/'false').
 * Returns null when empty or unrecognized.
 * @param {unknown} value
 * @returns {boolean | null}
 */
export function parseProfileBoolean(value) {
    if (typeof value === 'boolean') {
        return value;
    }
    const normalized = String(value ?? '').trim().toLowerCase();
    if (!normalized) {
        return null;
    }
    if (['true', '1', 'yes', 'on'].includes(normalized)) {
        return true;
    }
    if (['false', '0', 'no', 'off'].includes(normalized)) {
        return false;
    }
    return null;
}

/**
 * Parse a positive integer profile knob (>= 1) without an arbitrary upper cap.
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseProfilePositiveInteger(value) {
    if (value === undefined || value === null || String(value).trim() === '') {
        return null;
    }
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
        return null;
    }
    return Math.max(1, Math.round(numeric));
}

/**
 * Clamp plain-text function-calling retry attempts to a positive integer (default 3).
 * @param {unknown} value
 * @returns {number}
 */
export function clampPlainTextRetryAttempts(value) {
    return parseProfilePositiveInteger(value) ?? 3;
}

/**
 * Clamp RPM limit to a non-negative integer (0 = unlimited).
 * @param {unknown} value
 * @returns {number}
 */
export function clampRpmLimit(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) {
        return 0;
    }
    return Math.floor(n);
}

/**
 * Coerce arbitrary input into a non-negative integer retry count (0 = disabled).
 * @param {unknown} value
 * @returns {number}
 */
export function clampMaxRetries(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.floor(n);
}

/**
 * Coerce arbitrary input into a positive number of seconds (0 = disabled).
 * @param {unknown} value
 * @returns {number}
 */
export function clampRequestTimeout(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n;
}

/**
 * Coerce arbitrary input into a non-negative integer auto-continue attempts count.
 * Non-numeric / NaN / negative -> 0 (disabled). No upper bound.
 * @param {unknown} value
 * @returns {number}
 */
export function clampAutoContinueMaxAttempts(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.floor(n);
}

/**
 * @typedef {number | { start: number, end: number }} WhitelistEntry
 * A whitelist entry is either a single HTTP status code (integer) or an
 * inclusive [start, end] range object.
 */

/**
 * Merge overlapping / touching ranges into a canonical sorted list.
 *
 * @param {Array<{ start: number, end: number }>} raw
 * @returns {WhitelistEntry[]}
 */
function collapseRetryStatusRanges(raw) {
    if (raw.length === 0) return [];

    /** @type {Array<{ start: number, end: number }>} */
    const rangePool = [];
    /** @type {number[]} */
    const singlePool = [];
    for (const r of raw) {
        if (r.start === r.end) singlePool.push(r.start);
        else rangePool.push({ start: r.start, end: r.end });
    }

    rangePool.sort((a, b) => a.start - b.start || a.end - b.end);
    /** @type {Array<{ start: number, end: number }>} */
    const mergedRanges = [];
    for (const r of rangePool) {
        const last = mergedRanges[mergedRanges.length - 1];
        if (last && r.start <= last.end + 1) {
            if (r.end > last.end) last.end = r.end;
        } else {
            mergedRanges.push({ start: r.start, end: r.end });
        }
    }

    const uniqueSingles = Array.from(new Set(singlePool)).sort((a, b) => a - b);

    const survivingSingles = [];
    for (const code of uniqueSingles) {
        let absorbed = false;
        for (const range of mergedRanges) {
            if (code >= range.start - 1 && code <= range.end + 1) {
                if (code < range.start) range.start = code;
                if (code > range.end) range.end = code;
                absorbed = true;
                break;
            }
        }
        if (!absorbed) survivingSingles.push(code);
    }

    mergedRanges.sort((a, b) => a.start - b.start || a.end - b.end);
    /** @type {Array<{ start: number, end: number }>} */
    const finalRanges = [];
    for (const r of mergedRanges) {
        const last = finalRanges[finalRanges.length - 1];
        if (last && r.start <= last.end + 1) {
            if (r.end > last.end) last.end = r.end;
        } else {
            finalRanges.push({ start: r.start, end: r.end });
        }
    }

    /** @type {WhitelistEntry[]} */
    const combined = [];
    let si = 0, ri = 0;
    while (si < survivingSingles.length && ri < finalRanges.length) {
        if (survivingSingles[si] < finalRanges[ri].start) {
            combined.push(survivingSingles[si++]);
        } else {
            combined.push(finalRanges[ri++]);
        }
    }
    while (si < survivingSingles.length) combined.push(survivingSingles[si++]);
    while (ri < finalRanges.length) combined.push(finalRanges[ri++]);
    return combined;
}

/**
 * Parse a "retry status whitelist" input into a normalized, deduplicated,
 * sorted array of entries.
 *
 * @param {unknown} value
 * @returns {WhitelistEntry[]} sorted ascending by starting code
 */
export function parseRetryStatusWhitelist(value) {
    if (value === null || value === undefined) return [];

    /** @type {Array<{ start: number, end: number }>} */
    const ranges = [];

    /**
     * @param {string} token
     */
    function ingestToken(token) {
        if (!token) return;

        const hyphenParts = token.split('-');
        if (hyphenParts.length === 2) {
            const lo = Number(hyphenParts[0].trim());
            const hi = Number(hyphenParts[1].trim());
            if (!Number.isInteger(lo) || !Number.isInteger(hi)) return;
            if (lo < 100 || hi > 599) return;
            if (lo > hi) return;
            ranges.push({ start: lo, end: hi });
            return;
        }
        if (hyphenParts.length > 2) return;

        const n = Number(token);
        if (!Number.isFinite(n) || !Number.isInteger(n)) return;
        if (n < 100 || n > 599) return;
        ranges.push({ start: n, end: n });
    }

    if (Array.isArray(value)) {
        for (const raw of value) {
            if (raw && typeof raw === 'object'
                && Number.isInteger(/** @type {any} */(raw).start)
                && Number.isInteger(/** @type {any} */(raw).end)) {
                const lo = /** @type {any} */(raw).start;
                const hi = /** @type {any} */(raw).end;
                if (lo < 100 || hi > 599 || lo > hi) continue;
                ranges.push({ start: lo, end: hi });
                continue;
            }
            ingestToken(String(raw).trim());
        }
    } else {
        for (const raw of String(value).split(/[\s,;]+/)) {
            ingestToken(raw.trim());
        }
    }

    return collapseRetryStatusRanges(ranges);
}

/**
 * Format a normalized whitelist array back to display string.
 * @param {WhitelistEntry[] | null | undefined} entries
 * @returns {string}
 */
export function formatRetryStatusWhitelist(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return '';
    return entries.map(entry => {
        if (typeof entry === 'number') return String(entry);
        if (entry && Number.isInteger(entry.start) && Number.isInteger(entry.end)) {
            return entry.start === entry.end
                ? String(entry.start)
                : `${entry.start}-${entry.end}`;
        }
        return '';
    }).filter(Boolean).join(', ');
}

/**
 * Test whether an HTTP status code falls in the whitelist.
 * @param {number} status
 * @param {WhitelistEntry[] | null | undefined} entries
 * @returns {boolean}
 */
export function matchesWhitelist(status, entries) {
    if (!Array.isArray(entries) || entries.length === 0) return false;
    for (const entry of entries) {
        if (typeof entry === 'number') {
            if (entry === status) return true;
        } else if (entry && Number.isInteger(entry.start) && Number.isInteger(entry.end)) {
            if (status >= entry.start && status <= entry.end) return true;
        }
    }
    return false;
}

const SUPPORTED_PROXY_PROTOCOLS = new Set([
    'http:',
    'https:',
    'socks:',
    'socks4:',
    'socks4a:',
    'socks5:',
    'socks5h:',
    'pac+data:',
    'pac+file:',
    'pac+ftp:',
    'pac+http:',
    'pac+https:',
]);

/**
 * Trim and validate a network proxy URL. Empty input means "use global proxy".
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeNetworkProxyUrl(value) {
    const raw = String(value ?? '').trim();
    if (!raw) {
        return '';
    }

    let parsed;
    try {
        parsed = new URL(raw);
    } catch {
        throw new Error(`Invalid proxy URL: ${raw}`);
    }

    if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol)) {
        throw new Error(`Unsupported proxy protocol: ${parsed.protocol}`);
    }

    return raw;
}

/**
 * Parse a JSON-encoded or array string list stored on a profile.
 * @param {unknown} value
 * @returns {string[] | null}
 */
export function parseProfileStringList(value) {
    if (Array.isArray(value)) {
        return value.map(item => String(item));
    }
    const raw = String(value ?? '').trim();
    if (!raw) {
        return [];
    }
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.map(item => String(item)) : null;
    } catch {
        return null;
    }
}

/**
 * Resolve all per-profile cc knobs into strongly typed values with canonical
 * defaults from CC_PROFILE_DEFAULTS so isolated request builders never let
 * global oai_settings bleed into another profile.
 * @param {Record<string, any>} profile
 */
export function resolveChatProfileKnobs(profile) {
    const source = profile && typeof profile === 'object' ? profile : {};

    const rawPostProcessing = String(source['prompt-post-processing'] ?? '').trim().toLowerCase();
    const customPromptPostProcessing = !rawPostProcessing || rawPostProcessing === 'none'
        ? ''
        : rawPostProcessing;

    const plainTextFunctionCalling = parseProfileBoolean(source['function-calling-plain-text']) ?? false;
    const plainTextFunctionCallingErrorRetry = parseProfileBoolean(source['function-calling-plain-text-error-retry']) ?? false;
    const plainTextFunctionCallingErrorRetryMaxAttempts = clampPlainTextRetryAttempts(
        source['function-calling-plain-text-error-retry-max-attempts'],
    );

    const claudeEnableSystemPromptCache = parseProfileBoolean(source['claude-enable-system-prompt-cache']) ?? false;
    const claudeExtendedTtl = parseProfileBoolean(source['claude-extended-ttl']) ?? false;
    const rawDepth = source['claude-caching-at-depth'];
    const parsedDepth = (rawDepth !== undefined && rawDepth !== null && String(rawDepth).trim() !== '')
        ? Number(rawDepth)
        : NaN;
    const claudeCachingAtDepth = Number.isInteger(parsedDepth)
        ? (parsedDepth < 0 ? -1 : parsedDepth)
        : -1;

    const geminiEnableSystemPromptCache = parseProfileBoolean(source['gemini-enable-system-prompt-cache']) ?? false;
    const geminiEnableHistoryCache = parseProfileBoolean(source['gemini-enable-history-cache']) ?? false;
    let geminiCacheKeepRecentTurns = 2;
    if (Object.hasOwn(source, 'gemini-cache-keep-recent-turns')
        && source['gemini-cache-keep-recent-turns'] !== undefined
        && source['gemini-cache-keep-recent-turns'] !== null
        && String(source['gemini-cache-keep-recent-turns']).trim() !== '') {
        const turns = Number(source['gemini-cache-keep-recent-turns']);
        if (!Number.isInteger(turns) || turns < 1) {
            throw new Error('Gemini history cache: uncached turns must be a positive integer.');
        }
        geminiCacheKeepRecentTurns = turns;
    }

    const openrouterProviders = parseProfileStringList(source['openrouter-providers']) ?? [];
    const openrouterQuantizations = parseProfileStringList(source['openrouter-quantizations']) ?? [];
    const openrouterAllowFallbacks = parseProfileBoolean(source['openrouter-allow-fallbacks']) ?? true;
    const openrouterUseFallback = parseProfileBoolean(source['openrouter-use-fallback']) ?? false;
    const rawMiddleout = String(source['openrouter-middleout'] ?? '').trim().toLowerCase();
    const openrouterMiddleout = ['auto', 'on', 'off'].includes(rawMiddleout) ? rawMiddleout : 'on';

    return {
        customPromptPostProcessing,
        plainTextFunctionCalling,
        plainTextFunctionCallingErrorRetry,
        plainTextFunctionCallingErrorRetryMaxAttempts,
        claudeEnableSystemPromptCache,
        claudeExtendedTtl,
        claudeCachingAtDepth,
        geminiEnableSystemPromptCache,
        geminiEnableHistoryCache,
        geminiCacheKeepRecentTurns,
        openrouterProviders,
        openrouterQuantizations,
        openrouterAllowFallbacks,
        openrouterUseFallback,
        openrouterMiddleout,
        customIncludeBody: String(source['custom-include-body'] ?? ''),
        customExcludeBody: String(source['custom-exclude-body'] ?? ''),
        customIncludeHeaders: String(source['custom-include-headers'] ?? ''),
    };
}

// Legacy cc proxy snapshot fields stay outside CC_COMMANDS (never executed as
// slash commands) while remaining protected from foreign-mode stripping because
// EMBED_COMMANDS/RERANK_COMMANDS also declare proxy-password.
const CC_PRESERVED_FIELDS = new Set(['proxy-url', 'proxy-password']);

/**
 * Normalize a persisted connection profile in place.
 * @param {any} profile
 * @param {{ connectApiMap?: Record<string, any>, mainApi?: string }} [context]
 * @returns {boolean} True if any field on `profile` was modified
 */
export function normalizeConnectionProfile(profile, context = {}) {
    if (!profile || typeof profile !== 'object') {
        return false;
    }

    let mutated = false;
    const nextMode = resolveProfileMode(profile, context);
    if (profile.mode !== nextMode) {
        profile.mode = nextMode;
        mutated = true;
    }

    const activeCommands = new Set(getCommandsForMode(nextMode));

    if (Object.hasOwn(profile, 'exclude')) {
        delete profile.exclude;
        mutated = true;
    }

    // Clean up legacy empty stop-strings and ghost api-url values without
    // writing undeclared CC_PROFILE_DEFAULTS fields onto persisted profiles.
    // Profile-switch resets are computed at command execution time instead.
    if (nextMode === 'cc') {
        if (profile['stop-strings'] === '') {
            profile['stop-strings'] = '[]';
            mutated = true;
        }
        const chatSource = resolveChatSourceFromAlias(profile.api, { connectApiMap: context.connectApiMap });
        if (chatSource && !Object.hasOwn(CHAT_SOURCE_API_URL_FIELDS, chatSource) && String(profile['api-url'] ?? '').trim()) {
            delete profile['api-url'];
            mutated = true;
        }
        if (chatSource && chatSource !== 'openai_responses' && Object.hasOwn(profile, 'responses-auth')) {
            delete profile['responses-auth'];
            mutated = true;
        }
        // Plan profiles must never re-acquire manual connection defaults on load.
        if (chatSource === 'openai_responses' && profile['responses-auth'] === 'chatgpt') {
            for (const field of MANUAL_RESPONSES_PROFILE_FIELDS) {
                if (!Object.hasOwn(profile, field)) continue;
                delete profile[field];
                mutated = true;
            }
        }
    } else if (profile['stop-strings'] === '') {
        delete profile['stop-strings'];
        mutated = true;
    }

    if (Object.hasOwn(profile, 'regex-preset')) {
        delete profile['regex-preset'];
        mutated = true;
    }

    // Strip fields belonging to other modes. Use the union of all foreign-mode fields.
    const allModes = ['cc', 'tc', 'embed', 'rerank'];
    const foreignFields = new Set();
    for (const m of allModes) {
        if (m === nextMode) continue;
        for (const f of getCommandsForMode(m)) {
            if (activeCommands.has(f)) continue;
            if (nextMode === 'cc' && CC_PRESERVED_FIELDS.has(f)) continue;
            foreignFields.add(f);
        }
    }

    for (const field of foreignFields) {
        if (Object.hasOwn(profile, field)) {
            delete profile[field];
            mutated = true;
        }
    }

    return mutated;
}

/**
 * Decide whether a slash-command field on `profile` should execute during
 * profile application, and with what argument / force flag.
 * For `cc` profiles, omitted fields with a canonical reset default in
 * `CC_PROFILE_DEFAULTS` resolve to that default at execution time instead of
 * mutating persisted profile objects in place.
 * @param {any} profile
 * @param {string} command
 * @param {{ mode?: string, hasApi?: boolean }} [options]
 * @returns {{ skip: true } | { skip: false, argument: any, forceEmpty: boolean }}
 */
export function resolveProfileCommandExecution(profile, command, { mode = '', hasApi = undefined } = {}) {
    const resolvedMode = String(mode || profile?.mode || '').trim().toLowerCase();
    const hasExplicitValue = profile != null
        && typeof profile === 'object'
        && profile[command] !== undefined
        && profile[command] !== null;

    let argument;
    if (hasExplicitValue) {
        argument = profile[command];
    } else if (resolvedMode === 'cc' && Object.hasOwn(CC_PROFILE_DEFAULTS, command)) {
        // Partial CC profiles that declare neither `api` nor `api-url` must not
        // clear the active chat's provider API URL (such as `custom_url`).
        const profileHasApi = hasApi !== undefined
            ? Boolean(hasApi)
            : Boolean(String(profile?.api || '').trim());
        if (command === 'api-url' && !profileHasApi) {
            return { skip: true };
        }
        argument = CC_PROFILE_DEFAULTS[command];
    } else {
        argument = undefined;
    }

    const allowEmpty = ALLOW_EMPTY.includes(command);
    if (!argument && !(allowEmpty && argument === '')) {
        return { skip: true };
    }
    return {
        skip: false,
        argument,
        forceEmpty: allowEmpty,
    };
}

/**
 * Resolve a legacy reverse-proxy URL and password from a connection profile and
 * the top-level `proxies` preset list. Ignores the empty `'None'` sentinel
 * preset whenever inline `'proxy-url'` or `'proxy-password'` snapshot fields
 * are present on the profile.
 *
 * @param {Record<string, any> | null | undefined} profile
 * @param {any[] | null} [proxyPresets]
 * @returns {{ url: string, password: string, fromPreset: boolean }}
 */
export function resolveLegacyProxyEntry(profile, proxyPresets = null) {
    const proxyUrl = String(profile?.['proxy-url'] || '').trim();
    const proxyPassword = String(profile?.['proxy-password'] || '');
    const proxyName = String(profile?.proxy || '').trim();
    const presetList = Array.isArray(proxyPresets) ? proxyPresets : null;
    const proxyPreset = proxyName && presetList
        ? presetList.find((item) => String(item?.name || '').trim() === proxyName) || null
        : null;
    if (proxyPreset) {
        const presetUrl = String(proxyPreset.url || '').trim();
        const presetPassword = String(proxyPreset.password || '');
        if (proxyName !== 'None' || (!proxyUrl && !proxyPassword)) {
            return { url: presetUrl, password: presetPassword, fromPreset: true };
        }
    }
    return { url: proxyUrl, password: proxyPassword, fromPreset: false };
}
