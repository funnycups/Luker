// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Core platform registry for Luker's read-only built-in plugin presets.
 * Zero-DOM ES module shared by core runtime, Workbench, Lens, and plugins.
 */

import { stripOpenAIConnectionFieldsFromPreset } from './openai-preset-fields.js';

const BUILTIN_REF_PREFIX = 'luker:builtin:';

export const BUILTIN_PRESET_IDS = Object.freeze({
    pluginOnly: 'plugin-only',
    agentDirector: 'agent-director',
});

export const BUILTIN_PRESET_REFS = Object.freeze({
    pluginOnly: `${BUILTIN_REF_PREFIX}${BUILTIN_PRESET_IDS.pluginOnly}`,
    agentDirector: `${BUILTIN_REF_PREFIX}${BUILTIN_PRESET_IDS.agentDirector}`,
});

export const CURRENT_PRESET_SENTINEL = 'luker:current-preset';

const BUILTIN_METAS = Object.freeze([
    Object.freeze({
        id: BUILTIN_PRESET_IDS.pluginOnly,
        ref: BUILTIN_PRESET_REFS.pluginOnly,
        url: '/presets/plugin-only.json',
        defaultCopyName: 'plugin-only',
        defaultDeriveMode: 'jailbreak-only',
        titleKey: 'Built-in plugin-only',
        descriptionKey: 'Minimal assistant preset with neutral framing and no roleplay persona.',
    }),
    Object.freeze({
        id: BUILTIN_PRESET_IDS.agentDirector,
        ref: BUILTIN_PRESET_REFS.agentDirector,
        url: '/presets/agent-director.json',
        defaultCopyName: 'agent-director',
        defaultDeriveMode: 'orchestrator-optimize',
        titleKey: 'Built-in agent-director',
        descriptionKey: 'Preset tailored for Orchestrator Director mode with full narrative permission.',
    }),
]);

const META_BY_ID = Object.freeze(
    Object.fromEntries(BUILTIN_METAS.map(meta => [meta.id, meta])),
);

const META_BY_REF = Object.freeze(
    Object.fromEntries(BUILTIN_METAS.map(meta => [meta.ref, meta])),
);

const cachedPresets = new Map();
const inFlightLoads = new Map();
let cacheGeneration = 0;

/**
 * @param {unknown} doc
 * @returns {object}
 */
function clonePreset(doc) {
    return JSON.parse(JSON.stringify(doc));
}

/**
 * @param {string} refOrId
 * @returns {typeof BUILTIN_METAS[number]}
 */
function requireBuiltinMeta(refOrId) {
    const trimmed = typeof refOrId === 'string' ? refOrId.trim() : '';
    const meta = getBuiltinPresetMeta(trimmed);
    if (!meta) {
        throw new Error(`Unknown built-in preset: "${trimmed || String(refOrId ?? '')}"`);
    }
    return meta;
}

/**
 * @param {unknown} reason
 * @returns {Error}
 */
function createAbortError(reason) {
    if (reason instanceof Error) return reason;
    const err = new Error(typeof reason === 'string' && reason ? reason : 'Built-in preset load aborted.');
    err.name = 'AbortError';
    return err;
}

/**
 * @param {AbortSignal|undefined} signal
 */
function throwIfAborted(signal) {
    if (!signal?.aborted) return;
    throw createAbortError(signal.reason);
}

/**
 * List metadata for all built-in plugin presets.
 * @returns {ReadonlyArray<{ id: string, ref: string, url: string, defaultCopyName: string, defaultDeriveMode: 'jailbreak-only'|'orchestrator-optimize', titleKey: string, descriptionKey: string }>}
 */
export function listBuiltinPresetMetas() {
    return BUILTIN_METAS;
}

/**
 * Look up metadata by built-in ref (`luker:builtin:<id>`) or id.
 * @param {string} refOrId
 * @returns {{ id: string, ref: string, url: string, defaultCopyName: string, defaultDeriveMode: 'jailbreak-only'|'orchestrator-optimize', titleKey: string, descriptionKey: string } | null}
 */
export function getBuiltinPresetMeta(refOrId) {
    const id = parseBuiltinPresetId(refOrId);
    return id ? META_BY_ID[id] : null;
}

/**
 * True only for known `luker:builtin:<id>` refs.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isBuiltinPresetRef(value) {
    if (typeof value !== 'string') return false;
    return Object.prototype.hasOwnProperty.call(META_BY_REF, value.trim());
}

/**
 * True for any `luker:builtin:*` prefix, known or unknown.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isAnyBuiltinPresetRefSyntax(value) {
    if (typeof value !== 'string') return false;
    return value.trim().startsWith(BUILTIN_REF_PREFIX);
}

/**
 * Parse a built-in ref or id into its canonical id, or `''` if unknown.
 * @param {string} refOrId
 * @returns {'plugin-only' | 'agent-director' | ''}
 */
