// SPDX-License-Identifier: AGPL-3.0-or-later

import { t } from '../i18n.js';

const ENDPOINTS = Object.freeze({
    backends: '/api/sync/v1/backends',
    backend: (id) => `/api/sync/v1/backends/${encodeURIComponent(id)}`,
    backendSync: (id) => `/api/sync/v1/backends/${encodeURIComponent(id)}/sync`,
    backendUndo: (id) => `/api/sync/v1/backends/${encodeURIComponent(id)}/undo`,
    backendAuth: (id) => `/api/sync/v1/backends/${encodeURIComponent(id)}/auth`,
    schedule: '/api/sync/v1/schedule',
    pairStart: '/api/sync/v1/pair/start',
    pairAccept: '/api/sync/v1/pair/accept',
    listenerSelect: '/api/sync/v1/listener/select',
    categories: '/api/sync/v1/categories',
    availability: '/api/sync/v1/availability',
});

export { ENDPOINTS as SYNC_ENDPOINTS };

const PAIR_LINK_SCHEME = 'luker-sync';
const PAIR_LINK_VERSION = 'v1';

/**
 * Backends with a user action in progress. Module-level so the lock
 * outlives the surface that started the action and holds in every
 * window that shows the backend.
 * @type {Set<string>}
 */
export const pendingBackendActions = new Set();

/**
 * Claim the action lock of a backend.
 * @param {string} backendId
 * @param {{ onUpdated?: (() => void) | null }} [options]
 * @returns {(() => void) | null}
 */
export function claimBackendActionWithCallback(backendId, { onUpdated = null } = {}) {
    if (pendingBackendActions.has(backendId)) return null;
    pendingBackendActions.add(backendId);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        pendingBackendActions.delete(backendId);
        onUpdated?.();
    };
}

export function syncSettingsError(code) {
    switch (code) {
        case 'S3_WRONG_PASSPHRASE': return t`The passphrase does not match this bucket and prefix.`;
        case 'S3_LOCAL_KEY_ID_INVALID':
        case 'S3_KEY_MISMATCH': return t`This backend's key identity is invalid or changed. Remove it and add it again. Unlock cannot change its identity.`;
        case 'S3_STORED_KEY_INVALID':
        case 'S3_STORED_KEY_REJECTED': return t`Unlock this backend with its passphrase.`;
        case 'S3_SETTINGS_INVALID': return t`Check the S3 endpoint, region, bucket, prefix and credentials.`;
        case 'S3_KEYINFO_INVALID': return t`The encryption metadata is invalid.`;
        case 'S3_KEYINFO_MISSING': return t`The encryption metadata is missing. Restore it before syncing.`;
        case 'S3_FORMAT_UNSUPPORTED': return t`This encryption format is not supported. Update Luker.`;
        case 'S3_SETTINGS_CHANGED': return t`The settings changed while saving. Open the form again.`;
        case 'CONDITIONAL_WRITES_UNSUPPORTED': return t`This provider does not support the conditional writes sync requires.`;
        case 'S3_IF_MATCH_QUOTES_UNSUPPORTED': return t`This provider rejects a quoted ETag in If-Match. Turn on "Send ETag without quotes" for this backend and save again.`;
        case 'SYNC_PRIVATE_ADDRESS': return t`Outbound sync to private addresses is disabled for this account. Ask an administrator to enable it.`;
        case 'AUTH_FAILED': return t`S3 authentication failed. Check the credentials and bucket permissions.`;
        case 'BUCKET_NOT_FOUND': return t`The bucket could not be found. Check that it exists and that this backend uses the correct endpoint.`;
        case 'SYNC_DNS_ERROR':
        case 'UNREACHABLE': return t`The S3 endpoint could not be reached.`;
        case 'S3_HEAD_INVALID':
        case 'S3_OBJECT_AUTH_FAILED':
        case 'S3_PACK_INVALID':
        case 'S3_INCOMPLETE_OBJECTS':
        case 'S3_OBJECT_NOT_FOUND': return t`S3 sync data is missing or invalid. Restore the bucket's sync data before syncing again.`;
        case 'PRECONDITION_FAILED': return t`The S3 data changed during sync. Sync again to receive the latest version.`;
        case 'S3_PROVIDER_ERROR': return t`The S3 provider rejected the request. Check its availability and bucket permissions.`;
        case 'S3_SOURCE_ERROR': return t`The local upload could not be read. Check local storage and sync again.`;
        case 'SYNC_AGENT_DESTROYED':
        case 'S3_TRANSPORT_CLOSED': return t`The S3 connection was closed. Sync again when the backend is available.`;
        case 'INVALID_DEVICE_LABEL': return t`Enter a valid device label.`;
        case 'INVALID_CATEGORIES': return t`Select at least one category to sync.`;
        case 'UNDO_NOT_COMMITTED': return t`Undo could not update the local files. The undo point was kept.`;
        case 'PENDING_READ_FAILED': return t`Some pending sync records could not be read.`;
        default: return t`S3 sync failed (${code || 'SYNC_FAILED'}). Check the backend settings and provider availability before syncing again.`;
    }
}

