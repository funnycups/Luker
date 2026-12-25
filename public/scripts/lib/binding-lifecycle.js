// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Shared helpers for synchronizing stored connection-profile and chat-completion
// preset references when Connection Manager or Preset Manager emits rename or
// delete lifecycle events. Each subsystem owns and updates its own settings.

import { isAnyBuiltinPresetRefSyntax, isCurrentPresetSentinel } from './builtin-presets.js';

function clean(value) {
    return String(value ?? '').trim();
}

/**
 * Classifies a connection profile mode into `'embed'`, `'rerank'`, or `'chat'`.
 *
 * @param {object|null|undefined} profile
 * @returns {'embed' | 'rerank' | 'chat'}
 */
export function normalizeProfileMode(profile) {
    const mode = clean(profile?.mode).toLowerCase();
    if (mode === 'embed' || mode === 'rerank') return mode;
    return 'chat';
}

/**
 * Extracts a meaningful profile rename payload from `CONNECTION_PROFILE_UPDATED`.
 * Returns `null` when the profile name did not change.
 *
 * @param {object|null|undefined} oldProfile
 * @param {object|null|undefined} newProfile
 * @returns {{ mode: 'embed'|'rerank'|'chat', id: string, oldName: string, newName: string } | null}
 */
export function parseConnectionProfileUpdated(oldProfile, newProfile) {
    const oldName = clean(oldProfile?.name);
    const newName = clean(newProfile?.name);
    if (!oldName || !newName || oldName === newName) return null;
    const rawMode = clean(oldProfile?.mode || newProfile?.mode).toLowerCase();
    const mode = rawMode === 'embed' || rawMode === 'rerank' ? rawMode : 'chat';
    const id = clean(newProfile?.id || oldProfile?.id);
    return { mode, id, oldName, newName };
}

/**
 * Extracts a profile delete payload from `CONNECTION_PROFILE_DELETED`.
 *
 * @param {object|null|undefined} profile
 * @returns {{ mode: 'embed'|'rerank'|'chat', id: string, name: string, needles: string[] } | null}
 */
export function parseConnectionProfileDeleted(profile) {
    const id = clean(profile?.id);
    const name = clean(profile?.name);
    if (!id && !name) return null;
    const mode = normalizeProfileMode(profile);
    const needles = [...new Set([id, name].filter(Boolean))];
    return { mode, id, name, needles };
}

function isOpenAiPresetEvent(event) {
    const apiId = clean(event?.apiId || event?.collection).toLowerCase();
    return apiId === 'openai';
}

function isMutableUserPresetName(name) {
    return Boolean(name) && !isAnyBuiltinPresetRefSyntax(name) && !isCurrentPresetSentinel(name);
}

/**
 * Extracts an OpenAI (chat completion) preset rename payload from `PRESET_RENAMED`.
 *
 * @param {object|null|undefined} event
 * @returns {{ oldName: string, newName: string } | null}
 */
export function parseOpenAiPresetRenamed(event) {
    if (!isOpenAiPresetEvent(event)) return null;
    if (event?.origin?.kind === 'character') return null;
    const oldName = clean(event?.oldName);
    const newName = clean(event?.newName);
    if (!isMutableUserPresetName(oldName) || !newName || oldName === newName) return null;
    return { oldName, newName };
}

/**
 * Extracts an OpenAI (chat completion) preset delete payload from `PRESET_DELETED`.
 *
 * @param {object|null|undefined} event
 * @returns {{ name: string } | null}
 */
export function parseOpenAiPresetDeleted(event) {
    if (!isOpenAiPresetEvent(event)) return null;
    if (event?.origin?.kind === 'character') return null;
    const name = clean(event?.name);
    if (!isMutableUserPresetName(name)) return null;
    return { name };
}

/**
 * Updates a single stored binding field on `target` when its trimmed value matches `matcher`.
 *
 * @param {object|null|undefined} target
 * @param {string} key
 * @param {string | string[] | Set<string>} matcher
 * @param {string} nextValue
 * @returns {boolean}
 */
