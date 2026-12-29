// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

export const DEFAULT_LUKER_URL = 'http://127.0.0.1:8000';

// RFC 9110 §5.6.2 HTTP field-name token characters
const HEADER_NAME_REGEX = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// Disallow ASCII control characters except HTAB (0x09) and reject non-Latin-1 (> 0xFF) ByteString values
// eslint-disable-next-line no-control-regex
const HEADER_VALUE_CONTROL_REGEX = /[\x00-\x08\x0A-\x1F\x7F]/;
const HEADER_VALUE_NON_LATIN1_REGEX = /[^\u0000-\u00FF]/;

function assertValidHeaderEntry(rawName, rawValue, sourceLabel) {
    const name = String(rawName ?? '').trim();
    if (!name || !HEADER_NAME_REGEX.test(name)) {
        throw new Error(`Invalid HTTP header name "${name}" in ${sourceLabel}`);
    }
    if (typeof rawValue !== 'string') {
        throw new Error(`HTTP header "${name}" in ${sourceLabel} must have a string value`);
    }
    const value = rawValue.trim();
    if (HEADER_VALUE_CONTROL_REGEX.test(value)) {
        throw new Error(`HTTP header "${name}" in ${sourceLabel} contains invalid control characters`);
    }
    if (HEADER_VALUE_NON_LATIN1_REGEX.test(value)) {
        throw new Error(`HTTP header "${name}" in ${sourceLabel} must contain only Latin-1 characters`);
    }
    return [name, value];
}

/**
 * Validate and deduplicate a plain header map (case-insensitive by name,
 * keeping the last occurrence's casing and value).
 *
 * @param {unknown} raw
 * @param {string} [sourceLabel]
 * @returns {Record<string, string>}
 */
export function normalizeHeadersObject(raw, sourceLabel = 'headers') {
    if (raw === undefined || raw === null) {
        return {};
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error(`Expected a JSON object for ${sourceLabel}`);
    }
    const entries = new Map();
    for (const [k, v] of Object.entries(raw)) {
        const [name, value] = assertValidHeaderEntry(k, v, sourceLabel);
        entries.set(name.toLowerCase(), [name, value]);
    }
    return Object.fromEntries([...entries.values()]);
}

/**
 * Parse repeatable CLI `"Name: Value"` header flags into a normalized map.
 *
 * @param {unknown} rawHeaders
 * @param {string} [sourceLabel]
 * @returns {Record<string, string>}
 */
export function parseHeaderFlags(rawHeaders, sourceLabel = '--header') {
    const list = Array.isArray(rawHeaders)
        ? rawHeaders
        : (rawHeaders !== undefined && rawHeaders !== null && rawHeaders !== '' ? [rawHeaders] : []);
    const entries = new Map();
    for (const item of list) {
        const str = String(item ?? '');
        const idx = str.indexOf(':');
        if (idx <= 0) {
            throw new Error(`Invalid header "${str}" in ${sourceLabel} (expected "Name: Value")`);
        }
        const [name, value] = assertValidHeaderEntry(str.slice(0, idx), str.slice(idx + 1), sourceLabel);
        entries.set(name.toLowerCase(), [name, value]);
    }
    return Object.fromEntries([...entries.values()]);
}

/**
 * Parse `LUKER_HEADERS` JSON object from the environment.
 *
 * @param {string | undefined} rawEnv
 * @returns {Record<string, string>}
 */
export function parseEnvHeaders(rawEnv) {
    const trimmed = String(rawEnv ?? '').trim();
    if (!trimmed) {
        return {};
    }
    let parsed;
    try {
        parsed = JSON.parse(trimmed);
    } catch (err) {
        throw new Error(`Invalid JSON in LUKER_HEADERS: ${err?.message || err}`);
    }
    return normalizeHeadersObject(parsed, 'LUKER_HEADERS');
}

/**
 * Merge header maps from lowest to highest precedence (case-insensitive by name).
 *
 * @param {...(Record<string, string> | null | undefined)} sources
 * @returns {Record<string, string>}
 */
