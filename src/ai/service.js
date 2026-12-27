// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { InMemoryFs, ReadWriteFs } from 'just-bash';

import { compare as diffJsonPatch } from '../../public/scripts/util/fast-json-patch.js';
import { getSettings } from '../settings/service.js';
import { InvalidArgumentError } from '../storage/errors.js';
import { executeVfsBash } from './bash-runner.js';
import { editVfsFile, readVfsLines, writeVfsFile } from './file-ops.js';
import { computeBashExecutionLimits } from './memory-limits.js';
import { defaultAiPageBridgeHub } from './page-bridge.js';
import { createTurnLedgerManager } from './turn-ledger.js';
import { createLukerVfs } from './vfs/index.js';
import { normalizeSessionAttachments, toPublicAttachmentManifest } from './vfs/mounts/attachments-mount.js';
import { cloneJson, normalizeVfsOwner } from './vfs/path-utils.js';

const SCRATCH_ROOT_PREFIX = 'luker-ai-scratch-';
const SCRATCH_ROOT_PATTERN = /^luker-ai-scratch-(\d+)-/;
/** @type {Set<string>} */
const ownedScratchRoots = new Set();
let processExitHookInstalled = false;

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

function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err?.code === 'EPERM';
    }
}

/**
 * Remove orphaned `luker-ai-scratch-<pid>-*` directories left behind by prior
 * processes that terminated abnormally (e.g. SIGKILL / OOMKill). Live PIDs and
 * the current process are left untouched.
 *
 * @param {string} [baseDir]
 * @returns {number} Number of stale scratch root directories removed
 */
