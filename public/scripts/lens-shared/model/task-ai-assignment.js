// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Platform-level task AI assignment read/write/resolve helpers decoupled from
// the Workbench extension runtime. Persists under `extensionSettings.workbench.ai`
// with automatic idempotent legacy-key migration so every consumer plugin and
// the native settings drawer work identically whether Workbench is enabled or
// disabled.

import {
    BUILTIN_PRESET_IDS,
    isCurrentPresetSentinel,
    resolvePluginPresetRef,
} from '../../lib/builtin-presets.js';
import { migrateLegacyPluginIterationAi } from './workbench-ai-migration.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SCOPES = new Set(['target', 'shared', 'auxiliary', 'builtin', 'current']);

export const TASK_AI_TARGET_LABELS = Object.freeze({
    ask: 'Q&A',
    memory: 'Memory graph config',
    memory_graph: 'Memory graph content',
    orch: 'Orchestration',
    preset: 'Preset',
    card: 'Character card',
    world: 'World book',
    sd: 'Image Generation',
});

export const EXTENSION_TASK_AI_TARGETS = Object.freeze({
    'memory-graph': Object.freeze(['memory', 'memory_graph']),
    'memory_graph': Object.freeze(['memory', 'memory_graph']),
    'orchestrator': Object.freeze(['orch']),
    'character-editor-assistant': Object.freeze(['card', 'world']),
    'character_editor_assistant': Object.freeze(['card', 'world']),
    'completion-preset-assistant': Object.freeze(['preset']),
    'completion_preset_assistant': Object.freeze(['preset']),
    'stable-diffusion': Object.freeze(['sd']),
    'sd': Object.freeze(['sd']),
});

const defaultContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function normalizeTaskId(taskId) {
    const key = cleanText(taskId);
    if (!key || FORBIDDEN_KEYS.has(key)) return '';
    return key;
}

function ensureMigrated(ctx) {
    const ext = ctx?.extensionSettings;
    if (!isPlainObject(ext)) return null;
    const outcome = migrateLegacyPluginIterationAi(ext);
    if (outcome.mutated) {
        ctx?.saveSettingsDebounced?.();
    }
    return ext;
}

/**
 * Resolves the effective value and source tier of a single AI assignment field:
 * target override -> shared Workbench default -> global auxiliary model -> fallback.
 *
 * @param {{ own?: string, shared?: string, auxiliary?: string,
 *   fallback?: { scope: 'target'|'shared'|'auxiliary'|'builtin'|'current', value?: string, implicit?: boolean } | null }} [opts]
 * @returns {{ scope: 'target'|'shared'|'auxiliary'|'builtin'|'current', value: string, implicit?: boolean } | null}
 */
export function resolveAiField({ own = '', shared = '', auxiliary = '', fallback = null } = {}) {
    const value = (raw) => String(raw || '').trim();
    if (value(own)) return { scope: 'target', value: value(own) };
    if (value(shared)) return { scope: 'shared', value: value(shared) };
    if (value(auxiliary)) return { scope: 'auxiliary', value: value(auxiliary) };
    if (fallback && SCOPES.has(fallback.scope)) {
        return {
            scope: fallback.scope,
            value: value(fallback.value),
            ...(fallback.implicit ? { implicit: true } : {}),
        };
    }
    return null;
}

/** Resolves both connection profile and generation preset sources for one target row. */
export function resolveAiRow({
    own = {},
    shared = {},
    auxiliary = {},
    fallbackConnection = null,
    fallbackPreset = null,
} = {}) {
    return {
        connection: resolveAiField({
            own: own.connection,
            shared: shared.connection,
            auxiliary: auxiliary.connection,
            fallback: fallbackConnection,
        }),
        preset: resolveAiField({
            own: own.preset,
            shared: shared.preset,
            auxiliary: auxiliary.preset,
            fallback: fallbackPreset,
        }),
    };
}

/**
 * Resolves raw `{ role, ownConnection, ownPreset, ... }` options against a
 * context object, delegating to `ctx.resolveTaskAi` when available and
 * otherwise running the identical deterministic hierarchy over `ctx`.
 */
