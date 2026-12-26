import storage from 'node-persist';

import { managedLanListener } from '../lan-listener.js';
import { getStorageEngine } from '../storage/index.js';
import { getAllUserHandles, getUserDirectories, toKey } from '../users.js';
import { LanBackend } from './backends/lan/client.js';
import { S3Backend } from './backends/s3/backend.js';
import { clearS3VerificationCache } from './backends/s3/packs.js';
import { IncomingRefBackend } from './backends/lan/incoming.js';
import { selfCallback } from './backends/lan/callback.js';
import { syncError } from './errors.js';
import { isPrivateSyncPermitted } from './net-guard.js';
import { createScheduler } from './pipeline/scheduler.js';
import { getShadowPaths } from './shadow.js';
import { resolveDeviceLabel } from './state.js';

/** @typedef {import('./pipeline/sync-hooks.js').SyncOwner} SyncOwner */

/**
 * Users of this server as the sync router and scheduler see them.
 */
export const defaultUserStore = {
    listHandles: () => getAllUserHandles(),
    getDirectories: handle => getUserDirectories(handle),
    getProfile: handle => storage.getItem(toKey(handle)),
    getEngine: () => getStorageEngine(),
    selfCallback: () => selfCallback(globalThis.COMMAND_LINE_ARGS, { managedBaseUrls: managedLanListener.getBoundUrls() }),
};

/**
 * @param {{ profile: { handle: string, name?: string }, directories: Record<string, string> }} user
 * @param {typeof defaultUserStore} [userStore]
 * @returns {SyncOwner}
 */
export function ownerFromUser(user, userStore = defaultUserStore) {
    return {
        handle: user.profile.handle,
        displayName: user.profile.name || user.profile.handle,
        userRoot: user.directories.root,
        directories: user.directories,
        getEngine: () => userStore.getEngine(),
        selfCallback: () => userStore.selfCallback(),
        getCurrentProfile: async () => (await userStore.getProfile(user.profile.handle)) ?? null,
    };
}

/**
 * @returns {Promise<SyncOwner[]>}
 */
export async function listOwners() {
    const owners = [];
    for (const handle of await defaultUserStore.listHandles()) {
        const profile = await defaultUserStore.getProfile(handle);
        if (!profile?.enabled) continue;
        owners.push(ownerFromUser({ profile, directories: defaultUserStore.getDirectories(handle) }));
    }
    return owners;
}

/**
 * @param {SyncOwner} owner
 * @param {string} id
 * @param {{ kind: string, lan?: object, s3?: object }} entry
 * @param {object} registry
 * @param {{lease?: import('./pipeline/scheduler.js').OperationLease}} [options]
 */
export function makeBackend(owner, id, entry, registry, { lease } = {}) {
    if (entry.kind === 's3') return new S3Backend({ id, owner, entry, lease });
    if (entry.kind === 'lan') {
        return new LanBackend({
            id,
            owner,
            userRoot: owner.userRoot,
            entry,
            deviceLabel: resolveDeviceLabel(registry, owner),
            callback: owner.selfCallback?.() ?? null,
            getCallback: () => owner.selfCallback?.() ?? null,
            prepareForPeer: async (peerBaseUrl) => {
                if (!(await isPrivateSyncPermitted(owner))) {
                    return async () => {};
                }
                const hold = await managedLanListener.acquireAcceptHold({ peerBaseUrl });
                if (hold.error) {
                    console.error(`[sync] failed to open managed LAN listener for ${hold.error.address}:${hold.error.port} (${hold.error.code}): ${hold.error.message}`);
                    return async () => {};
                }
                return hold.release;
            },
        });
    }
    throw syncError('BACKEND_UNAVAILABLE', 'This sync backend is not available');
}

export const syncService = createScheduler({
    makeBackend,
    makeIncomingBackend: (owner, id, entry) => entry.kind === 'lan' ? new IncomingRefBackend({ id, userRoot: owner.userRoot }) : null,
    listOwners,
    getEngine: getStorageEngine,
    canAutoTrigger: (_id, entry) => entry.kind !== 'lan' || Boolean(entry.lan?.peerBaseUrl && entry.lan?.syncSecret),
    onBackendRemoved: async (owner, backendId) => {
        clearS3VerificationCache(getShadowPaths({ userRoot: owner.userRoot, peerId: backendId }).gitDir);
        await managedLanListener.releasePairingHold(backendId);
        await managedLanListener.reconcile();
    },
    onOwnerUnregistered: async ({ userRoot, backendIds }) => {
        for (const backendId of backendIds) {
            clearS3VerificationCache(getShadowPaths({ userRoot, peerId: backendId }).gitDir);
            await managedLanListener.releasePairingHold(backendId);
        }
        await managedLanListener.reconcile();
    },
});

export async function startSyncService() {
    await managedLanListener.reconcile();
    return syncService.start();
}
