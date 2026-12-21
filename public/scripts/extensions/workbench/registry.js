// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Order-independent registry behind the Workbench public API: workspaces,
// iterate targets, Ask providers, Suggest rule providers, extension settings
// declarations, and deferred/live open() routing. Safe to use before DOM ready
// or APP_READY.

import { accountLocalStorage } from '../../lens-shared/current-account.js';
import { createSettingsRegistry } from './model/settings-registry.js';
import { validateAgentToolSpec } from './model/custom-tools.js';

const SETTINGS_KEY = 'workbench';
const LEGACY_SETTINGS_KEY = 'luker_workbench';
const FIRST_RUN_SIMPLE_STORAGE_KEY = 'wb.firstRunSimple';
const ENTRY_MODES = new Set(['topbar', 'pill', 'menu']);

const defaultGetContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

function readRawWorkbenchSettings(ctx = defaultGetContext()) {
    const ext = ctx?.extensionSettings;
    if (!ext || typeof ext !== 'object') return null;
    const raw = ext[SETTINGS_KEY] ?? ext[LEGACY_SETTINGS_KEY];
    return raw && typeof raw === 'object' ? raw : null;
}

function normalizeUiMode(mode) {
    return mode === 'simple' ? 'simple' : 'advanced';
}

function normalizeEntryMode(mode) {
    return ENTRY_MODES.has(mode) ? mode : 'topbar';
}

export function markFirstRunSimpleDefault(ctx = defaultGetContext()) {
    const resolvedCtx = ctx || defaultGetContext();
    if (resolvedCtx?.wasFirstRunAtBoot?.() !== true) return;
    const raw = readRawWorkbenchSettings(resolvedCtx);
    if (raw?.uiMode === 'simple' || raw?.uiMode === 'advanced') return;
    accountLocalStorage(resolvedCtx)?.setItem?.(FIRST_RUN_SIMPLE_STORAGE_KEY, '1');
}

export function clearFirstRunSimpleDefault(ctx = defaultGetContext()) {
    const resolvedCtx = ctx || defaultGetContext();
    accountLocalStorage(resolvedCtx)?.removeItem?.(FIRST_RUN_SIMPLE_STORAGE_KEY);
}

export function resolveUiMode(ctx = defaultGetContext(), fallback = null) {
    const raw = readRawWorkbenchSettings(ctx);
    if (raw?.uiMode === 'simple' || raw?.uiMode === 'advanced') return raw.uiMode;
    if (ctx?.wasFirstRunAtBoot?.() === true) return 'simple';
    if (accountLocalStorage(ctx)?.getItem?.(FIRST_RUN_SIMPLE_STORAGE_KEY) === '1') return 'simple';
    return fallback === 'simple' || fallback === 'advanced' ? fallback : 'advanced';
}

async function persistWorkbenchSettings(ctx) {
    if (typeof ctx?.saveSettings === 'function') {
        const outcome = await ctx.saveSettings();
        if (outcome && typeof outcome === 'object' && outcome.ok === false && outcome.status !== 'deferred') {
            throw new Error(String(outcome.error || outcome.message || outcome.status || 'Failed to save the settings'));
        }
        return outcome;
    }
    ctx?.saveSettingsDebounced?.();
    return undefined;
}

function resolveEntryMode(ctx = defaultGetContext(), fallback = 'topbar') {
    const raw = readRawWorkbenchSettings(ctx);
    if (ENTRY_MODES.has(raw?.entryMode)) return raw.entryMode;
    // 老配置中若显式关闭了悬浮胶囊，则温和兼容为仅菜单与快捷键模式
    if (raw && raw.pill === false) return 'menu';
    return normalizeEntryMode(fallback);
}

function cloneDescriptorObject(obj, overrides = {}) {
    const descriptors = Object.getOwnPropertyDescriptors(obj);
    for (const [key, value] of Object.entries(overrides)) {
        descriptors[key] = { value, writable: true, enumerable: true, configurable: true };
    }
    return Object.defineProperties({}, descriptors);
}