export function resolveTaskAiOptions(rawOptions = {}, ctx = null) {
    const opts = isPlainObject(rawOptions) ? rawOptions : {};
    const {
        role = 'auxiliary',
        ownConnection = '',
        ownPreset = '',
        pluginConnection = '',
        pluginPreset = '',
        fallbackConnection = '',
        fallbackPreset = '',
        defaultBuiltin,
    } = opts;
    const liveCtx = ctx || defaultContext();
    if (typeof liveCtx?.resolveTaskAi === 'function') {
        const resolved = liveCtx.resolveTaskAi(opts);
        return {
            apiPresetName: cleanText(resolved?.apiPresetName),
            llmPresetName: cleanText(resolved?.llmPresetName),
            connectionSource: cleanText(resolved?.connectionSource),
            presetSource: cleanText(resolved?.presetSource),
        };
    }

    const ownConn = cleanText(ownConnection);
    const pluginConn = cleanText(pluginConnection);
    const fbConn = cleanText(fallbackConnection);
    const ownPre = cleanText(ownPreset);
    const pluginPre = cleanText(pluginPreset);
    const fbPre = cleanText(fallbackPreset);
    const resolveExplicitPreset = (raw, fallbackId = BUILTIN_PRESET_IDS.pluginOnly) => (
        isCurrentPresetSentinel(raw)
            ? ''
            : resolvePluginPresetRef(raw, { defaultBuiltin: fallbackId })
    );

    if (role === 'main') {
        const mainDefaultBuiltin = cleanText(defaultBuiltin);
        const mainFallbackId = mainDefaultBuiltin || BUILTIN_PRESET_IDS.agentDirector;
        let apiPresetName = '';
        let connectionSource = 'main';
        if (ownConn) {
            apiPresetName = ownConn;
            connectionSource = 'own';
        } else if (pluginConn) {
            apiPresetName = pluginConn;
            connectionSource = 'plugin';
        }

        let llmPresetName = mainDefaultBuiltin
            ? resolvePluginPresetRef('', { defaultBuiltin: mainDefaultBuiltin })
            : '';
        let presetSource = mainDefaultBuiltin ? 'builtin' : 'main';
        if (ownPre) {
            llmPresetName = resolveExplicitPreset(ownPre, mainFallbackId);
            presetSource = 'own';
        } else if (pluginPre) {
            llmPresetName = resolveExplicitPreset(pluginPre, mainFallbackId);
            presetSource = 'plugin';
        }
        return { apiPresetName, llmPresetName, connectionSource, presetSource };
    }

    const cm = liveCtx?.extensionSettings?.connectionManager
        ?? liveCtx?.getExtensionApi?.('connection-manager')?.getState?.()
        ?? null;
    const globalConn = cleanText(cm?.auxiliaryProfile);
    const globalPre = cleanText(cm?.auxiliaryPreset);
    const auxDefaultBuiltin = cleanText(defaultBuiltin) || BUILTIN_PRESET_IDS.pluginOnly;

    let apiPresetName = '';
    let connectionSource = 'main';
    if (ownConn) {
        apiPresetName = ownConn;
        connectionSource = 'own';
    } else if (pluginConn) {
        apiPresetName = pluginConn;
        connectionSource = 'plugin';
    } else if (fbConn) {
        apiPresetName = fbConn;
        connectionSource = 'fallback';
    } else if (globalConn) {
        apiPresetName = globalConn;
        connectionSource = 'global';
    }

    let llmPresetName = resolvePluginPresetRef('', { defaultBuiltin: auxDefaultBuiltin });
    let presetSource = 'builtin';
    if (ownPre) {
        llmPresetName = resolveExplicitPreset(ownPre, auxDefaultBuiltin);
        presetSource = 'own';
    } else if (pluginPre) {
        llmPresetName = resolveExplicitPreset(pluginPre, auxDefaultBuiltin);
        presetSource = 'plugin';
    } else if (fbPre) {
        llmPresetName = resolveExplicitPreset(fbPre, auxDefaultBuiltin);
        presetSource = 'fallback';
    } else if (globalPre) {
        llmPresetName = resolveExplicitPreset(globalPre, auxDefaultBuiltin);
        presetSource = 'global';
    }

    return { apiPresetName, llmPresetName, connectionSource, presetSource };
}

/**
 * Reads a task AI assignment (`'memory'`, `'memory_graph'`, `'orch'`, `'card'`,
 * `'world'`, `'preset'`, `'sd'`, `'ask'`, or `'default'`) directly from
 * `ctx.extensionSettings.workbench.ai`, running idempotent legacy migration first.
 *
 * @param {string} taskId
 * @param {object|null} [ctx]
 * @returns {{ connection: string, preset: string, defaultConnection: string, defaultPreset: string }}
 */