export function mergeHeaders(...sources) {
    const merged = new Map();
    for (const src of sources) {
        if (!src || typeof src !== 'object' || Array.isArray(src)) {
            continue;
        }
        for (const [name, value] of Object.entries(src)) {
            if (value === undefined || value === null) continue;
            merged.set(String(name).toLowerCase(), [String(name), String(value)]);
        }
    }
    return Object.fromEntries([...merged.values()]);
}

/**
 * Return true when a header map already contains `targetName` (case-insensitive).
 *
 * @param {Record<string, string> | null | undefined} headers
 * @param {string} targetName
 * @returns {boolean}
 */
export function hasHeader(headers, targetName) {
    if (!headers || typeof headers !== 'object') return false;
    const lower = String(targetName || '').toLowerCase();
    return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

/**
 * Return true when two URLs share the same origin (`protocol + host + port`).
 *
 * @param {string} urlA
 * @param {string} urlB
 * @returns {boolean}
 */
export function hasSameOrigin(urlA, urlB) {
    try {
        return new URL(urlA).origin === new URL(urlB).origin;
    } catch {
        return false;
    }
}

/**
 * Return true when `targetUrl` shares the origin of `savedUrl` (falling back
 * to `DEFAULT_LUKER_URL` when `savedUrl` is omitted). Malformed saved URLs
 * fail closed (`false`) instead of throwing or leaking headers across origins.
 *
 * @param {string} targetUrl
 * @param {string | undefined | null} savedUrl
 * @returns {boolean}
 */
export function isSameSavedOrigin(targetUrl, savedUrl) {
    const rawSaved = String(savedUrl || '').trim();
    if (!rawSaved) {
        return hasSameOrigin(targetUrl, DEFAULT_LUKER_URL);
    }
    try {
        return hasSameOrigin(targetUrl, normalizeBaseUrl(rawSaved));
    } catch {
        return false;
    }
}

/**
 * Resolve the config file path for `luker-cli`.
 * Honors `LUKER_CONFIG_PATH`, then `XDG_CONFIG_HOME/luker/config.json`,
 * falling back to `~/.config/luker/config.json`.
 *
 * @returns {string}
 */
export function getCliConfigPath() {
    const explicit = String(process.env.LUKER_CONFIG_PATH || '').trim();
    if (explicit) {
        return path.resolve(explicit);
    }
    const xdg = String(process.env.XDG_CONFIG_HOME || '').trim();
    if (xdg) {
        return path.join(xdg, 'luker', 'config.json');
    }
    return path.join(os.homedir(), '.config', 'luker', 'config.json');
}

/**
 * Read persisted CLI config from disk. Returns `{}` when the file does not exist.
 * Throws if the file exists but cannot be parsed as a JSON object.
 *
 * @param {string} [configPath]
 * @returns {Record<string, any>}
 */
export function readCliConfig(configPath = getCliConfigPath()) {
    let raw;
    try {
        raw = fs.readFileSync(configPath, 'utf8');
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return {};
        }
        throw new Error(`Failed to read CLI config at ${configPath}: ${err?.message || err}`);
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        throw new Error(`CLI config corrupted at ${configPath}: ${err?.message || err}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`CLI config at ${configPath} must be a JSON object`);
    }
    return parsed;
}

/**
 * Persist CLI config with `0600` file permissions so saved PATs are readable
 * only by the current OS user.
 *
 * @param {Record<string, any>} data
 * @param {string} [configPath]
 */
export function writeCliConfig(data, configPath = getCliConfigPath()) {
    const dir = path.dirname(configPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const serialized = `${JSON.stringify(data, null, 2)}\n`;
    fs.writeFileSync(configPath, serialized, { encoding: 'utf8', mode: 0o600 });
    try {
        fs.chmodSync(configPath, 0o600);
    } catch {
        // Non-POSIX filesystems may ignore chmod
    }
}

/**
 * Resolve the pending RFC 8628 device-auth state file co-located with the CLI config.
 * Stored with `0600` permissions so `device_code` never needs to appear in CLI stdout.
 *
 * @param {string} [configPath]
 * @returns {string}
 */
export function getPendingAuthPath(configPath = getCliConfigPath()) {
    return path.join(path.dirname(configPath), 'pending-auth.json');
}

/**
 * Read pending RFC 8628 device-auth state, or `null` if none exists.
 *
 * @param {string} [configPath]
 * @returns {Record<string, any> | null}
 */
export function readPendingAuth(configPath = getCliConfigPath()) {
    const pendingPath = getPendingAuthPath(configPath);
    let raw;
    try {
        raw = fs.readFileSync(pendingPath, 'utf8');
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return null;
        }
        throw new Error(`Failed to read pending auth state at ${pendingPath}: ${err?.message || err}`);
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        throw new Error(`Pending auth state corrupted at ${pendingPath}: ${err?.message || err}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Pending auth state at ${pendingPath} must be a JSON object`);
    }
    return parsed;
}

/**
 * Persist pending RFC 8628 device-auth state with `0600` permissions.
 *
 * @param {Record<string, any>} data
 * @param {string} [configPath]
 */
export function writePendingAuth(data, configPath = getCliConfigPath()) {
    const pendingPath = getPendingAuthPath(configPath);
    writeCliConfig(data, pendingPath);
}

/**
 * Remove pending RFC 8628 device-auth state file if present.
 *
 * @param {string} [configPath]
 */
export function clearPendingAuth(configPath = getCliConfigPath()) {
    const pendingPath = getPendingAuthPath(configPath);
    try {
        fs.unlinkSync(pendingPath);
    } catch (err) {
        if (err?.code !== 'ENOENT') {
            throw err;
        }
    }
}

/**
 * Normalize a Luker base URL (strip trailing slashes, validate http/https).
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeBaseUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) {
        return DEFAULT_LUKER_URL;
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error(`Invalid Luker URL: "${trimmed}"`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Luker URL must use http:// or https:// (got "${parsed.protocol}")`);
    }
    return trimmed.replace(/\/+$/, '');
}

