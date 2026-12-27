import { createLazyRouter } from '../server/lazy-router.js';

/**
 * Turns a user handle into a peerId prefix (`<sanitized-handle>@<suffix>`).
 *
 * Exported because both `generatePeerId` and the handle-mismatch gate
 * on `/session/offer` + `/pair/accept` need to compare against the same
 * sanitized form, and the same replacements are duplicated client-side in
 * `public/scripts/lan-sync.js` for the pre-flight check. Keep this
 * helper and the client-side replacements in sync. A dot that starts the
 * handle or is followed by another dot becomes `_`, so the peerId is a
 * valid git ref component.
 *
 * @param {string} handle
 * @returns {string}
 */
export function sanitizeHandleForPeerId(handle) {
    return String(handle || 'peer').replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.(?=\.)/g, '_').replace(/^\./, '_');
}

/**
 * Lazily constructs the LAN-sync protocol router on first request so server
 * startup does not eagerly pull git/sync protocol modules into memory.
 *
 * @param {{ userStore?: object, network?: import('../sync/net-guard.js').NetworkFixtureOptions, lanListener?: object }} [options]
 * @returns {import('express').Router}
 */
export function createSyncProtocolRouter(options = {}) {
    return createLazyRouter(async () => {
        const mod = await import('./sync-impl.js');
        return mod.createSyncProtocolRouter(options);
    });
}

/**
 * Lazily constructs the LAN-sync admin router on first request.
 *
 * @param {{ userStore?: object, network?: import('../sync/net-guard.js').NetworkFixtureOptions, lanListener?: object }} [options]
 * @returns {import('express').Router}
 */
export function createSyncAdminRouter(options = {}) {
    return createLazyRouter(async () => {
        const mod = await import('./sync-impl.js');
        return mod.createSyncAdminRouter(options);
    });
}

/**
 * Lazily constructs the combined sync router composing both protocol and admin routes.
 *
 * @param {{ userStore?: object, network?: import('../sync/net-guard.js').NetworkFixtureOptions, lanListener?: object }} [options]
 * @returns {import('express').Router}
 */
export function createSyncRouter(options = {}) {
    return createLazyRouter(async () => {
        const mod = await import('./sync-impl.js');
        return mod.createSyncRouter(options);
    });
}

export const router = createLazyRouter(() => import('./sync-impl.js'));
