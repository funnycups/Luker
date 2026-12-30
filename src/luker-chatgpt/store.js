// SPDX-License-Identifier: AGPL-3.0-or-later
// Host-local encrypted credential vault for Sign in with ChatGPT.
// Stored under `<DATA_ROOT>/_luker-chatgpt`, outside per-user directories so
// user backups, exports, and LAN sync never include OAuth credentials.

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const VAULT_DIR_NAME = '_luker-chatgpt';
const INSTALLATION_FILE = 'installation.json';
const LOCK_STALE_MS = 120_000;
const LOCK_WAIT_MS = 45_000;
const LOCK_POLL_MS = 100;
const WINDOWS_RENAME_RETRY_DELAYS_MS = [25, 75, 150];

/** @type {Map<string, Promise<any>>} */
const inProcessQueues = new Map();

export class ChatGPTAuthError extends Error {
    /**
     * @param {string} message
     * @param {number} [status=400]
     * @param {{ code?: string, invalidGrant?: boolean }} [meta]
     */
    constructor(message, status = 400, meta = {}) {
        super(message);
        this.name = 'ChatGPTAuthError';
        this.status = status;
        if (meta.code) this.code = meta.code;
        if (meta.invalidGrant) this.invalidGrant = true;
    }
}

export function sha256Base64Url(value) {
    return createHash('sha256').update(value).digest('base64url');
}

export function randomToken() {
    return randomBytes(32).toString('base64url');
}

export function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

export function toSafeAuthError(error) {
    if (error instanceof ChatGPTAuthError) return error;
    return new ChatGPTAuthError('Could not access local ChatGPT credentials. Check application storage.', 500);
}

/**
 * Resolve the host-local credential owner record for a Luker user.
 * @param {any} user
 * @param {{ vaultDir?: string }} [options]
 * @returns {{ dir: string, key: string, file: string }}
 */
export function resolveVaultOwner(user, options = {}) {
    const handle = user?.profile?.handle;
    const root = user?.directories?.root;
    if (!isNonEmptyString(handle) || !isNonEmptyString(root)) {
        throw new ChatGPTAuthError('Sign in to Luker first.', 401);
    }
    const resolvedRoot = path.resolve(root);
    if (path.basename(resolvedRoot) !== handle) {
        throw new ChatGPTAuthError('Sign in to Luker first.', 401);
    }

    const explicitDir = isNonEmptyString(options.vaultDir) ? path.resolve(options.vaultDir) : '';
    const dataRoot = isNonEmptyString(globalThis.DATA_ROOT)
        ? path.resolve(globalThis.DATA_ROOT)
        : path.dirname(resolvedRoot);
    const dir = explicitDir || path.join(dataRoot, VAULT_DIR_NAME);

    // DEFAULT_USER uses Date.now() on every boot; named accounts keep a stable
    // creation timestamp so deleting and recreating a handle resets local grants.
    const created = handle === 'default-user' ? 0 : (user.profile.created ?? 0);
    const key = sha256Base64Url(JSON.stringify([resolvedRoot, handle, created]));
    return { dir, key, file: path.join(dir, `${key}.auth`) };
}

function ensurePrivateDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) {
        throw new ChatGPTAuthError('Invalid credential storage directory.', 500);
    }
}

/**
 * Read or lazily initialize the per-host installation metadata (`ext_agent_host_id`
 * and local AES-256-GCM encryption key).
 * @param {string} dir
 * @returns {{ hostId: string, key: Buffer }}
 */
export function ensureInstallation(dir) {
    ensurePrivateDir(dir);
    const file = path.join(dir, INSTALLATION_FILE);
    if (!fs.existsSync(file)) {
        const info = { hostId: `urn:uuid:${randomUUID()}`, key: randomToken() };
        try {
            fs.writeFileSync(file, JSON.stringify(info), { flag: 'wx', mode: 0o600 });
        } catch (error) {
            if (error?.code !== 'EEXIST') throw error;
        }
    }
    if (!fs.lstatSync(file).isFile()) {
        throw new ChatGPTAuthError('Invalid device registration.', 500);
    }
    const info = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!/^urn:uuid:[0-9a-f-]{36}$/i.test(info?.hostId) || !/^[\w-]{43}$/.test(info?.key)) {
        throw new ChatGPTAuthError('Device registration is corrupted. Check application storage.', 500);
    }
    return { hostId: info.hostId, key: Buffer.from(info.key, 'base64url') };
}

export function emptyVaultRecord() {
    return { selected: '', registrations: [] };
}

function normalizeVaultRecord(raw) {
    if (!raw || typeof raw !== 'object') {
        return emptyVaultRecord();
    }
    const registrations = Array.isArray(raw.registrations)
        ? raw.registrations
            .filter(item => item && typeof item === 'object' && isNonEmptyString(item.id) && isNonEmptyString(item.client))
            .map(item => ({
                id: item.id,
                client: item.client,
                subject: isNonEmptyString(item.subject) ? item.subject : '',
                label: isNonEmptyString(item.label) ? item.label : '',
                session: item.session && typeof item.session === 'object' ? item.session : null,
            }))
        : [];
    const selected = isNonEmptyString(raw.selected) && registrations.some(item => item.id === raw.selected)
        ? raw.selected
        : (registrations[0]?.id || '');
    return { selected, registrations };
}

/**
 * Load and decrypt the user's credential record.
 * @param {{ dir: string, key: string, file: string }} owner
 * @returns {{ selected: string, registrations: Array<{ id: string, client: string, subject: string, label: string, session: any }> }}
 */
