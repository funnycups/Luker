// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

export const DEFAULT_LUKER_URL = 'http://127.0.0.1:8000';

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
    const token = String(
        overrides.token
        ?? process.env.LUKER_TOKEN
        ?? saved.token
        ?? '',
    ).trim();
    const turnId = String(
        overrides.turnId
        ?? overrides.turn
        ?? process.env.LUKER_TURN_ID
        ?? '',
    ).trim() || null;
    const tabId = String(
        overrides.tabId
        ?? overrides.tab
        ?? process.env.LUKER_TAB_ID
        ?? saved.tabId
        ?? '',
    ).trim() || null;
    const sessionId = String(
        overrides.sessionId
        ?? overrides.session
        ?? process.env.LUKER_SESSION_ID
        ?? saved.sessionId
        ?? 'luker-cli',
    ).trim();

    return {
        configPath,
        url,
        token,
        turnId,
        tabId,
        sessionId,
    };
}