/**
 * @param {{ endpoint: string, region: string, bucket: string, prefix: string, accessKeyId: string, secretAccessKey: string, forcePathStyle: boolean, stripIfMatchQuotes?: boolean, passphrase: string }} values
 * @param {'add'|'edit'} mode
 * @returns {{ s3: Record<string, string|boolean>, passphrase?: string }}
 */
export function s3SettingsPayload(values, mode) {
    const s3 = {};
    for (const name of ['endpoint', 'region', 'bucket', 'prefix', 'accessKeyId', 'secretAccessKey']) {
        const value = String(values[name] || '');
        if (mode === 'add' || value || !['accessKeyId', 'secretAccessKey'].includes(name)) s3[name] = value;
    }
    s3.forcePathStyle = Boolean(values.forcePathStyle);
    s3.stripIfMatchQuotes = Boolean(values.stripIfMatchQuotes);
    const payload = { s3 };
    if (mode === 'add' || values.passphrase) payload.passphrase = String(values.passphrase || '');
    return payload;
}

/**
 * @param {'add'|'edit'|'unlock'} mode
 * @param {string} [backendId]
 * @param {boolean} [lan]
 * @returns {string}
 */
export function backendSettingsUrl(mode, backendId, lan = false) {
    const base = '/api/sync/v1/backends';
    return mode === 'add' ? `${base}/s3` : `${base}/${encodeURIComponent(backendId)}${mode === 'unlock' ? '/unlock' : lan ? '' : '/s3'}`;
}

export function buildPairLink({ peerBaseUrl, alternateBaseUrls, peerId, label, categories, pairCode }) {
    const params = new URLSearchParams();
    const primary = String(peerBaseUrl || '').trim();
    params.set('base', primary);
    if (Array.isArray(alternateBaseUrls)) {
        const seen = new Set(primary ? [primary] : []);
        const alts = [];
        for (const candidate of alternateBaseUrls) {
            const trimmed = String(candidate || '').trim();
            if (!trimmed || seen.has(trimmed)) continue;
            seen.add(trimmed);
            alts.push(trimmed);
        }
        if (alts.length > 0) {
            params.set('alt', alts.join(','));
        }
    }
    params.set('peer', peerId);
    params.set('label', label || '');
    params.set('cats', (categories || []).join(','));
    if (pairCode) {
        params.set('code', pairCode);
    }
    return `${PAIR_LINK_SCHEME}://pair/${PAIR_LINK_VERSION}?${params.toString()}`;
}

export function parsePairLink(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const queryIdx = trimmed.indexOf('?');
    if (queryIdx < 0) return null;
    const qs = trimmed.slice(queryIdx + 1);
    const params = new URLSearchParams(qs);
    const base = params.get('base');
    const peer = params.get('peer');
    if (!base || !peer) return null;
    const seen = new Set([base]);
    const alternateBaseUrls = [];
    for (const candidate of (params.get('alt') || '').split(',')) {
        const url = candidate.trim();
        if (!url || seen.has(url)) continue;
        seen.add(url);
        alternateBaseUrls.push(url);
    }
    return {
        peerBaseUrl: base,
        alternateBaseUrls,
        peerId: peer,
        label: params.get('label') || '',
        categories: (params.get('cats') || '').split(',').filter(Boolean),
        pairCode: params.get('code') || '',
    };
}

export function englishFallbackForCategory(id) {
    return String(id)
        .split('-')
        .map(w => w[0]?.toUpperCase() + w.slice(1))
        .join(' ');
}