export function loadVault(owner) {
    if (!fs.existsSync(owner.file)) {
        return emptyVaultRecord();
    }
    if (!fs.lstatSync(owner.file).isFile()) {
        throw new ChatGPTAuthError('Invalid credential file.', 500);
    }
    const data = fs.readFileSync(owner.file);
    if (data.length < 28) {
        throw new ChatGPTAuthError('Credential file is corrupted. Sign out to reset.', 500);
    }
    const decipher = createDecipheriv('aes-256-gcm', ensureInstallation(owner.dir).key, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(owner.key));
    decipher.setAuthTag(data.subarray(12, 28));
    const plaintext = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
    return normalizeVaultRecord(JSON.parse(plaintext));
}

function renameAtomically(tmpFile, targetFile) {
    let lastError = null;
    for (let attempt = 0; attempt <= WINDOWS_RENAME_RETRY_DELAYS_MS.length; attempt++) {
        try {
            fs.renameSync(tmpFile, targetFile);
            return;
        } catch (error) {
            lastError = error;
            const retryable = error?.code === 'EPERM' || error?.code === 'EBUSY';
            if (!retryable || attempt === WINDOWS_RENAME_RETRY_DELAYS_MS.length) {
                throw error;
            }
            // Brief synchronous backoff only when Windows holds a transient file handle.
            const waitUntil = Date.now() + WINDOWS_RENAME_RETRY_DELAYS_MS[attempt];
            while (Date.now() < waitUntil) { /* spin briefly */ }
        }
    }
    throw lastError;
}

/**
 * Encrypt and atomically persist the user's credential record.
 * @param {{ dir: string, key: string, file: string }} owner
 * @param {{ selected: string, registrations: any[] }} record
 */
export function saveVault(owner, record) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', ensureInstallation(owner.dir).key, iv);
    cipher.setAAD(Buffer.from(owner.key));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(record), 'utf8'), cipher.final()]);
    const tmp = `${owner.file}.${randomUUID()}.tmp`;
    try {
        fs.writeFileSync(tmp, Buffer.concat([iv, cipher.getAuthTag(), encrypted]), {
            mode: 0o600,
            flag: 'wx',
            flush: true,
        });
        renameAtomically(tmp, owner.file);
    } finally {
        fs.rmSync(tmp, { force: true });
    }
}

/**
 * Physically remove a corrupted credential file so the user can recover via Sign out.
 * @param {{ dir: string, key: string, file: string }} owner
 */
export function resetVault(owner) {
    fs.rmSync(owner.file, { force: true });
}

function readLockToken(lockDir) {
    try {
        return fs.readFileSync(path.join(lockDir, 'owner'), 'utf8').trim();
    } catch {
        return '';
    }
}

function releaseLockDir(lockDir, token) {
    try {
        const current = readLockToken(lockDir);
        if (current && current !== token) {
            return;
        }
        fs.rmSync(lockDir, { recursive: true, force: true });
    } catch {
        // Ignore ENOENT if a stale lock was already reaped after expiry.
    }
}

/**
 * Serialize credential operations both within this process (Promise queue) and
 * across processes sharing the same data root (lock directory with owner token).
 *
 * @template T
 * @param {{ dir: string, key: string, file: string }} owner
 * @param {(record: ReturnType<typeof emptyVaultRecord>) => Promise<T> | T} work
 * @param {{ allowCorrupted?: boolean, now?: () => number, sleepImpl?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<T>}
 */
export async function withVaultLock(owner, work, options = {}) {
    const now = options.now ?? (() => Date.now());
    const sleepImpl = options.sleepImpl ?? (ms => sleep(ms));
    const prev = inProcessQueues.get(owner.file) ?? Promise.resolve();
    let releaseQueue;
    const gate = new Promise(resolve => {
        releaseQueue = resolve;
    });
    const tail = prev.catch(() => {}).then(() => gate);
    inProcessQueues.set(owner.file, tail);

    await prev.catch(() => {});

    const lockDir = `${owner.file}.lock`;
    const lockToken = randomUUID();
    const start = now();
    let acquired = false;
    try {
        ensurePrivateDir(owner.dir);
        for (;;) {
            try {
                fs.mkdirSync(lockDir, { mode: 0o700 });
                try {
                    fs.writeFileSync(path.join(lockDir, 'owner'), lockToken, { mode: 0o600, flag: 'wx' });
                } catch {
                    // Best-effort owner tag; directory ownership still holds.
                }
                acquired = true;
                break;
            } catch (error) {
                if (error?.code !== 'EEXIST') throw error;
                try {
                    const stat = fs.statSync(lockDir);
                    if (now() - stat.mtimeMs > LOCK_STALE_MS) {
                        fs.rmSync(lockDir, { recursive: true, force: true });
                        continue;
                    }
                } catch {
                    // Another process released the lock between mkdir and stat.
                    continue;
                }
                if (now() - start > LOCK_WAIT_MS) {
                    throw new ChatGPTAuthError('Another ChatGPT operation is in progress. Try again later.', 409);
                }
                await sleepImpl(LOCK_POLL_MS);
            }
        }

        let record;
        try {
            record = loadVault(owner);
        } catch (loadError) {
            if (!options.allowCorrupted) throw loadError;
            resetVault(owner);
            record = emptyVaultRecord();
        }
        return await work(record);
    } catch (error) {
        throw toSafeAuthError(error);
    } finally {
        if (acquired) {
            releaseLockDir(lockDir, lockToken);
        }
        releaseQueue();
        if (inProcessQueues.get(owner.file) === tail) {
            inProcessQueues.delete(owner.file);
        }
    }
}
