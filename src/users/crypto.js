import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { color, getConfigValue } from '../util.js';
import { readSecret, writeSecret } from '../secrets/manager.js';
import { COOKIE_SECRET_PATH, STORAGE_KEYS } from './config.js';

const ANON_CSRF_SECRET = crypto.randomBytes(64).toString('base64');
const COOKIE_SESSION_NAME_CONTEXT = 'luker-cookie-session-name';

/**
 * Get the cookie secret from the config. If it doesn't exist, generate a new one.
 * @param {string} dataRoot The root directory for user data
 * @returns {string} The cookie secret
 */
export function getCookieSecret(dataRoot) {
    const cookieSecretPath = path.join(dataRoot, COOKIE_SECRET_PATH);

    if (fs.existsSync(cookieSecretPath)) {
        const stat = fs.statSync(cookieSecretPath);
        if (stat.size > 0) {
            return fs.readFileSync(cookieSecretPath, 'utf8');
        }
    }

    const oldSecret = getConfigValue(STORAGE_KEYS.cookieSecret);
    if (oldSecret) {
        console.log('Migrating cookie secret from config.yaml...');
        writeFileAtomicSync(cookieSecretPath, oldSecret, { encoding: 'utf8' });
        return oldSecret;
    }

    console.warn(color.yellow('Cookie secret is missing from data root. Generating a new one...'));
    const secret = crypto.randomBytes(64).toString('base64');
    writeFileAtomicSync(cookieSecretPath, secret, { encoding: 'utf8' });
    return secret;
}

/**
 * Generates a random password salt.
 * @returns {string} The password salt
 */
export function getPasswordSalt() {
    return crypto.randomBytes(16).toString('base64');
}

/**
 * Derive the session cookie name from the persisted cookie secret so the
 * cookie name stays stable across container recreations and host renames
 * while isolating distinct data roots on the same host.
 * @param {string} cookieSecret The persisted cookie signing secret
 * @returns {string} The session cookie name
 */
export function getCookieSessionName(cookieSecret) {
    if (typeof cookieSecret !== 'string' || cookieSecret.length === 0) {
        throw new Error('Cookie secret is required to derive the session cookie name.');
    }
    const suffix = crypto.createHmac('sha256', cookieSecret)
        .update(COOKIE_SESSION_NAME_CONTEXT)
        .digest('hex')
        .slice(0, 8);
    return `session-${suffix}`;
}

export function getSessionCookieAge() {
    // Defaults to "no expiration" if not set
    const configValue = getConfigValue('sessionTimeout', -1, 'number');

    // Convert to milliseconds
    if (configValue > 0) {
        return configValue * 1000;
    }

    // "No expiration" is just 400 days as per RFC 6265
    if (configValue < 0) {
        return 400 * 24 * 60 * 60 * 1000;
    }

    // 0 means session cookie is deleted when the browser session ends
    // (depends on the implementation of the browser)
    return undefined;
}

/**
 * Gets the session lifetime the server enforces, matching the cookie lifetime when sessionTimeout is positive.
 * @returns {number} Milliseconds since the last session refresh after which a session ends, or 0 if not limited
 */
export function getSessionTimeoutMs() {
    const configValue = getConfigValue('sessionTimeout', -1, 'number');
    return configValue > 0 ? configValue * 1000 : 0;
}

/**
 * Checks whether a session has outlived the session timeout.
 * The timeout slides like the cookie lifetime: it counts from the last time the session was refreshed.
 * @param {{ touch?: number }} session Session object
 * @param {number} timeoutMs Session timeout in milliseconds, 0 if not limited
 * @param {number} [now] Current timestamp
 * @returns {boolean} Whether the session has expired
 */
export function isSessionExpired(session, timeoutMs, now = Date.now()) {
    if (!timeoutMs) {
        return false;
    }

    const touch = Number(session?.touch);
    return !Number.isFinite(touch) || touch <= 0 || now - touch > timeoutMs;
}

/**
 * Logs the user into the provided session.
 * @param {object} session Session object
 * @param {import('../users.js').User} user User account object
 */
export function setSessionUser(session, user) {
    session.handle = user.handle;
    session.version = getAccountVersion(user);
    session.touch = Date.now();
}

/**
 * Ends all existing sessions of the user on every device. The caller saves the user record.
 * @param {import('../users.js').User} user User account object
 */
export function endAllUserSessions(user) {
    user.sessionEpoch = (Number(user.sessionEpoch) || 0) + 1;
}

/**
 * Hashes a password using scrypt with the provided salt.
 * @param {string} password Password to hash
 * @param {string} salt Salt to use for hashing
 * @returns {string} Hashed password
 */
export function getPasswordHash(password, salt) {
    return crypto.scryptSync(password.normalize(), salt, 64).toString('base64');
}

/**
 * Get the CSRF secret from the storage.
 * @param {import('express').Request} [request] HTTP request object
 * @returns {string} The CSRF secret
 */
export function getCsrfSecret(request) {
    if (!request || !request.user) {
        return ANON_CSRF_SECRET;
    }

    let csrfSecret = readSecret(request.user.directories, STORAGE_KEYS.csrfSecret);

    if (!csrfSecret) {
        csrfSecret = crypto.randomBytes(64).toString('base64');
        writeSecret(request.user.directories, STORAGE_KEYS.csrfSecret, csrfSecret);
    }

    return csrfSecret;
}

/**
 * Gets the account version tag for the provided user.
 * @param {import('../users.js').User} user User account object
 * @returns {string} Account version tag
 */
export function getAccountVersion(user) {
    const parts = [user.handle, user.password, user.salt];
    // Leaving out an absent or zero counter keeps the version of sessions created before it existed
    if (user.sessionEpoch) {
        parts.push(user.sessionEpoch);
    }

    return crypto.createHash('sha256')
        .update(JSON.stringify(parts))
        .digest('hex')
        .slice(0, 16);
}
