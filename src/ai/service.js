// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { InMemoryFs, ReadWriteFs } from 'just-bash';

import { getAdminSettings, getEffectiveUserQuotaBytes, getUserTotalStorageBytes } from '../admin-settings.js';
import { compare as diffJsonPatch } from '../../public/scripts/util/fast-json-patch.js';
import { getSettings } from '../settings/service.js';
import { InvalidArgumentError } from '../storage/errors.js';
import { isStorageInitialized } from '../storage/index.js';
import { evictStorageUsageCache } from '../users/quota-middleware.js';
import { getConfigValue } from '../util.js';
import { isVfsBashPythonAvailable } from './bash-capabilities.js';
import { executeVfsBash } from './bash-runner.js';
import {
    editVfsFile,
    listVfsDir,
    mkdirVfsPath,
    moveVfsPath,
    readVfsBinary,
    readVfsLines,
    removeVfsPath,
    statVfsPath,
    writeVfsBinary,
    writeVfsFile,
} from './file-ops.js';
import { computeBashExecutionLimits } from './memory-limits.js';
import { registerDefaultAiService } from './default-service-registry.js';
import { defaultAiPageBridgeHub } from './page-bridge.js';
import { cleanupStaleScratchDirs } from './scratch-cleanup.js';
import { createTurnLedgerManager } from './turn-ledger.js';
import { createLukerVfs } from './vfs/index.js';
import { normalizeSessionAttachments, toPublicAttachmentManifest } from './vfs/mounts/attachments-mount.js';
import { cloneJson, normalizeVfsOwner, vfsError } from './vfs/path-utils.js';

export { cleanupStaleScratchDirs };

const SCRATCH_ROOT_PREFIX = 'luker-ai-scratch-';
/** @type {Set<string>} */
const ownedScratchRoots = new Set();
let processExitHookInstalled = false;

async function measureDirBytes(dirPath) {
    let total = 0;
    const stack = [dirPath];
    while (stack.length > 0) {
        const current = stack.pop();
        let entries;
        try {
            entries = await fsPromises.readdir(current, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) {
                stack.push(full);
            } else if (entry.isFile()) {
                try {
                    const st = await fsPromises.lstat(full);
                    total += st.size;
                } catch {
                    // File disappeared concurrently while measuring
                }
            }
        }
    }
    return total;
}

function removeScratchDirSafe(dirPath) {
    if (!dirPath) return;
    try {
        fs.rmSync(dirPath, { recursive: true, force: true });
    } catch (err) {
        console.error(`[ai-service] Failed to remove scratch directory "${dirPath}":`, err?.message || err);
    }
}

function registerOwnedScratchRoot(rootPath) {
    ownedScratchRoots.add(rootPath);
    if (!processExitHookInstalled) {
        processExitHookInstalled = true;
        process.once('exit', () => {
            for (const dir of ownedScratchRoots) {
                removeScratchDirSafe(dir);
            }
            ownedScratchRoots.clear();
        });
    }
}

function assertOwner(owner) {
    if (!owner || typeof owner.handle !== 'string' || !owner.handle.trim()) {
        throw new InvalidArgumentError('ai-service: owner.handle must be a non-empty string');
    }
    return owner;
}

function formatFrontendLogs(res) {
    if (typeof res === 'string') return res;
    if (!res?.ok || !Array.isArray(res.entries)) return '';
    return res.entries
        .map((e) => {
            const ts = e?.timestamp || '';
            const lvl = String(e?.level || 'log').toUpperCase();
            const src = e?.source ? ` (${e.source})` : '';
            const msg = e?.message || '';
            return `[${ts}] [${lvl}]${src} ${msg}`;
        })
        .join('\n');
}

function formatWorldInfoTrace(res) {
    if (typeof res === 'string') return res;
    if (!res?.ok || !Array.isArray(res.entries)) return '';
    return res.entries.map((e) => JSON.stringify(e)).join('\n');
}

function normalizePageRpcResult(action, res) {
    switch (action) {
        case 'read_frontend_logs':
            return formatFrontendLogs(res);
        case 'read_world_info_trace':
            return formatWorldInfoTrace(res);
        case 'read_last_budget':
            return res?.ok ? (res.budget ?? { available: false }) : {};
        case 'read_plugin_regex':
            return Array.isArray(res) ? res : (Array.isArray(res?.scripts) ? res.scripts : []);
        case 'read_perf_report': {
            if (!res || res.ok !== true || !res.report || typeof res.report !== 'object' || Array.isArray(res.report)) {
                const detail = res?.error || res?.code || 'invalid response';
                const err = new Error(`read_perf_report failed: ${detail}`);
                if (typeof res?.code === 'string' && res.code) {
                    err.code = res.code;
                }
                throw err;
            }
            return res.report;
        }
        default:
            return res;
    }
}

function isSettingsDocMutation(mutation) {
    const domain = String(mutation?.domain || '').trim().toLowerCase();
    if (domain === 'ext_settings' || domain === 'regex_allowlist' || domain === 'regex:global' || domain === 'regex_global') {
        return true;
    }
    if (domain === 'settings') {
        const target = typeof mutation?.target === 'string' ? mutation.target : '';
        if (target.startsWith('global-state:') || target.startsWith('quick_replies:')) {
            return false;
        }
        return true;
    }
    return false;
}