export function cleanupStaleScratchDirs(baseDir = os.tmpdir()) {
    let entries;
    try {
        entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return 0;
        throw err;
    }
    let removed = 0;
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const match = SCRATCH_ROOT_PATTERN.exec(entry.name);
        if (!match) continue;
        const pid = Number(match[1]);
        if (pid === process.pid || isPidAlive(pid)) continue;
        try {
            fs.rmSync(path.join(baseDir, entry.name), { recursive: true, force: true });
            removed += 1;
        } catch (err) {
            console.error(`[ai-service] Failed to remove stale scratch dir "${entry.name}":`, err?.message || err);
        }
    }
    return removed;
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

    for (const ev of normalized) {
        if (isSettingsDocMutation(ev)) {
            settingsCount += 1;
            const settingsPayload = Array.isArray(settingsDeltaOps) && settingsDeltaOps.length > 0
                ? { settingsDelta: { operations: settingsDeltaOps } }
                : {};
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
                && Array.isArray(settingsDeltaOps) && settingsDeltaOps.length > 0 && settingsIndex === -1
                ? { settingsDelta: { operations: settingsDeltaOps } }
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
        const extraDelta = carriesSettingsDelta && Array.isArray(settingsDeltaOps) && settingsDeltaOps.length > 0 && settingsIndex === -1
            ? { settingsDelta: { operations: settingsDeltaOps } }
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

    function getOrCreateSessionScratchFs(handle, sessionId) {
        const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
        if (!sid) {
            return new InMemoryFs();
        }
        const key = scratchKey(handle, sid);
        const existing = sessionScratches.get(key);
        if (existing) {
            return existing.fs;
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

    async function withVfsSession(owner, { sessionId = '', turnId = null, tabId = null, attachments = undefined, signal = null, trackMutations = true } = {}, fn) {
        assertOwner(owner);
        const activeTabContext = pageBridgeHub.getTabContext(owner.handle, tabId);
        const scratchFs = getOrCreateSessionScratchFs(owner.handle, sessionId);
        const mountedAttachments = attachments !== undefined
            ? setSessionAttachments(owner, sessionId, attachments)
            : getSessionAttachments(owner.handle, sessionId);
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
                        const existingSettings = await getSettings(owner);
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
            ? createNormalizedPageRpc(owner, { tabId: activeTabContext.tabId, signal })
            : null;

        const resolvedOwner = normalizeVfsOwner(owner);
        const vfs = createLukerVfs({
            owner: resolvedOwner,
            sessionId,
            turnId,
            activeTabContext,
            turnLedger,
            scratchFs,
            attachments: mountedAttachments,
            pageRpc,
            beforeSettingsWrite,
            onMutated: (event) => {
                if (event) mutations.push(event);
            },
        });

        const hasTurnOp = Boolean(turnId && typeof turnLedger?.beginTurnOperation === 'function');
        if (hasTurnOp) {
            turnLedger.beginTurnOperation(owner.handle, turnId);
        }

        try {
            return await vfs.withReadCacheScope(() => fn(vfs, scratchFs));
        } finally {
            if (
                trackMutations
                && mutations.length > 0
                && turnId
                && typeof turnLedger?.checkpointTurn === 'function'
                && (typeof turnLedger.hasActiveTurn !== 'function' || turnLedger.hasActiveTurn(resolvedOwner, turnId))
            ) {
                try {
                    await turnLedger.checkpointTurn(resolvedOwner, { sessionId, turnId });
                } catch (cpErr) {
                    console.error('[ai-service] Failed to persist incremental turn checkpoint:', cpErr?.message || cpErr);
                }
            }
            if (hasTurnOp && typeof turnLedger?.endTurnOperation === 'function') {
                turnLedger.endTurnOperation(owner.handle, turnId, {
                    isTabConnected: (tid) => Boolean(pageBridgeHub.getTabContext(owner.handle, tid)),
                });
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
        }
    }

    function beginTurn(owner, { sessionId = '', turnId, tabId = null, attachments = undefined } = {}) {
        assertOwner(owner);
        const resolvedTabId = (typeof tabId === 'string' && tabId.trim()) ? tabId.trim() : null;
        const mounted = attachments !== undefined
            ? setSessionAttachments(owner, sessionId, attachments)
            : getSessionAttachments(owner.handle, sessionId);
        const begun = turnLedger.beginTurn(owner, { sessionId, turnId, tabId: resolvedTabId });
        return {
            ...begun,
            attachments: toPublicAttachmentManifest(mounted),
        };
    }

    async function checkpointTurn(owner, { sessionId, turnId } = {}) {
        assertOwner(owner);
        return await turnLedger.checkpointTurn(normalizeVfsOwner(owner), { sessionId, turnId });
    }

    async function getTurnSummary(owner, { turnId } = {}) {
        assertOwner(owner);
        return await turnLedger.getTurnSummary(normalizeVfsOwner(owner), turnId);
    }

    async function finalizeTurn(owner, { sessionId, turnId } = {}) {
        assertOwner(owner);
        return await turnLedger.finalizeTurn(normalizeVfsOwner(owner), { sessionId, turnId });
    }

    async function revertTurn(owner, { turnId, resourceIds, tabId = null } = {}) {
        assertOwner(owner);
        const resolvedOwner = normalizeVfsOwner(owner);
        return await withVfsSession(resolvedOwner, { tabId }, async (vfs) => {
            return await turnLedger.revertTurn(resolvedOwner, {
                turnId,
                resourceIds,
                readResourceState: (rec) => vfs.readResourceState(rec),
                preflightResourceState: (payload) => vfs.preflightResourceState(payload),
                applyResourceState: (payload) => vfs.applyResourceState(payload),
            });
        });
    }

    async function execBash(owner, { sessionId = '', turnId = null, tabId = null, attachments = undefined, callId, command, cwd = '/', signal = null, executionLimits = null } = {}) {
        return await withVfsSession(owner, { sessionId, turnId, tabId, attachments, signal }, async (vfs, scratchFs) => {
            return await executeVfsBash({ vfs, scratchFs, command, cwd, callId, signal, executionLimits });
        });
    }

    async function readFile(owner, { sessionId = '', turnId = null, tabId = null, attachments = undefined, path, offset, limit, signal = null } = {}) {
        return await withVfsSession(owner, { sessionId, turnId, tabId, attachments, signal, trackMutations: false }, async (vfs) => {
            return await readVfsLines(vfs, { path, offset, limit });
        });
    }

    async function editFile(owner, { sessionId = '', turnId = null, tabId = null, attachments = undefined, path, old_string, new_string, replace_all = false, edits, signal = null } = {}) {
        return await withVfsSession(owner, { sessionId, turnId, tabId, attachments, signal }, async (vfs) => {
            return await editVfsFile(vfs, { path, old_string, new_string, replace_all, edits });
        });
    }

    async function writeFile(owner, { sessionId = '', turnId = null, tabId = null, attachments = undefined, path, content = '', delete: isDelete = false, signal = null } = {}) {
        return await withVfsSession(owner, { sessionId, turnId, tabId, attachments, signal }, async (vfs) => {
            return await writeVfsFile(vfs, { path, content, delete: isDelete });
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
            const scratchFs = getOrCreateSessionScratchFs(owner.handle, sid);
            const relDir = `/simulations/${simId}`;
            const messagesJson = JSON.stringify(res.messages ?? [], null, 2);
            const activationJson = JSON.stringify(res.activation ?? {}, null, 2);

            await scratchFs.mkdir(relDir, { recursive: true });
            await scratchFs.writeFile(`${relDir}/messages.json`, messagesJson);
            await scratchFs.writeFile(`${relDir}/activation.json`, activationJson);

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
        getTurnSummary,
        finalizeTurn,
        revertTurn,
        execBash,
        readFile,
        editFile,
        writeFile,
        requestPageAction,
        getActivePageContext,
        deleteSession,
        evictUser,
        dispose,
        getOrCreateSessionScratchFs,
    };
}

export const defaultAiService = createAiService();
