// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1:1 test implementation of core `ctx.resolveTaskAi` (from st-context.js)
// for pure unit tests whose mock context does not load st-context.js.

import {
    BUILTIN_PRESET_IDS,
    isCurrentPresetSentinel,
    resolvePluginPresetRef,
} from '../public/scripts/lib/builtin-presets.js';

function cleanText(value) {
    return typeof value === 'string' ? value.trim() : '';
}

export function createTestResolveTaskAi(resolveCtx = null) {
    return function resolveTaskAi({
        role = 'auxiliary',
        ownConnection = '',
        ownPreset = '',
        pluginConnection = '',
        pluginPreset = '',
        fallbackConnection = '',
        fallbackPreset = '',
        defaultBuiltin,
    } = {}) {
        const ctx = typeof resolveCtx === 'function'
            ? resolveCtx()
            : (resolveCtx || globalThis.Luker?.getContext?.() || globalThis.lukerContext || null);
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

        const cm = ctx?.extensionSettings?.connectionManager
            || ctx?.getExtensionApi?.('connection-manager')?.getState?.()
            || null;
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
    };
}