function sortEntries(entries) {
    return [...entries]
        .sort((a, b) => {
            const ao = Number.isFinite(Number(a.def.order)) ? Number(a.def.order) : 0;
            const bo = Number.isFinite(Number(b.def.order)) ? Number(b.def.order) : 0;
            if (ao !== bo) return ao - bo;
            return a.seq - b.seq;
        })
        .map(entry => cloneDescriptorObject(entry.def));
}

/**
 * 统一判断已注册条目（工作区、迭代目标、问问数据提供方、建议规则提供方）当前是否启用。
 * 支持 `isEnabled(ctx)` / `isEnabled: boolean`，以及简易版下的 `advancedOnly: true` 门控。
 */
export function isEntryEnabled(entry, { ctx = null, uiMode = null } = {}) {
    if (!entry) return false;
    const resolvedCtx = ctx || defaultGetContext();
    const hasPredicate = typeof entry.isEnabled === 'function';
    if (hasPredicate) {
        try {
            if (!entry.isEnabled(resolvedCtx)) return false;
        } catch (err) {
            console.error('[workbench/registry] isEnabled check failed for', entry.id, err);
            return false;
        }
    } else if (entry.isEnabled === false) {
        return false;
    }
    const mode = uiMode === 'simple' || uiMode === 'advanced'
        ? uiMode
        : resolveUiMode(resolvedCtx);
    if (mode === 'simple' && entry.advancedOnly === true) {
        // 简易版下，仅在条目通过 isEnabled(ctx) 显式启用时展示 advancedOnly 条目
        return hasPredicate;
    }
    return true;
}

export function isWorkspaceEnabled(ws, opts = {}) {
    return isEntryEnabled(ws, opts);
}