function syncErrorCodeMessage(code, body = {}) {
    switch (code) {
        case 'UNDO_NOT_COMMITTED':
        case 'PENDING_READ_FAILED':
        case 'AUTH_FAILED':
        case 'BUCKET_NOT_FOUND':
        case 'UNREACHABLE':
        case 'SYNC_DNS_ERROR':
        case 'S3_LOCAL_KEY_ID_INVALID':
        case 'S3_KEY_MISMATCH':
        case 'S3_STORED_KEY_INVALID':
        case 'S3_STORED_KEY_REJECTED':
            return syncSettingsError(code);
        case 'RECONCILE_FAILED':
            return t`The other device could not apply the synced changes.`;
        case 'PEER_PROTOCOL_OUTDATED':
            return t`The peer's Luker version is too old. Upgrade it and sync again.`;
        case 'PAIR_CODE_EXPIRED':
            return t`The pairing code has expired or was already used. Ask the other device to generate a new link.`;
        case 'PAIR_CODE_LOCKED':
            return t`Too many invalid pairing code attempts. Ask the other device to generate a new pairing code.`;
        case 'PEER_FORBIDDEN':
            return t`The other device rejected the connection (HTTP 403). Check its IP whitelist settings.`;
        case 'PEER_CALLBACK_FORBIDDEN':
            return t`The other device was blocked by this device's IP whitelist when connecting back (HTTP 403). Add the other device's network to the whitelist and retry.`;
        case 'PEER_CALLBACK_UNREACHABLE': {
            const detail = String(body?.detail || '').trim();
            return detail
                ? t`The other device cannot connect back to this device (${detail}). Check the firewall, hotspot client isolation, or VPN LAN bypass settings, and try again with the same pairing link.`
                : t`The other device cannot connect back to this device. Check the firewall, hotspot client isolation, or VPN LAN bypass settings, and try again with the same pairing link.`;
        }
        case 'SELF_LOOPBACK_LINK':
            return t`This pairing link points to this device's own local address. Make sure both devices are on the same Wi-Fi or hotspot, then generate a new link on the other device.`;
        case 'LAN_LISTENER_FAILED':
            return t`Could not open the temporary LAN sync listener (${String(body?.detail || body?.error || '')}). Check whether another program is using that port.`;
        case 'SYNC_PRIVATE_ADDRESS':
            return t`Outbound sync to private addresses is disabled for this account. Ask an administrator to enable it.`;
        case 'PEER_FORGOTTEN':
            return t`The other device no longer knows this device. Forget it and pair again.`;
        case 'SYNC_BACKEND_MAINTENANCE':
            return t`The other device is updating its sync settings. Sync again after it finishes.`;
        case 'NO_BASE_URL':
            return t`This device does not know the other device's address yet. Sync once from the other device.`;
        case 'INVALID_BACKEND_ID':
            return t`This device was paired by an older Luker version. Forget it and pair again.`;
        case 'PEER_AUTH_FAILED':
        case 'PEER_AUTH_REQUIRED':
            return t`Authentication to the other device failed. Forget and re-pair if its credentials changed.`;
        case 'HANDLE_MISMATCH':
            return t`This pairing link is for ${String(body.gotHandle || '')}, but you're logged in as ${String(body.expectedHandle || '')}. Pair from the matching account, or use the same handle on both devices.`;
        case 'PEER_UNREACHABLE': {
            const cause = String((body.stage === 'offer' ? body.detail : body.detail || body.error) || '').trim();
            return cause ? t`Could not reach the other device (${cause}).` : t`Could not reach the other device.`;
        }
        case 'SYNC_NO_PROGRESS':
            return t`Sync stopped because the remote copy did not change across repeated attempts. Check the backend and try again.`;
        default:
            return code?.startsWith('S3_') ? syncSettingsError(code) : null;
    }
}

export function syncFailureReason(code, body, kind) {
    return syncErrorCodeMessage(code, body) || (kind === 's3' ? syncSettingsError(code) : null)
        || String(body?.error || '').trim() || String(code || '');
}

export function describeSyncFailure({ stage, status, code, message, body = {}, kind } = {}) {
    const shown = String(message || '').trim()
        || (code ? syncFailureReason(code, body, kind) : null)
        || String(body.error || '').trim()
        || `HTTP ${status || 0}`;
    const rawDetail = String(body.detail || body.error || '').trim();
    console.error(`[lan-sync] ${stage || 'sync'} failed`, {
        status,
        code,
        detail: rawDetail || undefined,
    });
    return shown;
}

export function pairLinkBaseUrls(body) {
    const bases = [];
    for (const candidate of [body?.peerBaseUrl, ...(Array.isArray(body?.candidateBaseUrls) ? body.candidateBaseUrls : [])]) {
        const base = String(candidate || '').trim();
        if (base && !bases.includes(base)) bases.push(base);
    }
    return bases;
}

