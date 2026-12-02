// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import { getChatCompletionConnectionProfiles } from '../connection-manager/profile-resolver.js';
import {
    renderConnectionProfileOptions as renderSharedConnectionProfileOptions,
    renderPluginOpenAIPresetOptions,
} from '../../lens-shared/preset-selectors.js';
import {
    isGroupedPresetSelectActive,
    syncGroupedPresetSelect,
} from '../../lens-shared/grouped-preset-select.js';
import { BUILTIN_PRESET_IDS } from '../../lib/builtin-presets.js';
import { normalizeToolCallRetryMax } from '../../lib/iter-tool-calling.js';
import { initializePromptDefaults } from '../../lib/prompt-values.js';
import {
    MODULE_NAME,
    PROMPT_DEFAULTS,
    defaultSettings,
} from './defaults.js';
import { i18n } from './i18n.js';

const __ctx = Luker.getContext();
const extension_settings = __ctx.extensionSettings;
const saveSettingsDebounced = __ctx.saveSettingsDebounced;

export { defaultSettings };

export function ensureSettings() {
    if (!extension_settings[MODULE_NAME] || typeof extension_settings[MODULE_NAME] !== 'object') {
        extension_settings[MODULE_NAME] = structuredClone(defaultSettings);
    }
    const settings = extension_settings[MODULE_NAME];
    if (settings.lorebookSyncLlmPresetName !== undefined) {
        settings.requestLlmPresetName ||= String(settings.lorebookSyncLlmPresetName || '');
        delete settings.lorebookSyncLlmPresetName;
    }
    if (settings.lorebookSyncApiPresetName !== undefined) {
        settings.requestApiPresetName ||= String(settings.lorebookSyncApiPresetName || '');
        delete settings.lorebookSyncApiPresetName;
    }
    settings.requestLlmPresetName = String(settings.requestLlmPresetName || '').trim();
    settings.requestApiPresetName = String(settings.requestApiPresetName || '').trim();
    delete settings.plainTextFunctionCallMode;
    settings.toolCallRetryMax = normalizeToolCallRetryMax(settings.toolCallRetryMax, defaultSettings.toolCallRetryMax);
    delete settings.maxJournalEntries;
    if (initializePromptDefaults(settings, PROMPT_DEFAULTS)) {
        saveSettingsDebounced();
    }
}

export function getSettings() {
    ensureSettings();
    return extension_settings[MODULE_NAME];
}

export function renderOpenAIPresetOptions(context, selectedName = '') {
    return renderPluginOpenAIPresetOptions(context, selectedName, {
        mode: 'root',
        defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
        missingLabel: i18n('(missing)'),
        translate: i18n,
    });
}

function renderConnectionProfileOptions(selectedName = '') {
    return renderSharedConnectionProfileOptions(getChatCompletionConnectionProfiles(), selectedName, {
        emptyLabel: i18n('(Current API config)'),
        missingLabel: i18n('(missing)'),
        sort: true,
    });
}

export function refreshPresetSelectors(root, context, settings) {
    // A focused select is being operated by the user; rebuilding its options
    // would reset the choice in progress.
    const llmSelect = root.find('#cea_sync_llm_preset');
    if (llmSelect.length && llmSelect[0] !== document.activeElement && !isGroupedPresetSelectActive(llmSelect[0])) {
        llmSelect.html(renderOpenAIPresetOptions(context, settings.requestLlmPresetName));
        llmSelect.val(String(settings.requestLlmPresetName || '').trim());
        syncGroupedPresetSelect(llmSelect[0]);
    }
    const apiSelect = root.find('#cea_sync_api_preset');
    if (apiSelect.length && apiSelect[0] !== document.activeElement) {
        apiSelect.html(renderConnectionProfileOptions(settings.requestApiPresetName));
        apiSelect.val(String(settings.requestApiPresetName || '').trim());
    }
}
