// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import { createCharacterEditorUi } from './editor-ui.js';
import { ensureSimulationReviewLocaleData } from '../../iteration-library/simulation-review/i18n/index.js';
import { i18n } from './i18n.js';
import { defaultSettings, ensureSettings, getSettings } from './settings.js';
import { buildPostReplaceMergeAction as buildMergeActionWithDeps, registerPostReplaceMergeAction } from './post-replace/merge-action.js';
import { getWorkbenchApi } from '../../lens-shared/workbench-api.js';
import { subscribeBindingLifecycle, syncNamedBinding } from '../../lib/binding-lifecycle.js';

const __ctx = Luker.getContext();
const saveSettingsDebounced = __ctx.saveSettingsDebounced;
const getContext = Luker.getContext;

const UI_BLOCK_ID = 'character_editor_assistant_settings';

function notifyWarning(message) {
    if (typeof toastr !== 'undefined') {
        toastr.warning(String(message || ''));
    }
}

function notifyError(message) {
    if (typeof toastr !== 'undefined') {
        toastr.error(String(message || ''));
    }
}

export async function openCharacterEditorPopup(context = getContext(), opts = {}) {
    const character = context?.characters?.[context?.characterId] || null;
    const avatarFromCtx = String(character?.avatar || '').trim();
    const avatar = String(opts?.avatar || avatarFromCtx).trim();
    if (!avatar) {
        notifyWarning(i18n('No character selected or character has no avatar.'));
        return null;
    }
    const wb = getWorkbenchApi(context);
    if (typeof wb?.open !== 'function') {
        notifyError(i18n('Workbench is unavailable.'));
        return null;
    }
    const openOpts = { page: 'ai', ws: 'card', scope: 'character', scopeOwner: { scope: 'character', avatar } };
    if (typeof opts?.seedSystemMessage === 'string' && opts.seedSystemMessage.trim()) {
        openOpts.seedPrompt = opts.seedSystemMessage;
    }
    if (opts?.hideSeedFromUi !== undefined) {
        openOpts.hideSeedFromUi = Boolean(opts.hideSeedFromUi);
    }
    if (opts?.autoSend !== undefined) {
        openOpts.autoSend = Boolean(opts.autoSend);
    }
    if (typeof opts?.postReplaceRollback === 'function') {
        openOpts.onCancelWithoutApply = opts.postReplaceRollback;
        openOpts.waitForClose = true;
    }
    if (opts.replaceContext) {
        openOpts.iterationContext = opts.replaceContext;
    }
    const res = await wb.open(openOpts);
    return res === null || res === false ? null : (res ?? { opened: true });
}

export function buildPostReplaceMergeAction() {
    return buildMergeActionWithDeps({ openCharacterEditorPopup });
}

const {
    ensureUi,
    refreshUiState,
} = createCharacterEditorUi({
    UI_BLOCK_ID,
    defaultSettings,
    getContext,
    getSettings,
    i18n,
    openCharacterEditorPopup,
    saveSettingsDebounced,
});

jQuery(async () => {
    ensureSimulationReviewLocaleData();
    ensureSettings();
    const context = getContext();
    const syncCeaBinding = (field, matcher, nextValue) => {
        const settings = getSettings();
        if (!syncNamedBinding(settings, field, matcher, nextValue)) return;
        saveSettingsDebounced();
        void refreshUiState();
    };
    subscribeBindingLifecycle(context?.eventSource, context?.eventTypes, {
        onChatConnectionRenamed: ({ oldName, newName }) => syncCeaBinding('requestApiPresetName', oldName, newName),
        onChatConnectionDeleted: ({ needles }) => syncCeaBinding('requestApiPresetName', needles, ''),
        onPresetRenamed: ({ oldName, newName }) => syncCeaBinding('requestLlmPresetName', oldName, newName),
        onPresetDeleted: ({ name }) => syncCeaBinding('requestLlmPresetName', name, ''),
    });
    registerPostReplaceMergeAction(context, { openCharacterEditorPopup });
    ensureUi();
    await refreshUiState();
});