export function sanitizeHandleForPeerId(handle) {
    return String(handle || 'peer').replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.(?=\.)/g, '_').replace(/^\./, '_');
}

export function pairFailureMessage(body) {
    if (body.code === 'PEER_AUTH_FAILED' || body.code === 'PEER_AUTH_REQUIRED') {
        return t`Authentication to the other device failed. Check your credentials.`;
    }
    if (body.code === 'PEER_UNREACHABLE') {
        const cause = String(body.detail || '').trim();
        return cause
            ? t`Could not reach the other device (${cause}). Check the base URL, firewall, or VPN LAN bypass settings, and make sure the device is online.`
            : t`Could not reach the other device. Check the base URL, firewall, or VPN LAN bypass settings, and make sure the device is online.`;
    }
    return null;
}

/**
 * Creates sync endpoint HTTP client helpers bound to an explicit header provider.
 * @param {{ getRequestHeaders?: () => Record<string, string>, onBackendActionsUpdated?: (() => void) | null }} [deps]
 */
export function createSyncHttpHelpers({
    getRequestHeaders = () => ({ 'Content-Type': 'application/json' }),
    onBackendActionsUpdated = null,
} = {}) {
    function claimBackendAction(backendId) {
        return claimBackendActionWithCallback(backendId, { onUpdated: onBackendActionsUpdated });
    }

    async function loadCategories() {
        try {
            const res = await fetch(ENDPOINTS.categories, { headers: getRequestHeaders() });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const body = await res.json();
            if (!Array.isArray(body?.categories) || body.categories.some(category => typeof category?.id !== 'string' || typeof category.displayKey !== 'string')) {
                throw new Error('Invalid category response');
            }
            return body.categories;
        } catch {
            throw new Error(t`Could not load sync categories. Check the connection and reopen Sync.`);
        }
    }

    async function loadBackends() {
        const res = await fetch(ENDPOINTS.backends, { headers: getRequestHeaders() });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        if (![body?.backends, body?.running, body?.schedule, body?.device].every(value => value !== null && typeof value === 'object' && !Array.isArray(value))) {
            throw new Error(t`Invalid sync backend response.`);
        }
        return {
            backends: body.backends,
            running: body.running,
            schedule: body.schedule,
            device: body.device,
            lanListener: body.lanListener ?? null,
        };
    }

    async function loadAvailability() {
        try {
            const res = await fetch(ENDPOINTS.availability, { headers: getRequestHeaders() });
            if (!res.ok) return { available: false, reason: 'unreachable' };
            return await res.json();
        } catch {
            return { available: false, reason: 'unreachable' };
        }
    }

    async function getCurrentHandleForSync() {
        try {
            const res = await fetch('/api/users/me', { headers: getRequestHeaders() });
            if (!res.ok) return null;
            const body = await res.json().catch(() => null);
            if (!body) return null;
            return String(body.handle || '');
        } catch {
            return null;
        }
    }

    async function undoLastBackendSync(backendId, kind) {
        const res = await fetch(ENDPOINTS.backendUndo(backendId), {
            method: 'POST',
            headers: getRequestHeaders(),
        });
        const body = await res.json().catch(() => ({}));
        if (res.status === 404 && body.code === 'NO_BACKUP_TAG') return { nothingToUndo: true };
        if (!res.ok || body.ok === false || body.committed === false || body.propagation?.ok === false) {
            const code = body.code || body.propagation?.code;
            const reason = syncFailureReason(code, body, kind);
            const diagnostic = body.reconcile ? ` ${JSON.stringify(body.reconcile)}` : '';
            throw Object.assign(new Error((reason || `HTTP ${res.status}`) + diagnostic), { code });
        }
        return {
            keptEdited: Array.isArray(body.keptEdited) ? body.keptEdited : [],
            liveReconcileSeq: typeof body.liveReconcileSeq === 'number' ? body.liveReconcileSeq : undefined,
        };
    }

    async function postBackendSettings(url, payload) {
        const response = await fetch(url, {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify(payload),
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok || body.ok === false) {
            throw Object.assign(new Error(syncSettingsError(body.code)), { code: body.code });
        }
        return body;
    }

    return Object.freeze({
        claimBackendAction,
        loadCategories,
        loadBackends,
        loadAvailability,
        getCurrentHandleForSync,
        undoLastBackendSync,
        postBackendSettings,
    });
}