export function readTaskAiAssignment(taskId, ctx = null) {
    const liveCtx = ctx || defaultContext();
    const ext = ensureMigrated(liveCtx);
    const wb = isPlainObject(ext?.workbench)
        ? ext.workbench
        : (isPlainObject(ext?.luker_workbench) ? ext.luker_workbench : null);
    const ai = isPlainObject(wb?.ai) ? wb.ai : null;
    const key = normalizeTaskId(taskId);
    const own = key && ai && isPlainObject(ai[key]) ? ai[key] : null;
    const shared = ai && isPlainObject(ai.default) ? ai.default : null;
    return {
        connection: cleanText(own?.connection),
        preset: cleanText(own?.preset),
        defaultConnection: cleanText(shared?.connection),
        defaultPreset: cleanText(shared?.preset),
    };
}

/**
 * Writes a partial `{ connection?, preset? }` patch into
 * `ctx.extensionSettings.workbench.ai[taskId]` and triggers settings persistence.
 *
 * @param {string} taskId
 * @param {{ connection?: string, preset?: string }} patch
 * @param {object|null} [ctx]
 * @returns {{ connection: string, preset: string, defaultConnection: string, defaultPreset: string }}
 */
export function writeTaskAiAssignment(taskId, patch = {}, ctx = null) {
    const key = normalizeTaskId(taskId);
    if (!key) {
        throw new Error(`writeTaskAiAssignment: invalid taskId "${String(taskId ?? '')}"`);
    }
    const liveCtx = ctx || defaultContext();
    const ext = ensureMigrated(liveCtx);
    if (!isPlainObject(ext)) {
        throw new Error('writeTaskAiAssignment: extensionSettings is unavailable');
    }
    if (!isPlainObject(ext.workbench)) {
        ext.workbench = isPlainObject(ext.luker_workbench)
            ? JSON.parse(JSON.stringify(ext.luker_workbench))
            : {};
    }
    if (!isPlainObject(ext.workbench.ai)) {
        ext.workbench.ai = {};
    }
    if (!isPlainObject(ext.workbench.ai[key])) {
        ext.workbench.ai[key] = {};
    }
    if (isPlainObject(patch)) {
        if (Object.hasOwn(patch, 'connection')) {
            ext.workbench.ai[key].connection = cleanText(patch.connection);
        }
        if (Object.hasOwn(patch, 'preset')) {
            ext.workbench.ai[key].preset = cleanText(patch.preset);
        }
    }
    liveCtx?.saveSettingsDebounced?.();
    liveCtx?.getExtensionApi?.('workbench')?.notify?.();
    return readTaskAiAssignment(key, liveCtx);
}

/**
 * Resolves the effective `{ apiPresetName, llmPresetName }` for a named task AI
 * slot without requiring the Workbench runtime to be active.
 *
 * @param {string} taskId
 * @param {object} [options]
 * @param {object|null} [ctx]
 */
export function resolveTaskAiForRole(taskId, options = {}, ctx = null) {
    let opts = isPlainObject(options) ? options : {};
    let liveCtx = ctx;
    if (
        liveCtx === null
        && isPlainObject(options)
        && ('extensionSettings' in options || typeof options.resolveTaskAi === 'function')
        && !('ownConnection' in options)
        && !('ownPreset' in options)
        && !('fallbackConnection' in options)
        && !('fallbackPreset' in options)
    ) {
        liveCtx = options;
        opts = {};
    }
    liveCtx = liveCtx || defaultContext();
    const assignment = readTaskAiAssignment(taskId, liveCtx);
    const resolved = resolveTaskAiOptions({
        role: opts.role === 'main' ? 'main' : 'auxiliary',
        ownConnection: opts.ownConnection !== undefined ? opts.ownConnection : assignment.connection,
        ownPreset: opts.ownPreset !== undefined ? opts.ownPreset : assignment.preset,
        pluginConnection: opts.pluginConnection || '',
        pluginPreset: opts.pluginPreset || '',
        fallbackConnection: opts.fallbackConnection !== undefined ? opts.fallbackConnection : assignment.defaultConnection,
        fallbackPreset: opts.fallbackPreset !== undefined ? opts.fallbackPreset : assignment.defaultPreset,
        ...(opts.defaultBuiltin !== undefined ? { defaultBuiltin: opts.defaultBuiltin } : {}),
    }, liveCtx);
    return {
        ...resolved,
        assignment,
    };
}
