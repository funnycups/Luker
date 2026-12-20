import rawFetch from 'node-fetch';
import { guardAbortedFetch } from '../util/node-fetch.js';

const fetch = guardAbortedFetch(rawFetch);
import { createGuardedHttpAgents, isProhibitedAddress } from '../net/outbound-guard.js';
import { syncError } from './errors.js';
import { getConfigValue } from '../util.js';

export function guardedLanFetch(owner, network) {
    return createSyncFetch({
        owner,
        enableAccounts: getConfigValue('enableUserAccounts', false, 'boolean'),
        allowPrivateAddressesForUsers: getConfigValue('sync.allowPrivateAddressesForUsers', false, 'boolean'),
        network,
    });
}

/**
 * Constructor-only network fixtures may replace DNS and certificate trust, not
 * policy, the selected dial address, or TLS identity verification.
 * @typedef {{ resolveAll?: (hostname: string) => Promise<Array<{address: string, family: 4|6}>>, resolveProxy?: (url: string) => string | Promise<string>, ca?: string|Buffer, onValidatedDial?: (observation: {hostname: string, address: string, family: 4|6, port: number}) => void }} NetworkFixtureOptions
 * @typedef {{ owner: import('./pipeline/sync-hooks.js').SyncOwner, enableAccounts: boolean, allowPrivateAddressesForUsers?: boolean, network?: NetworkFixtureOptions }} SyncNetworkOptions
 */

export { isProhibitedAddress as isProhibitedSyncAddress };

function privateAddressError() {
    return syncError('SYNC_PRIVATE_ADDRESS', 'Outbound sync connection is not permitted for this user');
}

const SYNC_ERROR_CODES = new Map([
    ['PRIVATE_ADDRESS', 'SYNC_PRIVATE_ADDRESS'],
    ['DNS_ERROR', 'SYNC_DNS_ERROR'],
    ['AGENT_DESTROYED', 'SYNC_AGENT_DESTROYED'],
    ['ABORT_ERR', 'ABORT_ERR'],
]);

function createSyncTransportError(code, message) {
    return syncError(SYNC_ERROR_CODES.get(code) ?? code, message);
}

async function evaluatePrivateSyncPermission(owner, enableAccounts, allowPrivateAddressesForUsers) {
    if (enableAccounts === false) return { permitted: true, activeProfile: true };
    const profile = await owner?.getCurrentProfile?.();
    if (profile?.enabled !== true) return { permitted: false, activeProfile: false };
    return { permitted: profile.admin === true || allowPrivateAddressesForUsers === true, activeProfile: true };
}

/**
 * Determine whether private-address LAN sync is permitted for `owner`.
 * Fails closed when accounts are enabled and the profile is missing or disabled.
 * @param {import('./pipeline/sync-hooks.js').SyncOwner | null | undefined} owner
 * @param {{ enableAccounts?: boolean, allowPrivateAddressesForUsers?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export async function isPrivateSyncPermitted(owner, {
    enableAccounts = getConfigValue('enableUserAccounts', false, 'boolean'),
    allowPrivateAddressesForUsers = getConfigValue('sync.allowPrivateAddressesForUsers', false, 'boolean'),
} = {}) {
    const { permitted } = await evaluatePrivateSyncPermission(owner, enableAccounts, allowPrivateAddressesForUsers);
    return permitted;
}

/**
 * Build agents for native HTTP consumers, including the S3 SDK. No socket is
 * reused: profile and all DNS answers are checked at every connection boundary.
 * @param {SyncNetworkOptions} args
 * @returns {{httpAgent: import('agent-base').Agent, httpsAgent: import('agent-base').Agent, destroy: () => void}}
 */
export function createSyncAgents({ owner, enableAccounts, allowPrivateAddressesForUsers = false, network = {} }) {
    async function permitsPrivate() {
        const { permitted, activeProfile } = await evaluatePrivateSyncPermission(owner, enableAccounts, allowPrivateAddressesForUsers);
        if (!activeProfile) throw privateAddressError();
        return permitted;
    }

    return createGuardedHttpAgents({
        allowPrivate: permitsPrivate,
        resolveAll: network.resolveAll,
        resolveProxy: network.resolveProxy,
        ca: network.ca,
        onValidatedDial: network.onValidatedDial,
        createError: createSyncTransportError,
    });
}

const FETCH_OPTIONS = new Set(['method', 'headers', 'body', 'signal', 'compress', 'size', 'highWaterMark']);

/**
 * Explicit node-fetch keeps the guard identical on normal and jitless Node.
 * Only request data options are accepted; transport and redirects are owned here.
 * @param {SyncNetworkOptions} args
 * @returns {(url: string|URL, init?: object) => Promise<import('node-fetch').Response>}
 */
export function createSyncFetch(args) {
    const { httpAgent, httpsAgent } = createSyncAgents(args);
    return async (input, init = {}) => {
        if (!init || Object.keys(init).some(key => !FETCH_OPTIONS.has(key))) {
            throw syncError('INVALID_SYNC_OPTIONS', 'Sync request transport options cannot be overridden');
        }
        let url;
        try {
            if (typeof input !== 'string' && !(input instanceof URL)) throw new Error('Invalid input');
            url = new URL(input);
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid URL');
        } catch {
            throw syncError('INVALID_SYNC_URL', 'Sync requires an HTTP or HTTPS URL without credentials');
        }
        return fetch(url, { ...init, redirect: 'error', agent: url.protocol === 'https:' ? httpsAgent : httpAgent });
    };
}
