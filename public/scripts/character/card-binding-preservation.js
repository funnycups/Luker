// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Layer 1 — Card binding preservation on character card replacement.
 * Thin browser entry wiring popup/toast/context onto `createCardBindingPreservationEngine`.
 */

import { t } from '/scripts/i18n.js';
import { POPUP_RESULT, POPUP_TYPE, Popup, PopupUtils } from '/scripts/popup.js';
import { getContext } from '/scripts/st-context.js';
import {
    readCharacterBoundStateRaw,
    writeCharacterBoundStateById,
} from '/scripts/character/presets.js';
import {
    getDedicatedPersonaEntriesFromCharacter,
    setCharacterDedicatedPersonaEntries,
} from '/scripts/personas.js';
import { maybeApplyCharacterBoundPreset } from '/scripts/openai.js';
import {
    buildConflictCustomInputs,
    buildConflictRowsHtml,
    createCardBindingPreservationEngine,
} from './card-binding-preservation-core.js';

async function promptConflictChoices(conflicts) {
    const rowsHtml = buildConflictRowsHtml(conflicts, t);
    const content = PopupUtils.BuildTextWithHeader(
        t`Local bindings found on both cards`,
        `<div class="card-binding-conflicts">${rowsHtml}</div>`,
    );
    const popup = new Popup(content, POPUP_TYPE.CONFIRM, null, {
        wide: true,
        okButton: t`Apply`,
        cancelButton: t`Cancel`,
        customInputs: buildConflictCustomInputs(conflicts, t),
    });
    const result = await popup.show();
    if (result !== POPUP_RESULT.AFFIRMATIVE) {
        return [];
    }
    return conflicts.filter(conflict => Boolean(popup.inputResults?.get(`card-binding-keep-${conflict.slotId}`)));
}

const engine = createCardBindingPreservationEngine({
    getContext: (...args) => getContext(...args),
    t: (...args) => t(...args),
    promptConflictChoices,
    notifyWriteFailure: (failure) => {
        toastr.error(
            t`The local binding for ${failure.label} could not be kept.`,
            t`Some local bindings were not kept`,
        );
    },
    readCharacterBoundStateRaw: (...args) => readCharacterBoundStateRaw(...args),
    writeCharacterBoundStateById: (...args) => writeCharacterBoundStateById(...args),
    getDedicatedPersonaEntriesFromCharacter: (...args) => getDedicatedPersonaEntriesFromCharacter(...args),
    setCharacterDedicatedPersonaEntries: (...args) => setCharacterDedicatedPersonaEntries(...args),
    maybeApplyCharacterBoundPreset: (...args) => maybeApplyCharacterBoundPreset(...args),
});

export { createCardBindingPreservationEngine };

export function registerCardBindingSlot(...args) {
    return engine.registerCardBindingSlot(...args);
}

export function listCardBindingSlots(...args) {
    return engine.listCardBindingSlots(...args);
}

export function computeCardBindingPreservation(...args) {
    return engine.computeCardBindingPreservation(...args);
}

export function applyCardBindingPreservation(...args) {
    return engine.applyCardBindingPreservation(...args);
}

export function handlePostReplaceBindings(...args) {
    return engine.handlePostReplaceBindings(...args);
}