/**
 * Return true only when `rawUrl` points directly at a loopback host
 * (`127.0.0.1`, `::1`, or `localhost`).
 *
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isLoopbackUrl(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        const host = parsed.hostname.toLowerCase();
        return host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === 'localhost';
    } catch {
        return false;
    }
}

/**
 * Resolve effective CLI connection options with precedence:
 * explicit CLI flags > environment variables > config file > defaults.
 *
 * @param {Record<string, any>} [overrides]
 */
export function resolveCliConnection(overrides = {}) {
    const configPath = overrides.configPath || getCliConfigPath();
    const saved = readCliConfig(configPath);

    const url = normalizeBaseUrl(
        overrides.url
        ?? process.env.LUKER_URL
        ?? saved.url
        ?? DEFAULT_LUKER_URL,
    );
    const sameSavedOrigin = isSameSavedOrigin(url, saved.url);
    const token = String(
        overrides.token
        ?? process.env.LUKER_TOKEN
        ?? (sameSavedOrigin ? saved.token : '')
        ?? '',
    ).trim();
    const tabId = String(
        overrides.tabId
        ?? overrides.tab
        ?? process.env.LUKER_TAB_ID
        ?? (sameSavedOrigin ? saved.tabId : '')
        ?? '',
    ).trim() || null;
    const fallbackSessionId = String(overrides.defaultSessionId || 'luker-cli').trim();
    const sessionId = String(
        overrides.sessionId
        ?? overrides.session
        ?? process.env.LUKER_SESSION_ID
        ?? (sameSavedOrigin ? saved.sessionId : undefined)
        ?? fallbackSessionId,
    ).trim();

    const savedHeaders = (sameSavedOrigin && saved.headers !== undefined)
        ? normalizeHeadersObject(saved.headers, `config "${configPath}" headers`)
        : {};
    const envHeaders = parseEnvHeaders(process.env.LUKER_HEADERS);
    const cliHeaders = overrides.headers !== undefined
        ? (Array.isArray(overrides.headers) || typeof overrides.headers === 'string'
            ? parseHeaderFlags(overrides.headers, '--header')
            : normalizeHeadersObject(overrides.headers, '--header'))
        : {};
    const headers = mergeHeaders(savedHeaders, envHeaders, cliHeaders);

    return {
        configPath,
        url,
        token,
        headers,
        tabId,
        sessionId,
    };
}
