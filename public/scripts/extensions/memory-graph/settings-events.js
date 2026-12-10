// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Change notifications for Memory Graph settings: every settings writer in
// this extension calls `notifyMemorySettingsChanged()`, and the settings
// declaration's `store.subscribe` (settings-def.js) listens here.

import { createEmitter } from '../../lens-shared/settings-schema/core.js';

const emitter = createEmitter();

export const subscribeMemorySettings = emitter.subscribe;

export function notifyMemorySettingsChanged() {
    emitter.emit();
}