export function parseBuiltinPresetId(refOrId) {
    if (typeof refOrId !== 'string') return '';
    const trimmed = refOrId.trim();
    if (!trimmed) return '';
    if (Object.prototype.hasOwnProperty.call(META_BY_ID, trimmed)) {
        return META_BY_ID[trimmed].id;
    }
    if (Object.prototype.hasOwnProperty.call(META_BY_REF, trimmed)) {
        return META_BY_REF[trimmed].id;
    }
    return '';
}

/**
 * True when `value` is the explicit active-main-preset sentinel.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCurrentPresetSentinel(value) {
    if (typeof value !== 'string') return false;
    return value.trim() === CURRENT_PRESET_SENTINEL;
}

/**
 * Resolve a stored plugin preset setting into an effective runtime preset ref.
 * Empty values resolve to the slot's default built-in ref; `luker:current-preset`
 * resolves to `''` (active main preset); literal user names stay verbatim.
 *
 * @param {unknown} rawValue
 * @param {{ defaultBuiltin?: 'plugin-only' | 'agent-director' | string }} [opts]
 * @returns {string}
 */
export function resolvePluginPresetRef(rawValue, opts = {}) {
    let defaultId = BUILTIN_PRESET_IDS.pluginOnly;
    if (opts?.defaultBuiltin != null && String(opts.defaultBuiltin).trim() !== '') {
        const parsedDefault = parseBuiltinPresetId(String(opts.defaultBuiltin));
        if (!parsedDefault) {
            throw new Error(`Unknown built-in preset: "${String(opts.defaultBuiltin).trim()}"`);
        }
        defaultId = parsedDefault;
    }

    const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (!trimmed) {
        return META_BY_ID[defaultId].ref;
    }
    if (trimmed === CURRENT_PRESET_SENTINEL) {
        return '';
    }
    if (isAnyBuiltinPresetRefSyntax(trimmed)) {
        const meta = META_BY_REF[trimmed];
        if (!meta) {
            throw new Error(`Unknown built-in preset: "${trimmed}"`);
        }
        return meta.ref;
    }
    return trimmed;
}

/**
 * Fetch, validate, strip connection fields, cache, and return a deep clone of a built-in preset.
 * Deduplicates concurrent loads and clears failed promises so subsequent retries succeed.
 *
 * @param {string} refOrId
 * @param {{ fetchImpl?: Function, signal?: AbortSignal }} [opts]
 * @returns {Promise<object>}
 */
export async function ensureBuiltinPresetLoaded(refOrId, opts = {}) {
    const meta = requireBuiltinMeta(refOrId);
    const signal = opts?.signal;
    throwIfAborted(signal);

    const existing = cachedPresets.get(meta.id);
    if (existing) {
        return clonePreset(existing);
    }

    let entry = inFlightLoads.get(meta.id);
    if (!entry) {
        const fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
        if (typeof fetchImpl !== 'function') {
            throw new Error(`Failed to load built-in preset "${meta.id}" (${meta.url}): fetch is unavailable.`);
        }
        const generation = cacheGeneration;
        const controller = new AbortController();
        const nextEntry = {
            controller,
            refs: 0,
            settled: false,
            promise: null,
        };

        nextEntry.promise = (async () => {
            let response;
            try {
                response = await fetchImpl(meta.url, { signal: controller.signal });
            } catch (err) {
                if (err?.name === 'AbortError' || controller.signal.aborted) {
                    throw err?.name === 'AbortError' ? err : createAbortError(controller.signal.reason);
                }
                const detail = err instanceof Error ? err.message : String(err ?? 'Unknown network error');
                throw new Error(`Failed to load built-in preset "${meta.id}" (${meta.url}): ${detail}`);
            }

            if (!response?.ok) {
                const status = response?.status ?? 'unknown';
                const statusText = response?.statusText ? ` ${response.statusText}` : '';
                throw new Error(`Failed to load built-in preset "${meta.id}" (${meta.url}): HTTP ${status}${statusText}`);
            }

            let parsed;
            try {
                parsed = await response.json();
            } catch (err) {
                const detail = err instanceof Error ? err.message : String(err ?? 'Invalid JSON');
                throw new Error(`Failed to parse built-in preset "${meta.id}" (${meta.url}): ${detail}`);
            }

            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new Error(`Built-in preset "${meta.id}" (${meta.url}) returned an invalid JSON payload.`);
            }

            const stripped = stripOpenAIConnectionFieldsFromPreset(parsed);
            const normalized = clonePreset(stripped);
            if (generation === cacheGeneration && !controller.signal.aborted) {
                cachedPresets.set(meta.id, normalized);
            }
            return normalized;
        })().finally(() => {
            nextEntry.settled = true;
            if (inFlightLoads.get(meta.id) === nextEntry) {
                inFlightLoads.delete(meta.id);
            }
        });
        nextEntry.promise.catch(() => {});

        inFlightLoads.set(meta.id, nextEntry);
        entry = nextEntry;
    }

    entry.refs += 1;
    let released = false;
    const releaseSubscriber = (abortedByCaller) => {
        if (released) return;
        released = true;
        entry.refs -= 1;
        if (abortedByCaller && entry.refs <= 0 && !entry.settled) {
            if (inFlightLoads.get(meta.id) === entry) {
                inFlightLoads.delete(meta.id);
            }
            entry.controller.abort(signal?.reason);
        }
    };

    let loaded;
    if (!signal) {
        try {
            loaded = await entry.promise;
        } finally {
            releaseSubscriber(false);
        }
    } else {
        loaded = await new Promise((resolve, reject) => {
            const onAbort = () => {
                releaseSubscriber(true);
                reject(createAbortError(signal.reason));
            };
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
            entry.promise.then(
                (value) => {
                    signal.removeEventListener('abort', onAbort);
                    releaseSubscriber(false);
                    resolve(value);
                },
                (err) => {
                    signal.removeEventListener('abort', onAbort);
                    releaseSubscriber(false);
                    reject(err);
                },
            );
        });
    }

    throwIfAborted(signal);
    return clonePreset(loaded);
}