export function syncNamedBinding(target, key, matcher, nextValue) {
    if (!target || typeof target !== 'object' || !key) return false;
    const cur = clean(target[key]);
    if (!cur) return false;
    let matched = false;
    if (typeof matcher === 'string') {
        matched = cur === clean(matcher);
    } else if (matcher instanceof Set) {
        matched = matcher.has(cur);
    } else if (Array.isArray(matcher)) {
        matched = matcher.some(item => clean(item) === cur);
    }
    if (!matched) return false;
    target[key] = nextValue;
    return true;
}

/**
 * Updates multiple stored binding fields on `target`.
 *
 * @param {object|null|undefined} target
 * @param {readonly string[]} keys
 * @param {string | string[] | Set<string>} matcher
 * @param {string} nextValue
 * @returns {boolean}
 */
export function syncNamedBindings(target, keys, matcher, nextValue) {
    let changed = false;
    for (const key of keys) {
        if (syncNamedBinding(target, key, matcher, nextValue)) {
            changed = true;
        }
    }
    return changed;
}

/**
 * Subscribes a module to connection-profile and chat-completion preset lifecycle events.
 *
 * @param {object|null|undefined} eventSource
 * @param {object|null|undefined} eventTypes
 * @param {{
 *   onChatConnectionRenamed?: (payload: { mode: 'chat', id: string, oldName: string, newName: string }) => void | Promise<void>,
 *   onChatConnectionDeleted?: (payload: { mode: 'chat', id: string, name: string, needles: string[] }) => void | Promise<void>,
 *   onEmbedProfileDeleted?: (payload: { mode: 'embed', id: string, name: string, needles: string[] }) => void | Promise<void>,
 *   onRerankProfileDeleted?: (payload: { mode: 'rerank', id: string, name: string, needles: string[] }) => void | Promise<void>,
 *   onPresetRenamed?: (payload: { oldName: string, newName: string }) => void | Promise<void>,
 *   onPresetDeleted?: (payload: { name: string }) => void | Promise<void>,
 * }} handlers
 * @returns {() => void}
 */
export function subscribeBindingLifecycle(eventSource, eventTypes, handlers = {}) {
    if (!eventSource || typeof eventSource.on !== 'function' || !eventTypes) {
        return () => {};
    }
    const bindings = [];
    const bind = (evt, fn) => {
        if (!evt) return;
        eventSource.on(evt, fn);
        bindings.push([evt, fn]);
    };

    if (typeof handlers.onChatConnectionRenamed === 'function') {
        bind(eventTypes.CONNECTION_PROFILE_UPDATED, (oldProfile, newProfile) => {
            const parsed = parseConnectionProfileUpdated(oldProfile, newProfile);
            if (!parsed || parsed.mode !== 'chat') return undefined;
            return handlers.onChatConnectionRenamed(parsed);
        });
    }

    if (
        typeof handlers.onChatConnectionDeleted === 'function'
        || typeof handlers.onEmbedProfileDeleted === 'function'
        || typeof handlers.onRerankProfileDeleted === 'function'
    ) {
        bind(eventTypes.CONNECTION_PROFILE_DELETED, (profile) => {
            const parsed = parseConnectionProfileDeleted(profile);
            if (!parsed) return undefined;
            if (parsed.mode === 'embed') return handlers.onEmbedProfileDeleted?.(parsed);
            if (parsed.mode === 'rerank') return handlers.onRerankProfileDeleted?.(parsed);
            return handlers.onChatConnectionDeleted?.(parsed);
        });
    }

    if (typeof handlers.onPresetRenamed === 'function') {
        bind(eventTypes.PRESET_RENAMED, (event) => {
            const parsed = parseOpenAiPresetRenamed(event);
            if (!parsed) return undefined;
            return handlers.onPresetRenamed(parsed);
        });
    }

    if (typeof handlers.onPresetDeleted === 'function') {
        bind(eventTypes.PRESET_DELETED, (event) => {
            const parsed = parseOpenAiPresetDeleted(event);
            if (!parsed) return undefined;
            return handlers.onPresetDeleted(parsed);
        });
    }

    return () => {
        for (const [evt, fn] of bindings.splice(0)) {
            if (typeof eventSource.removeListener === 'function') {
                eventSource.removeListener(evt, fn);
            } else if (typeof eventSource.off === 'function') {
                eventSource.off(evt, fn);
            }
        }
    };
}