function mayModifySettingsDoc(mutation) {
    if (isSettingsDocMutation(mutation)) return true;
    if (mutation?.settingsChanged === true) return true;
    const domain = String(mutation?.domain || '').trim().toLowerCase();
    const action = String(mutation?.action || '').trim().toLowerCase();
    return ((domain === 'worldbook' || domain === 'preset' || domain === 'theme' || domain === 'character') && (action === 'delete' || action === 'rename'))
        || (domain === 'group' && action === 'delete')
        || (domain === 'theme' && action === 'activate');
}

function normalizeMutationForBroadcast(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const domain = String(raw.domain || '').trim();
    const domainLower = domain.toLowerCase();
    const out = { ...raw };

    if (domainLower === 'bound_preset' && typeof raw.target === 'string') {
        const idx = raw.target.indexOf('#');
        if (idx > 0) {
            out.target = {
                avatar: raw.target.slice(0, idx),
                name: raw.target.slice(idx + 1),
                apiId: 'openai',
            };
        }
    } else if (domainLower === 'character_state' && typeof raw.target === 'string') {
        const idx = raw.target.indexOf('#');
        if (idx > 0) {
            out.target = {
                avatar: raw.target.slice(0, idx),
                namespace: raw.target.slice(idx + 1),
            };
        }
    } else if (domainLower === 'floor_state' && typeof raw.target === 'string') {
        const idx = raw.target.lastIndexOf('#');
        if (idx > 0) {
            out.target = {
                chatKey: raw.target.slice(0, idx),
                namespace: raw.target.slice(idx + 1),
            };
        }
    }

    return out;
}

function stableTargetKey(target) {
    if (target === null || target === undefined) return '';
    if (typeof target === 'string') return target;
    return JSON.stringify(target);
}

function coalesceMutations(rawMutations, settingsDeltaOps) {
    const normalized = rawMutations.map(normalizeMutationForBroadcast).filter(Boolean);
    if (normalized.length === 0) return [];

    const out = [];
    const indexByKey = new Map();
    let settingsIndex = -1;
    let settingsCount = 0;
    let attachedSettingsDelta = false;
    const hasSettingsDelta = Array.isArray(settingsDeltaOps) && settingsDeltaOps.length > 0;
    const consumeSettingsDelta = () => {
        if (!hasSettingsDelta || settingsIndex !== -1 || attachedSettingsDelta) return {};
        attachedSettingsDelta = true;
        return { settingsDelta: { operations: settingsDeltaOps } };
    };

    for (const ev of normalized) {
        if (isSettingsDocMutation(ev)) {
            settingsCount += 1;
            const settingsPayload = hasSettingsDelta
                ? { settingsDelta: { operations: settingsDeltaOps } }
                : {};
            if (hasSettingsDelta && attachedSettingsDelta) {
                for (const item of out) {
                    if (item && item.settingsDelta) delete item.settingsDelta;
                }
                attachedSettingsDelta = false;
            }
            if (settingsIndex === -1) {
                settingsIndex = out.length;
                out.push({ ...ev, ...settingsPayload });
            } else {
                const prev = out[settingsIndex];
                const sameTarget = prev.domain === ev.domain && stableTargetKey(prev.target) === stableTargetKey(ev.target);
                out[settingsIndex] = sameTarget
                    ? { ...ev, ...settingsPayload }
                    : {
                        domain: 'settings',
                        target: settingsCount > 1 ? 'settings' : prev.target,
                        action: 'write',
                        ...settingsPayload,
                    };
            }
            continue;
        }

        const domainLower = String(ev.domain || '').trim().toLowerCase();

        if (domainLower === 'worldbook') {
            const isRename = ev.action === 'rename' && ev.target && typeof ev.target === 'object' && ev.target.newName;
            const bookName = typeof ev.target === 'string' ? ev.target : String(ev.target?.name || ev.target?.book || '');
            const key = isRename ? `worldbook:rename:${bookName}->${ev.target.newName}` : `worldbook:${bookName}`;
            const existingIdx = indexByKey.get(key);
            const deltaPayload = (ev.action === 'delete' || ev.action === 'rename' || ev.settingsChanged === true)
                ? consumeSettingsDelta()
                : {};
            const finalTarget = isRename ? { name: bookName, newName: String(ev.target.newName) } : bookName;
            if (existingIdx === undefined) {
                indexByKey.set(key, out.length);
                out.push({
                    domain: 'worldbook',
                    target: finalTarget,
                    action: ev.action || 'write',
                    ...deltaPayload,
                });
            } else {
                out[existingIdx] = {
                    domain: 'worldbook',
                    target: finalTarget,
                    action: ev.action || out[existingIdx].action,
                    ...deltaPayload,
                };
            }
            continue;
        }

        if (domainLower === 'memory_graph') {
            const key = `memory_graph:${stableTargetKey(ev.target)}`;
            const existingIdx = indexByKey.get(key);
            const upserted = new Set(Array.isArray(ev.meta?.upsertedNodeIds) ? ev.meta.upsertedNodeIds : []);
            const deleted = new Set(Array.isArray(ev.meta?.deletedNodeIds) ? ev.meta.deletedNodeIds : []);
            const syncVectors = Boolean(ev.meta?.syncVectors);

            if (existingIdx === undefined) {
                indexByKey.set(key, out.length);
                out.push({
                    domain: 'memory_graph',
                    target: ev.target,
                    action: ev.action || 'write',
                    meta: {
                        upsertedNodeIds: [...upserted],
                        deletedNodeIds: [...deleted],
                        ...(syncVectors ? { syncVectors: true } : {}),
                    },
                });
            } else {
                const prevMeta = out[existingIdx].meta || {};
                const mergedUpserted = new Set(Array.isArray(prevMeta.upsertedNodeIds) ? prevMeta.upsertedNodeIds : []);
                const mergedDeleted = new Set(Array.isArray(prevMeta.deletedNodeIds) ? prevMeta.deletedNodeIds : []);
                for (const id of upserted) {
                    mergedDeleted.delete(id);
                    mergedUpserted.add(id);
                }
                for (const id of deleted) {
                    mergedUpserted.delete(id);
                    mergedDeleted.add(id);
                }
                const mergedSync = Boolean(prevMeta.syncVectors) || syncVectors;
                out[existingIdx] = {
                    domain: 'memory_graph',
                    target: ev.target,
                    action: ev.action || out[existingIdx].action,
                    meta: {
                        upsertedNodeIds: [...mergedUpserted],
                        deletedNodeIds: [...mergedDeleted],
                        ...(mergedSync ? { syncVectors: true } : {}),
                    },
                };
            }
            continue;
        }

        const key = `${domainLower}:${stableTargetKey(ev.target)}`;
        const existingIdx = indexByKey.get(key);
        const carriesSettingsDelta = (
            ev.settingsChanged === true
            || (domainLower === 'preset' && ev.action === 'delete')
            || (domainLower === 'theme' && (ev.action === 'delete' || ev.action === 'rename' || ev.action === 'activate'))
        );
        const extraDelta = carriesSettingsDelta
            ? consumeSettingsDelta()
            : {};
        const finalEv = { ...ev, ...extraDelta };
        delete finalEv.settingsChanged;
        if (existingIdx === undefined) {
            indexByKey.set(key, out.length);
            out.push(finalEv);
        } else {
            out[existingIdx] = finalEv;
        }
    }

    if (settingsIndex === -1 && Array.isArray(settingsDeltaOps) && settingsDeltaOps.length > 0) {
        const alreadyCarried = out.some(item => Array.isArray(item?.settingsDelta?.operations) && item.settingsDelta.operations.length > 0);
        if (!alreadyCarried) {
            out.push({
                domain: 'settings',
                target: 'settings',
                action: 'write',
                settingsDelta: { operations: settingsDeltaOps },
            });
        }
    }

    return out;
}

