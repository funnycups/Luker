// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Change notifications for Orchestrator settings. Writers call
// `notifyOrchSettingsChanged()` (which also emits the existing
// `luker.orchestrator.config-changed` event); the settings declaration's
// `store.subscribe` listens here.

import { createEmitter } from '../../lens-shared/settings-schema/core.js';

export const ORCH_CONFIG_CHANGED_EVENT = 'luker.orchestrator.config-changed';
const emitter = createEmitter();

export const subscribeOrchSettings = emitter.subscribe;

/** @param {{ emitConfigChanged?: boolean }} [options] */
export function notifyOrchSettingsChanged({ emitConfigChanged = true } = {}) {
    if (emitConfigChanged) {
        try {
            globalThis.Luker?.getContext?.()?.eventSource?.emit?.(ORCH_CONFIG_CHANGED_EVENT);
        } catch { /* ignore */ }
    }
    emitter.emit();
}
