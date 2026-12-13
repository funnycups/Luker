// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Releases Memory Graph's orchestration management whenever Orchestrator is
// disabled or its active mode is not `'director'`. Kept as a leaf module so
// `character-overrides.js`, `quick-tiers.js`, and write entry points share one
// handoff sync without circular imports.

import { i18n } from './i18n.js';
import { notifyOrchSettingsChanged } from './settings-events.js';

const MODULE_NAME = 'orchestrator';
const ORCH_EXECUTION_MODE_DIRECTOR = 'director';

const defaultCtx = () => globalThis.Luker?.getContext?.() || null;
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * Releases Memory Graph's orchestration management whenever Orchestrator is
 * disabled or its active mode is not `'director'`.
 *
 * @param {object|null} [liveCtx]
 * @param {{ settings?: object|null }} [options]
 * @returns {Promise<boolean>} `true` when management was released.
 */
export async function syncOrchestratorMemoryHandoff(liveCtx = null, { settings: settingsOverride = null } = {}) {
    const c = liveCtx || defaultCtx();
    const mgApi = c?.getExtensionApi?.('memory-graph') || null;
    if (typeof mgApi?.isManagedByOrchestration !== 'function' || typeof mgApi?.setManagedByOrchestration !== 'function') {
        return false;
    }

    const rawSettings = isObj(settingsOverride) ? settingsOverride : c?.extensionSettings?.[MODULE_NAME];
    const settings = isObj(rawSettings) ? rawSettings : null;
    const enabled = Boolean(settings?.enabled);
    const mode = String(settings?.executionMode || '').trim().toLowerCase();
    if (enabled && mode === ORCH_EXECUTION_MODE_DIRECTOR) {
        return false;
    }
    if (!mgApi.isManagedByOrchestration()) {
        return false;
    }

    const res = await mgApi.setManagedByOrchestration(false);
    if (res && typeof res === 'object' && res.ok === false) {
        throw new Error(i18n('Failed to release Memory Graph orchestration management.'));
    }
    notifyOrchSettingsChanged();
    c?.getExtensionApi?.('workbench')?.notify?.();
    return true;
}