/**
 * Create the server-authoritative AI workbench service unifying `LukerVfs`,
 * sandboxed `just-bash`, file ops, `turnLedger`, per-session `/scratch`
 * persistence, and the WebSocket Page Bridge hub.
 *
 * @param {{
 *   pageBridgeHub?: ReturnType<import('./page-bridge.js').createAiPageBridgeHub>,
 *   turnLedger?: ReturnType<typeof createTurnLedgerManager>,
 *   scratchBaseDir?: string | null,
 * }} [deps]
 */
export function createAiService({
    pageBridgeHub = defaultAiPageBridgeHub,
    turnLedger = createTurnLedgerManager(),
    scratchBaseDir = null,
    enableUserAccounts = undefined,
    resolveUserQuotaBytes = null,
} = {}) {
    /** @type {Map<string, { handle: string, dir: string, fs: ReadWriteFs }>} */
    const sessionScratches = new Map();
    /** @type {Map<string, { handle: string, entries: Array<object> }>} */
    const sessionAttachments = new Map();

    let ownedScratchRoot = null;

    function cleanupOwnedScratchRoot() {
        if (!ownedScratchRoot) return;
        const target = ownedScratchRoot;
        ownedScratchRoot = null;
        ownedScratchRoots.delete(target);
        removeScratchDirSafe(target);
    }

    function ensureScratchRoot() {
        if (typeof scratchBaseDir === 'string' && scratchBaseDir.trim()) {
            fs.mkdirSync(scratchBaseDir, { recursive: true });
            return scratchBaseDir;
        }
        if (!ownedScratchRoot) {
            ownedScratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${SCRATCH_ROOT_PREFIX}${process.pid}-`));
            registerOwnedScratchRoot(ownedScratchRoot);
        }
        return ownedScratchRoot;
    }

    if (typeof pageBridgeHub?.addConnectListener === 'function' && typeof turnLedger?.markTabConnected === 'function') {
        pageBridgeHub.addConnectListener(({ handle, tabId }) => {
            turnLedger.markTabConnected(handle, tabId);
        });
    }
    if (typeof pageBridgeHub?.addDisconnectListener === 'function' && typeof turnLedger?.evictTabActiveTurns === 'function') {
        pageBridgeHub.addDisconnectListener(({ handle, tabId }) => {
            turnLedger.evictTabActiveTurns(handle, tabId);
        });
    }

    function scratchKey(handle, sessionId) {
        return `${handle}\0${sessionId}`;
    }

    function sessionScratchDirName(handle, sessionId) {
        return crypto.createHash('sha256').update(`${handle}\0${sessionId}`).digest('hex').slice(0, 32);
    }

    function isMultiUserMode() {
        return typeof enableUserAccounts === 'boolean'
            ? enableUserAccounts
            : getConfigValue('enableUserAccounts', false, 'boolean');
    }

    function evictOldestScratchForHandle(handle, excludeKey = null) {
        for (const [k, entry] of sessionScratches.entries()) {
            if (entry.handle === handle && k !== excludeKey) {
                sessionScratches.delete(k);
                removeScratchDirSafe(entry.dir);
                return true;
            }
        }
        return false;
    }

    function getOrCreateSessionScratchFs(handle, sessionId, { create = true } = {}) {
        const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
        if (!sid) {
            return new InMemoryFs();
        }
        const key = scratchKey(handle, sid);
        const existing = sessionScratches.get(key);
        if (existing) {
            // Refresh LRU order so quota-driven eviction drops the least recently used session first.
            sessionScratches.delete(key);
            sessionScratches.set(key, existing);
            return existing.fs;
        }
        if (!create) {
            return new InMemoryFs();
        }
        const root = ensureScratchRoot();
        const sessionDir = path.join(root, sessionScratchDirName(handle, sid));
        fs.mkdirSync(sessionDir, { recursive: true });
        const scratchFs = new ReadWriteFs({
            root: sessionDir,
            allowSymlinks: true,
            maxFileReadSize: computeBashExecutionLimits().maxInputBytes,
        });
        sessionScratches.set(key, { handle, dir: sessionDir, fs: scratchFs });
        return scratchFs;
    }

    async function getUserScratchBytes(handle) {
        if (typeof handle !== 'string' || !handle) return 0;
        let total = 0;
        for (const entry of sessionScratches.values()) {
            if (entry.handle === handle) {
                total += await measureDirBytes(entry.dir);
            }
        }
        return total;
    }

    async function resolveEffectiveQuotaForOwner(owner) {
        if (!isMultiUserMode() || owner?.isAdmin) {
            return -1;
        }
        if (typeof resolveUserQuotaBytes === 'function') {
            const q = await resolveUserQuotaBytes(owner);
            return Number.isFinite(q) ? q : -1;
        }
        const settings = await getAdminSettings();
        return getEffectiveUserQuotaBytes({ storageQuotaBytes: owner?.storageQuotaBytes }, settings);
    }

    async function enforceUserScratchQuota(owner, activeKey = null, { preScratchBytes = 0 } = {}) {
        let scratchBytes = await getUserScratchBytes(owner.handle);
        // Never reject or evict when /scratch occupies 0 bytes or did not grow (e.g. rm / read-only bash).
        if (scratchBytes === 0 || scratchBytes <= preScratchBytes) {
            return;
        }
        const quotaBytes = await resolveEffectiveQuotaForOwner(owner);
        if (!Number.isFinite(quotaBytes) || quotaBytes < 0) {
            return;
        }
        const persistentBytes = owner?.directories?.root
            ? await getUserTotalStorageBytes(owner.handle, owner.directories.root)
            : 0;
        while (persistentBytes + scratchBytes > quotaBytes && evictOldestScratchForHandle(owner.handle, activeKey)) {
            scratchBytes = await getUserScratchBytes(owner.handle);
        }
        if (scratchBytes > 0 && persistentBytes + scratchBytes > quotaBytes) {
            if (activeKey && sessionScratches.has(activeKey)) {
                const active = sessionScratches.get(activeKey);
                sessionScratches.delete(activeKey);
                removeScratchDirSafe(active.dir);
            }
            evictStorageUsageCache(owner.handle);
            throw vfsError(
                'ENOSPC',
                `Storage quota exceeded across user data and /scratch (${persistentBytes + scratchBytes} bytes > ${quotaBytes} bytes).`,
            );
        }
    }

    function setSessionAttachments(owner, sessionId, rawAttachments) {
        const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
        const normalized = normalizeSessionAttachments(owner, rawAttachments);
        if (sid) {
            sessionAttachments.set(scratchKey(owner.handle, sid), { handle: owner.handle, entries: normalized });
        }
        return normalized;
    }

    function getSessionAttachments(handle, sessionId) {
        const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
        if (!sid) return [];
        return sessionAttachments.get(scratchKey(handle, sid))?.entries || [];
    }

    function deleteSession(owner, { sessionId } = {}) {
        assertOwner(owner);
        const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
        if (!sid) {
            throw new InvalidArgumentError('ai-service: sessionId must be a non-empty string');
        }
        const key = scratchKey(owner.handle, sid);
        const existingScratch = sessionScratches.get(key);
        const deletedScratch = sessionScratches.delete(key);
        if (existingScratch?.dir) {
            removeScratchDirSafe(existingScratch.dir);
        }
        const deletedAttachments = sessionAttachments.delete(key);
        if (typeof turnLedger?.evictSessionActiveTurns === 'function') {
            turnLedger.evictSessionActiveTurns(owner.handle, sid);
        }
        return { ok: true, deleted: deletedScratch || deletedAttachments };
    }

    /**
     * Evict all AI session state (disk scratchpads, active turns) and
     * disconnect all `/api/ai/ws-bridge` WebSocket connections for `handle`.
     *
     * @param {string} handle
     * @returns {{ evictedScratches: number, evictedTurns: number, disconnectedSockets: number }}
     */
    function evictUser(handle) {
        if (typeof handle !== 'string' || !handle) {
            return { evictedScratches: 0, evictedTurns: 0, disconnectedSockets: 0 };
        }
        let evictedScratches = 0;
        for (const [key, entry] of sessionScratches.entries()) {
            if (entry.handle === handle) {
                sessionScratches.delete(key);
                removeScratchDirSafe(entry.dir);
                evictedScratches += 1;
            }
        }
        for (const [key, entry] of sessionAttachments.entries()) {
            if (entry.handle === handle) {
                sessionAttachments.delete(key);
            }
        }
        const evictedTurns = typeof turnLedger?.evictUserActiveTurns === 'function'
            ? turnLedger.evictUserActiveTurns(handle)
            : 0;
        const disconnectedSockets = typeof pageBridgeHub?.disconnectUser === 'function'
            ? pageBridgeHub.disconnectUser(handle)
            : 0;
        return { evictedScratches, evictedTurns, disconnectedSockets };
    }

    function dispose() {
        for (const entry of sessionScratches.values()) {
            removeScratchDirSafe(entry.dir);
        }
        sessionScratches.clear();
        sessionAttachments.clear();
        cleanupOwnedScratchRoot();
    }

    function createNormalizedPageRpc(owner, { tabId, signal } = {}) {
        const ctx = pageBridgeHub.getTabContext(owner.handle, tabId);
        if (!ctx) return null;
        return async (action, params = {}) => {
            const raw = await pageBridgeHub.requestPageAction(owner.handle, {
                tabId: ctx.tabId,
                action,
                params,
                signal,
            });
            return normalizePageRpcResult(action, raw);
        };
    }

    function emitTurnUpdated(handle, { event, turn = null, sourceTabId = null } = {}) {
        if (typeof pageBridgeHub?.broadcastTurnEvent !== 'function') return;
        pageBridgeHub.broadcastTurnEvent(handle, { event, turn, sourceTabId });
    }

    async function readLightTurnDescriptor(owner, turnId) {
        if (!turnId || typeof turnLedger?.getTurnSummary !== 'function') return null;
        try {
            const summary = await turnLedger.getTurnSummary(owner, turnId);
            if (!summary) return null;
            return {
                turnId: summary.turnId,
                sessionId: summary.sessionId,
                source: summary.source || '',
                status: summary.status,
                startedAt: summary.startedAt || null,
                updatedAt: summary.updatedAt || null,
                finalizedAt: summary.finalizedAt || null,
                revertedAt: summary.revertedAt || null,
                revertedResourceIds: Array.isArray(summary.revertedResourceIds) ? summary.revertedResourceIds : [],
                changes: Array.isArray(summary.changes)
                    ? summary.changes.map(c => ({
                        resourceId: c.resourceId,
                        path: c.path,
                        label: c.label,
                        action: c.action,
                    }))
                    : [],
            };
        } catch {
            return null;
        }
    }

    async function withVfsSession(owner, {
        sessionId = '',
        turnId = null,
        tabId = null,
        source = '',
        attachments = undefined,
        signal = null,
        trackMutations = true,
        autoTurn = true,
        enforceQuota = true,
        createScratch = trackMutations,
    } = {}, fn) {
        assertOwner(owner);
        const resolvedOwner = normalizeVfsOwner(owner);
        const activeTabContext = pageBridgeHub.getTabContext(resolvedOwner.handle, tabId);
        const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
        const preScratchBytes = (trackMutations && enforceQuota && sid)
            ? await getUserScratchBytes(resolvedOwner.handle)
            : 0;
        const scratchFs = getOrCreateSessionScratchFs(resolvedOwner.handle, sid, { create: createScratch });
        const mountedAttachments = attachments !== undefined
            ? setSessionAttachments(resolvedOwner, sessionId, attachments)
            : getSessionAttachments(resolvedOwner.handle, sessionId);
        const mutations = [];

        let preSettingsSnapshot = null;
        let preSettingsCaptured = false;
        let preSettingsPromise = null;

        const beforeSettingsWrite = trackMutations
            ? () => {
                if (preSettingsCaptured) return preSettingsPromise;
                preSettingsCaptured = true;
                preSettingsPromise = (async () => {
                    try {
                        const existingSettings = await getSettings(resolvedOwner);
                        if (existingSettings && typeof existingSettings === 'object') {
                            preSettingsSnapshot = cloneJson(existingSettings);
                        }
                    } catch {
                        // Storage may not be initialized in pure /scratch or unit-test invocations
                    }
                })();
                return preSettingsPromise;
            }
            : null;

        const pageRpc = activeTabContext
            ? createNormalizedPageRpc(resolvedOwner, { tabId: activeTabContext.tabId, signal })
            : null;

        const assertWriteQuota = (trackMutations && enforceQuota)
            ? async (additionalBytes = 0) => {
                const quotaBytes = await resolveEffectiveQuotaForOwner(resolvedOwner);
                if (!Number.isFinite(quotaBytes) || quotaBytes < 0) {
                    return;
                }
                const persistentBytes = resolvedOwner?.directories?.root
                    ? await getUserTotalStorageBytes(resolvedOwner.handle, resolvedOwner.directories.root)
                    : 0;
                const scratchBytes = await getUserScratchBytes(resolvedOwner.handle);
                const projected = persistentBytes + scratchBytes + Math.max(0, Number(additionalBytes) || 0);
                if (projected > quotaBytes) {
                    throw vfsError(
                        'ENOSPC',
                        `Storage quota exceeded (${projected} bytes > ${quotaBytes} bytes). Delete unused files to free space.`,
                    );
                }
            }
            : null;

        let effectiveTurnId = turnId;
        let implicitTurnActive = false;
        if (
            trackMutations
            && autoTurn
            && !effectiveTurnId
            && isStorageInitialized()
            && Boolean(resolvedOwner?.directories?.root)
            && typeof turnLedger?.beginTurn === 'function'
            && typeof turnLedger?.finalizeTurn === 'function'
        ) {
            const autoId = `auto_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
            turnLedger.beginTurn(resolvedOwner, {
                sessionId,
                turnId: autoId,
                tabId: tabId || activeTabContext?.tabId || null,
                source,
            });
            effectiveTurnId = autoId;
            implicitTurnActive = true;
        }

        let turnOpAdmitted = null;
        if (trackMutations && effectiveTurnId) {
            if (typeof turnLedger?.enterTurnOperation === 'function') {
                const admission = await turnLedger.enterTurnOperation(resolvedOwner, {
                    sessionId,
                    turnId: effectiveTurnId,
                });
                turnOpAdmitted = admission.active;
            } else if (typeof turnLedger?.beginTurnOperation === 'function') {
                turnOpAdmitted = turnLedger.beginTurnOperation(resolvedOwner.handle, effectiveTurnId) !== false;
            }
        }

        let fnResult;
        let fnSucceeded = false;
        try {
            const vfs = createLukerVfs({
                owner: resolvedOwner,
                sessionId,
                turnId: effectiveTurnId,
                turnOpAdmitted,
                activeTabContext,
                turnLedger,
                scratchFs,
                attachments: mountedAttachments,
                pageRpc,
                beforeSettingsWrite,
                enableUserAccounts,
                assertWriteQuota,
                onMutated: (event) => {
                    if (event) mutations.push(event);
                },
            });
            fnResult = await vfs.withReadCacheScope(() => fn(vfs, scratchFs));
            if (trackMutations && enforceQuota && sid && sessionScratches.has(scratchKey(resolvedOwner.handle, sid))) {
                await enforceUserScratchQuota(resolvedOwner, scratchKey(resolvedOwner.handle, sid), { preScratchBytes });
            }
            fnSucceeded = true;
        } finally {
            try {
                if (trackMutations && (mutations.length > 0 || (sid && sessionScratches.has(scratchKey(owner.handle, sid))))) {
                    evictStorageUsageCache(owner.handle);
                }
                if (
                    !implicitTurnActive
                    && trackMutations
                    && mutations.length > 0
                    && effectiveTurnId
                    && turnOpAdmitted === true
                    && typeof turnLedger?.checkpointTurn === 'function'
                    && (typeof turnLedger.hasActiveTurn !== 'function' || turnLedger.hasActiveTurn(resolvedOwner, effectiveTurnId))
                    && (typeof turnLedger.isTurnFinalizing !== 'function' || !turnLedger.isTurnFinalizing(resolvedOwner, effectiveTurnId))
                ) {
                    try {
                        const cp = await turnLedger.checkpointTurn(resolvedOwner, { sessionId, turnId: effectiveTurnId });
                        if (Array.isArray(cp?.changes) && cp.changes.length > 0) {
                            const desc = await readLightTurnDescriptor(resolvedOwner, effectiveTurnId);
                            emitTurnUpdated(resolvedOwner.handle, {
                                event: 'checkpointed',
                                turn: desc,
                                sourceTabId: tabId || activeTabContext?.tabId || null,
                            });
                        }
                    } catch (cpErr) {
                        console.error('[ai-service] Failed to persist incremental turn checkpoint:', cpErr?.message || cpErr);
                    }
                }
                if (trackMutations && mutations.length > 0) {
                    let settingsDeltaOps = [];
                    if (mutations.some(mayModifySettingsDoc)) {
                        try {
                            const postSettings = (await getSettings(owner)) || {};
                            settingsDeltaOps = diffJsonPatch(preSettingsSnapshot || {}, postSettings);
                        } catch (err) {
                            console.error('[ai-service] Failed to compute settingsDelta for ai_vfs_mutated:', err?.message || err);
                        }
                    }
                    const coalesced = coalesceMutations(mutations, settingsDeltaOps);
                    if (coalesced.length > 0) {
                        pageBridgeHub.broadcastMutations(owner.handle, {
                            sourceTabId: tabId || activeTabContext?.tabId || null,
                            mutations: coalesced,
                        });
                    }
                }
            } finally {
                if (turnOpAdmitted === true && typeof turnLedger?.endTurnOperation === 'function') {
                    turnLedger.endTurnOperation(owner.handle, effectiveTurnId, {
                        isTabConnected: (tid) => Boolean(pageBridgeHub.getTabContext(owner.handle, tid)),
                    });
                }
                if (implicitTurnActive && effectiveTurnId) {
                    try {
                        const fin = await turnLedger.finalizeTurn(resolvedOwner, { sessionId, turnId: effectiveTurnId });
                        if (Array.isArray(fin?.changes) && fin.changes.length > 0) {
                            const desc = await readLightTurnDescriptor(resolvedOwner, effectiveTurnId);
                            emitTurnUpdated(resolvedOwner.handle, {
                                event: 'finalized',
                                turn: desc,
                                sourceTabId: tabId || activeTabContext?.tabId || null,
                            });
                            if (
                                fnSucceeded
                                && fnResult
                                && typeof fnResult === 'object'
                                && !Array.isArray(fnResult)
                                && !Buffer.isBuffer(fnResult)
                                && !Object.hasOwn(fnResult, 'turnId')
                            ) {
                                fnResult = { ...fnResult, turnId: effectiveTurnId };
                            }
                        }
                    } catch (finErr) {
                        console.error('[ai-service] Failed to finalize implicit turn:', finErr?.message || finErr);
                    }
                }
            }
        }
        return fnResult;
    }

    function beginTurn(owner, { sessionId = '', turnId, tabId = null, source = '', attachments = undefined } = {}) {
        assertOwner(owner);
        const resolvedTabId = (typeof tabId === 'string' && tabId.trim()) ? tabId.trim() : null;
        const mounted = attachments !== undefined
            ? setSessionAttachments(owner, sessionId, attachments)
            : getSessionAttachments(owner.handle, sessionId);
        const begun = turnLedger.beginTurn(owner, { sessionId, turnId, tabId: resolvedTabId, source });
        return {
            ...begun,
            attachments: toPublicAttachmentManifest(mounted),
            capabilities: {
                bashPython: isVfsBashPythonAvailable(),
            },
        };
    }

    async function checkpointTurn(owner, { sessionId, turnId } = {}) {
        assertOwner(owner);
        const resolvedOwner = normalizeVfsOwner(owner);
        const result = await turnLedger.checkpointTurn(resolvedOwner, { sessionId, turnId });
        if (Array.isArray(result?.changes) && result.changes.length > 0) {
            const desc = await readLightTurnDescriptor(resolvedOwner, result.turnId);
            emitTurnUpdated(resolvedOwner.handle, { event: 'checkpointed', turn: desc });
        }
        return result;
    }

    async function listTurns(owner) {
        assertOwner(owner);
        return await turnLedger.listTurns(normalizeVfsOwner(owner));
    }

    async function getTurnSummary(owner, { turnId } = {}) {
        assertOwner(owner);
        return await turnLedger.getTurnSummary(normalizeVfsOwner(owner), turnId);
    }

    async function finalizeTurn(owner, { sessionId, turnId } = {}) {
        assertOwner(owner);
        const resolvedOwner = normalizeVfsOwner(owner);
        const result = await turnLedger.finalizeTurn(resolvedOwner, { sessionId, turnId });
        if (Array.isArray(result?.changes) && result.changes.length > 0) {
            const desc = await readLightTurnDescriptor(resolvedOwner, result.turnId);
            emitTurnUpdated(resolvedOwner.handle, { event: 'finalized', turn: desc });
        }
        return result;
    }

    async function revertTurn(owner, { turnId, resourceIds, tabId = null } = {}) {
        assertOwner(owner);
        const resolvedOwner = normalizeVfsOwner(owner);
        const result = await withVfsSession(resolvedOwner, { tabId, autoTurn: false, enforceQuota: false, createScratch: false }, async (vfs) => {
            return await turnLedger.revertTurn(resolvedOwner, {
                turnId,
                resourceIds,
                readResourceState: (rec) => vfs.readResourceState(rec),
                preflightResourceState: (payload) => vfs.preflightResourceState(payload),
                applyResourceState: (payload) => vfs.applyResourceState(payload),
            });
        });
        if (result?.ok) {
            const desc = await readLightTurnDescriptor(resolvedOwner, turnId);
            emitTurnUpdated(resolvedOwner.handle, {
                event: 'reverted',
                turn: desc,
                sourceTabId: tabId ?? null,
            });
        }
        return result;
    }

    async function execBash(owner, { sessionId = '', turnId = null, tabId = null, source = '', attachments = undefined, callId, command, cwd = '/', signal = null, executionLimits = null, spill = true } = {}) {
        return await withVfsSession(owner, { sessionId, turnId, tabId, source, attachments, signal }, async (vfs, scratchFs) => {
            return await executeVfsBash({ vfs, scratchFs, command, cwd, callId, signal, executionLimits, spill });
        });
    }

    async function readFile(owner, { sessionId = '', turnId = null, tabId = null, attachments = undefined, path, offset, limit, signal = null } = {}) {
        return await withVfsSession(owner, { sessionId, turnId, tabId, attachments, signal, trackMutations: false }, async (vfs) => {
            return await readVfsLines(vfs, { path, offset, limit });
        });
    }

    async function editFile(owner, { sessionId = '', turnId = null, tabId = null, source = '', attachments = undefined, path, old_string, new_string, replace_all = false, edits, signal = null } = {}) {
        return await withVfsSession(owner, { sessionId, turnId, tabId, source, attachments, signal }, async (vfs) => {
            return await editVfsFile(vfs, { path, old_string, new_string, replace_all, edits });
        });
    }

    async function writeFile(owner, { sessionId = '', turnId = null, tabId = null, source = '', attachments = undefined, path, content = '', delete: isDelete = false, recursive = false, force = false, signal = null } = {}) {
        return await withVfsSession(owner, {
            sessionId,
            turnId,
            tabId,
            source,
            attachments,
            signal,
            enforceQuota: !isDelete,
            createScratch: !isDelete,
        }, async (vfs) => {
            return await writeVfsFile(vfs, { path, content, delete: isDelete, recursive, force });
        });
    }

    async function statFile(owner, { sessionId = '', turnId = null, tabId = null, attachments = undefined, path, signal = null } = {}) {
        return await withVfsSession(owner, { sessionId, turnId, tabId, attachments, signal, trackMutations: false }, async (vfs) => {
            return await statVfsPath(vfs, { path });
        });
    }

    async function listDir(owner, { sessionId = '', turnId = null, tabId = null, attachments = undefined, path = '/', recursive = false, signal = null } = {}) {
        return await withVfsSession(owner, { sessionId, turnId, tabId, attachments, signal, trackMutations: false }, async (vfs) => {
            return await listVfsDir(vfs, { path, recursive });
        });
    }

    async function moveFile(owner, { sessionId = '', turnId = null, tabId = null, source = '', attachments = undefined, src, dest, signal = null } = {}) {
        return await withVfsSession(owner, { sessionId, turnId, tabId, source, attachments, signal }, async (vfs) => {
            return await moveVfsPath(vfs, { src, dest });
        });
    }

    async function mkdir(owner, { sessionId = '', turnId = null, tabId = null, source = '', attachments = undefined, path, recursive = false, signal = null } = {}) {
        return await withVfsSession(owner, { sessionId, turnId, tabId, source, attachments, signal }, async (vfs) => {
            return await mkdirVfsPath(vfs, { path, recursive });
        });
    }

    async function removeFile(owner, { sessionId = '', turnId = null, tabId = null, source = '', attachments = undefined, path, recursive = false, force = false, signal = null } = {}) {
        return await withVfsSession(owner, {
            sessionId,
            turnId,
            tabId,
            source,
            attachments,
            signal,
            enforceQuota: false,
            createScratch: false,
        }, async (vfs) => {
            return await removeVfsPath(vfs, { path, recursive, force });
        });
    }

    async function readBinary(owner, { sessionId = '', turnId = null, tabId = null, attachments = undefined, path, signal = null } = {}) {
        return await withVfsSession(owner, { sessionId, turnId, tabId, attachments, signal, trackMutations: false }, async (vfs) => {
            return await readVfsBinary(vfs, { path });
        });
    }

    async function writeBinary(owner, { sessionId = '', turnId = null, tabId = null, source = '', attachments = undefined, path, content, signal = null } = {}) {
        return await withVfsSession(owner, { sessionId, turnId, tabId, source, attachments, signal }, async (vfs) => {
            return await writeVfsBinary(vfs, { path, content });
        });
    }

    async function requestPageAction(owner, { sessionId = '', tabId = null, action, params = {}, signal = null } = {}) {
        assertOwner(owner);
        const res = await pageBridgeHub.requestPageAction(owner.handle, {
            tabId,
            action,
            params,
            signal,
        });

        const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
        if (action === 'prompt_simulate' && res?.ok === true && sid) {
            const simId = `sim_${crypto.randomUUID().slice(0, 8)}`;
            const preScratchBytes = await getUserScratchBytes(owner.handle);
            const scratchFs = getOrCreateSessionScratchFs(owner.handle, sid);
            const relDir = `/simulations/${simId}`;
            const messagesJson = JSON.stringify(res.messages ?? [], null, 2);
            const activationJson = JSON.stringify(res.activation ?? {}, null, 2);

            await scratchFs.mkdir(relDir, { recursive: true });
            await scratchFs.writeFile(`${relDir}/messages.json`, messagesJson);
            await scratchFs.writeFile(`${relDir}/activation.json`, activationJson);
            await enforceUserScratchQuota(normalizeVfsOwner(owner), scratchKey(owner.handle, sid), { preScratchBytes });
            evictStorageUsageCache(owner.handle);

            return {
                ok: true,
                simulationId: simId,
                scratchDir: `/scratch${relDir}`,
                messagesPath: `/scratch${relDir}/messages.json`,
                activationPath: `/scratch${relDir}/activation.json`,
                totalTokens: res.totalTokens ?? 0,
                maxContext: res.maxContext ?? 0,
                breakdown: res.breakdown ?? {},
                messageCount: Array.isArray(res.messages) ? res.messages.length : 0,
            };
        }

        return res;
    }

    function getActivePageContext(owner, { tabId = null } = {}) {
        assertOwner(owner);
        return pageBridgeHub.getTabContext(owner.handle, tabId);
    }

    return {
        beginTurn,
        checkpointTurn,
        listTurns,
        getTurnSummary,
        finalizeTurn,
        revertTurn,
        execBash,
        readFile,
        editFile,
        writeFile,
        statFile,
        listDir,
        moveFile,
        mkdir,
        removeFile,
        readBinary,
        writeBinary,
        requestPageAction,
        getActivePageContext,
        deleteSession,
        evictUser,
        dispose,
        getOrCreateSessionScratchFs,
        getUserScratchBytes,
    };
}

export const defaultAiService = createAiService();
registerDefaultAiService(defaultAiService);