/**
 * Preload all registered built-in presets into memory.
 * @param {{ fetchImpl?: Function, signal?: AbortSignal }} [opts]
 * @returns {Promise<void>}
 */
export async function ensureAllBuiltinPresetsLoaded(opts = {}) {
    await Promise.all(BUILTIN_METAS.map(meta => ensureBuiltinPresetLoaded(meta.ref, opts)));
}

/**
 * Synchronously return a deep clone of an already-hydrated built-in preset, or `null`.
 * Throws if `refOrId` uses `luker:builtin:*` syntax for an unknown preset.
 *
 * @param {string} refOrId
 * @returns {object | null}
 */
export function getBuiltinPresetSync(refOrId) {
    const meta = getBuiltinPresetMeta(refOrId);
    if (!meta) {
        if (isAnyBuiltinPresetRefSyntax(refOrId)) {
            throw new Error(`Unknown built-in preset: "${String(refOrId).trim()}"`);
        }
        return null;
    }
    const cached = cachedPresets.get(meta.id);
    return cached ? clonePreset(cached) : null;
}

/**
 * Convenience alias for `ensureBuiltinPresetLoaded`.
 * @param {string} refOrId
 * @param {{ fetchImpl?: Function, signal?: AbortSignal }} [opts]
 * @returns {Promise<object>}
 */
export function loadBuiltinPreset(refOrId, opts = {}) {
    return ensureBuiltinPresetLoaded(refOrId, opts);
}

/**
 * Copy a built-in preset into the user's OpenAI preset library without switching the active preset.
 *
 * @param {string} refOrId
 * @param {string} targetName
 * @param {{ context?: object, fetchImpl?: Function, confirmOverwrite?: (name: string) => Promise<boolean> }} [opts]
 * @returns {Promise<{ saved: boolean, name: string }>}
 */
export async function copyBuiltinPresetToLibrary(refOrId, targetName, opts = {}) {
    const meta = requireBuiltinMeta(refOrId);
    const cleanName = typeof targetName === 'string' ? targetName.trim() : '';
    if (!cleanName) {
        throw new Error('Target preset name must not be empty.');
    }
    if (isAnyBuiltinPresetRefSyntax(cleanName) || isCurrentPresetSentinel(cleanName)) {
        throw new Error(`Target preset name "${cleanName}" is reserved.`);
    }

    const context = opts?.context ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
    const manager = context?.getPresetManager?.('openai');
    if (!manager || typeof manager.savePreset !== 'function') {
        throw new Error('OpenAI preset manager is unavailable.');
    }

    const existingNames = typeof manager.getAllPresets === 'function' ? manager.getAllPresets() : [];
    const targetLower = cleanName.toLowerCase();
    let exists = Array.isArray(existingNames)
        && existingNames.some(n => String(n ?? '').trim().toLowerCase() === targetLower);
    if (!exists && typeof manager.findPreset === 'function') {
        const found = manager.findPreset(cleanName);
        exists = found !== undefined && found !== null && found !== '';
    }

    if (exists && typeof opts?.confirmOverwrite === 'function') {
        const proceed = await opts.confirmOverwrite(cleanName);
        if (!proceed) {
            return { saved: false, name: cleanName };
        }
    }

    const body = await ensureBuiltinPresetLoaded(meta.ref, { fetchImpl: opts?.fetchImpl });
    body.name = cleanName;
    await manager.savePreset(cleanName, body, { select: false });
    return { saved: true, name: cleanName };
}

/**
 * Clear in-memory cached built-in presets and pending load handles.
 * @returns {void}
 */
export function clearBuiltinPresetCache() {
    cacheGeneration += 1;
    cachedPresets.clear();
    for (const entry of inFlightLoads.values()) {
        entry?.controller?.abort?.();
    }
    inFlightLoads.clear();
}