export function createWorkbenchRegistry() {
    const workspaces = new Map();
    const iterateTargets = new Map();
    const askProviders = new Map();
    const suggestRuleProviders = new Map();
    const agentTools = new Map();
    const listeners = new Set();
    const uiModeListeners = new Set();
    let seq = 0;
    let openHandler = null;
    let collapseHandler = null;
    let presetPackModalHandler = null;
    let pendingOpen = null;
    let pendingPresetPackModal = null;
    let fallbackUiMode = null;
    let fallbackEntryMode = 'topbar';
    let scheduledNotify = false;
    let notifyToken = 0;
    const settings = createSettingsRegistry({
        onChange: () => notify(),
        onExternalChange: () => scheduleNotify(),
        open: (opts) => open(opts),
    });

    function notify() {
        scheduledNotify = false;
        notifyToken += 1;
        for (const fn of [...listeners]) {
            try {
                fn();
            } catch (err) {
                console.error('[workbench/registry] subscriber failed', err);
            }
        }
    }

    function scheduleNotify() {
        if (scheduledNotify) return;
        scheduledNotify = true;
        const token = notifyToken;
        queueMicrotask(() => {
            if (!scheduledNotify || notifyToken !== token) return;
            notify();
        });
    }

    function notifyUiMode(next, prev) {
        for (const fn of [...uiModeListeners]) {
            try {
                fn(next, prev);
            } catch (err) {
                console.error('[workbench/registry] uiMode listener failed', err);
            }
        }
    }

    function getUiMode(ctx = null) {
        return resolveUiMode(ctx || defaultGetContext(), fallbackUiMode);
    }

    async function setUiMode(mode, ctx = null) {
        const resolvedCtx = ctx || defaultGetContext();
        const prev = getUiMode(resolvedCtx);
        const next = normalizeUiMode(mode);
        const prevFallback = fallbackUiMode;
        fallbackUiMode = next;
        const ext = resolvedCtx?.extensionSettings && typeof resolvedCtx.extensionSettings === 'object'
            ? resolvedCtx.extensionSettings
            : null;
        const hadWbKey = ext ? Object.hasOwn(ext, SETTINGS_KEY) : false;
        const existing = ext ? readRawWorkbenchSettings(resolvedCtx) : null;
        const prevExisting = existing ? { ...existing } : null;
        if (ext) {
            ext[SETTINGS_KEY] = {
                ...(existing || {}),
                uiMode: next,
            };
        }
        if (next !== prev) {
            notifyUiMode(next, prev);
            notify();
        }
        try {
            if (resolvedCtx) {
                await persistWorkbenchSettings(resolvedCtx);
                clearFirstRunSimpleDefault(resolvedCtx);
            }
            return next;
        } catch (err) {
            fallbackUiMode = prevFallback;
            if (ext) {
                if (!hadWbKey) {
                    delete ext[SETTINGS_KEY];
                } else if (prevExisting) {
                    ext[SETTINGS_KEY] = prevExisting;
                }
            }
            if (next !== prev) {
                notifyUiMode(prev, next);
                notify();
            }
            throw err;
        }
    }

    function onUiModeChange(fn) {
        if (typeof fn !== 'function') {
            throw new Error('workbench.onUiModeChange: listener must be a function');
        }
        uiModeListeners.add(fn);
        return () => uiModeListeners.delete(fn);
    }

    function getEntryMode(ctx = null) {
        return resolveEntryMode(ctx || defaultGetContext(), fallbackEntryMode);
    }

    function setEntryMode(mode, ctx = null) {
        const resolvedCtx = ctx || defaultGetContext();
        const prev = getEntryMode(resolvedCtx);
        const next = normalizeEntryMode(mode);
        fallbackEntryMode = next;
        if (resolvedCtx?.extensionSettings && typeof resolvedCtx.extensionSettings === 'object') {
            const existing = readRawWorkbenchSettings(resolvedCtx);
            const wantPill = next === 'pill';
            // already stored (e.g. a backup restore re-applying its own mode): write nothing, so the
            // settings stay exactly as restored and the backup still matches the live state
            const upToDate = existing?.entryMode === next && (existing.pill === undefined ? !wantPill : existing.pill === wantPill);
            if (!upToDate) {
                resolvedCtx.extensionSettings[SETTINGS_KEY] = {
                    ...(existing || {}),
                    entryMode: next,
                    pill: wantPill,
                };
                resolvedCtx.saveSettingsDebounced?.();
            }
        }
        if (next !== prev) {
            notify();
        }
        return next;
    }

    function registerInMap(map, def, kind) {
        if (!def || typeof def !== 'object') {
            throw new Error(`workbench.${kind}: definition object is required`);
        }
        const id = String(def.id ?? '').trim();
        if (!id) {
            throw new Error(`workbench.${kind}: non-empty "id" is required`);
        }
        const token = Symbol(id);
        const existing = map.get(id);
        map.set(id, {
            token,
            seq: existing ? existing.seq : ++seq,
            def: cloneDescriptorObject(def, { id }),
        });
        notify();
        return () => {
            if (map.get(id)?.token !== token) return;
            map.delete(id);
            notify();
        };
    }

    function registerWorkspace(workspaceDef) {
        if (workspaceDef && workspaceDef.mount !== undefined && typeof workspaceDef.mount !== 'function') {
            throw new Error('workbench.registerWorkspace: "mount" must be a function');
        }
        return registerInMap(workspaces, workspaceDef, 'registerWorkspace');
    }

    function registerIterateTarget(targetDef) {
        return registerInMap(iterateTargets, targetDef, 'registerIterateTarget');
    }

    function registerAskProvider(providerDef) {
        return registerInMap(askProviders, providerDef, 'registerAskProvider');
    }

    function registerSuggestRuleProvider(providerDef) {
        return registerInMap(suggestRuleProviders, providerDef, 'registerSuggestRuleProvider');
    }

    function registerAgentTool(spec) {
        const entry = validateAgentToolSpec(spec);
        const { name } = entry;
        if (agentTools.has(name)) {
            console.warn(`[workbench] registerAgentTool: overwriting existing extension tool '${name}'.`);
        }
        const token = Symbol(name);
        const existing = agentTools.get(name);
        agentTools.set(name, {
            token,
            seq: existing ? existing.seq : ++seq,
            entry,
        });
        notify();
        return () => {
            if (agentTools.get(name)?.token !== token) return;
            agentTools.delete(name);
            notify();
        };
    }

    function unregisterAgentTool(name) {
        const key = String(name ?? '').trim();
        if (!key || !agentTools.has(key)) return false;
        agentTools.delete(key);
        notify();
        return true;
    }

    function getAgentTools() {
        return [...agentTools.values()]
            .sort((a, b) => a.seq - b.seq)
            .map(({ entry }) => ({
                ...entry,
                parameters: JSON.parse(JSON.stringify(entry.parameters)),
                schema: JSON.parse(JSON.stringify(entry.schema)),
            }));
    }

    function listAgentTools() {
        return [...agentTools.values()]
            .sort((a, b) => a.seq - b.seq)
            .map(({ entry }) => ({
                name: entry.name,
                displayName: entry.displayName,
                description: entry.description,
                parameters: JSON.parse(JSON.stringify(entry.parameters)),
                source: entry.source,
            }));
    }

    function filterIfNeeded(list, { enabledOnly = false, ctx = null, uiMode = null } = {}) {
        if (!enabledOnly) return list;
        const resolvedCtx = ctx || defaultGetContext();
        const resolvedMode = uiMode === 'simple' || uiMode === 'advanced' ? uiMode : getUiMode(resolvedCtx);
        return list.filter(entry => isEntryEnabled(entry, { ctx: resolvedCtx, uiMode: resolvedMode }));
    }

    function getWorkspaces(opts = {}) {
        return filterIfNeeded(sortEntries(workspaces.values()), opts);
    }

    function getIterateTargets(opts = {}) {
        return filterIfNeeded(sortEntries(iterateTargets.values()), opts);
    }

    function getAskProviders(opts = {}) {
        return filterIfNeeded(sortEntries(askProviders.values()), opts);
    }

    function getSuggestRuleProviders(opts = {}) {
        return filterIfNeeded(sortEntries(suggestRuleProviders.values()), opts);
    }

    function subscribe(fn) {
        if (typeof fn !== 'function') {
            throw new Error('workbench.subscribe: listener must be a function');
        }
        listeners.add(fn);
        return () => listeners.delete(fn);
    }

    function open(opts = {}) {
        const normalized = opts && typeof opts === 'object' ? { ...opts } : {};
        if (typeof openHandler === 'function') {
            pendingOpen = null;
            return Promise.resolve(openHandler(normalized));
        }
        return new Promise((resolve, reject) => {
            if (!pendingOpen) {
                pendingOpen = { opts: normalized, waiters: [] };
            } else {
                pendingOpen.opts = normalized;
            }
            pendingOpen.waiters.push({ resolve, reject });
        });
    }

    function setOpenHandler(fn) {
        openHandler = typeof fn === 'function' ? fn : null;
        if (openHandler && pendingOpen) {
            const queued = pendingOpen;
            pendingOpen = null;
            Promise.resolve(openHandler(queued.opts)).then(
                (result) => {
                    for (const w of queued.waiters) w.resolve(result);
                },
                (err) => {
                    for (const w of queued.waiters) w.reject(err);
                },
            );
        }
    }

    function collapse() {
        if (typeof collapseHandler === 'function') {
            return collapseHandler() !== false;
        }
        return false;
    }

    function setCollapseHandler(fn) {
        collapseHandler = typeof fn === 'function' ? fn : null;
    }

    function openPresetPackModal(opts = {}) {
        const normalized = opts && typeof opts === 'object' ? { ...opts } : {};
        if (typeof presetPackModalHandler === 'function') {
            pendingPresetPackModal = null;
            return Promise.resolve(presetPackModalHandler(normalized));
        }
        return new Promise((resolve, reject) => {
            if (!pendingPresetPackModal) {
                pendingPresetPackModal = { opts: normalized, waiters: [] };
            } else {
                pendingPresetPackModal.opts = normalized;
            }
            pendingPresetPackModal.waiters.push({ resolve, reject });
        });
    }

    function setPresetPackModalHandler(fn) {
        presetPackModalHandler = typeof fn === 'function' ? fn : null;
        if (presetPackModalHandler && pendingPresetPackModal) {
            const queued = pendingPresetPackModal;
            pendingPresetPackModal = null;
            Promise.resolve(presetPackModalHandler(queued.opts)).then(
                (result) => {
                    for (const w of queued.waiters) w.resolve(result);
                },
                (err) => {
                    for (const w of queued.waiters) w.reject(err);
                },
            );
        }
    }

    function reset() {
        workspaces.clear();
        iterateTargets.clear();
        askProviders.clear();
        suggestRuleProviders.clear();
        agentTools.clear();
        listeners.clear();
        uiModeListeners.clear();
        settings.reset();
        openHandler = null;
        collapseHandler = null;
        presetPackModalHandler = null;
        pendingOpen = null;
        pendingPresetPackModal = null;
        fallbackUiMode = null;
        fallbackEntryMode = 'topbar';
        scheduledNotify = false;
        notifyToken += 1;
    }

    return {
        registerWorkspace,
        registerIterateTarget,
        registerAskProvider,
        registerSuggestRuleProvider,
        registerAgentTool,
        unregisterAgentTool,
        getAgentTools,
        listAgentTools,
        registerSettings: (def) => settings.register(def),
        getSettingsDefs: (opts) => settings.list(opts),
        getSettingsDef: (id) => settings.get(id),
        open,
        setOpenHandler,
        collapse,
        setCollapseHandler,
        openPresetPackModal,
        setPresetPackModalHandler,
        getWorkspaces,
        getIterateTargets,
        getAskProviders,
        getSuggestRuleProviders,
        getUiMode,
        setUiMode,
        onUiModeChange,
        getEntryMode,
        setEntryMode,
        subscribe,
        notify,
        scheduleNotify,
        reset,
    };
}

