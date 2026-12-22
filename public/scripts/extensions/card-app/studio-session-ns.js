// SPDX-License-Identifier: AGPL-3.0-or-later

export const STUDIO_SESSION_NAMESPACE = 'cardapp_studio_sessions';
export const STUDIO_SESSION_VERSION = 2;
export const STUDIO_SESSION_BODY_PREFIX = 'cardapp_studio_session_';

function hashPair(text) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193);
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
    return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

/**
 * Derive the V2 character-state namespace storing a single Studio session body.
 * @param {string} id
 * @returns {string}
 */
export function sessionBodyNamespace(id) {
    const raw = String(id || '').trim();
    if (!raw) {
        const err = new Error('Invalid CardApp Studio session id.');
        err.reason = 'VALIDATION_ARGS';
        throw err;
    }
    if (/^[a-z0-9_-]{1,48}$/.test(raw)) {
        return `${STUDIO_SESSION_BODY_PREFIX}${raw}`;
    }
    const prefix = raw
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 24) || 's';
    return `${STUDIO_SESSION_BODY_PREFIX}${prefix}_${hashPair(raw)}`;
}