export const defaultRegistry = createWorkbenchRegistry();

export const registerWorkspace = (...args) => defaultRegistry.registerWorkspace(...args);
export const registerIterateTarget = (...args) => defaultRegistry.registerIterateTarget(...args);
export const registerAskProvider = (...args) => defaultRegistry.registerAskProvider(...args);
export const registerSuggestRuleProvider = (...args) => defaultRegistry.registerSuggestRuleProvider(...args);
export const registerAgentTool = (...args) => defaultRegistry.registerAgentTool(...args);
export const unregisterAgentTool = (...args) => defaultRegistry.unregisterAgentTool(...args);
export const getAgentTools = (...args) => defaultRegistry.getAgentTools(...args);
export const listAgentTools = (...args) => defaultRegistry.listAgentTools(...args);
export const registerSettings = (...args) => defaultRegistry.registerSettings(...args);
export const getSettingsDefs = (...args) => defaultRegistry.getSettingsDefs(...args);
export const getSettingsDef = (...args) => defaultRegistry.getSettingsDef(...args);
export const open = (...args) => defaultRegistry.open(...args);
export const setOpenHandler = (...args) => defaultRegistry.setOpenHandler(...args);
export const collapse = (...args) => defaultRegistry.collapse(...args);
export const setCollapseHandler = (...args) => defaultRegistry.setCollapseHandler(...args);
export const openPresetPackModal = (...args) => defaultRegistry.openPresetPackModal(...args);
export const setPresetPackModalHandler = (...args) => defaultRegistry.setPresetPackModalHandler(...args);
export const getWorkspaces = (...args) => defaultRegistry.getWorkspaces(...args);
export const getIterateTargets = (...args) => defaultRegistry.getIterateTargets(...args);
export const getAskProviders = (...args) => defaultRegistry.getAskProviders(...args);
export const getSuggestRuleProviders = (...args) => defaultRegistry.getSuggestRuleProviders(...args);
export const getUiMode = (...args) => defaultRegistry.getUiMode(...args);
export const setUiMode = (...args) => defaultRegistry.setUiMode(...args);
export const onUiModeChange = (...args) => defaultRegistry.onUiModeChange(...args);
export const getEntryMode = (...args) => defaultRegistry.getEntryMode(...args);
export const setEntryMode = (...args) => defaultRegistry.setEntryMode(...args);
export const subscribe = (...args) => defaultRegistry.subscribe(...args);
export const notify = (...args) => defaultRegistry.notify(...args);
export const scheduleNotify = (...args) => defaultRegistry.scheduleNotify(...args);
export const resetRegistry = () => defaultRegistry.reset();
