// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import { normalizeToolCallRetryMax } from '../../lib/iter-tool-calling.js';
import { initializePromptDefaults } from '../../lib/prompt-values.js';
import { migrateLegacyPluginIterationAi } from '../../lens-shared/model/workbench-ai-migration.js';
import {
    MODULE_NAME,
    PROMPT_DEFAULTS,
    defaultSettings,
} from './defaults.js';

const __ctx = Luker.getContext();
const extension_settings = __ctx.extensionSettings;
const saveSettingsDebounced = __ctx.saveSettingsDebounced;

export { defaultSettings };

export function ensureSettings() {
    if (!extension_settings[MODULE_NAME] || typeof extension_settings[MODULE_NAME] !== 'object') {
        extension_settings[MODULE_NAME] = structuredClone(defaultSettings);
    }
    const settings = extension_settings[MODULE_NAME];
    // Migrate legacy iteration AI keys into Workbench AI settings even when Workbench is disabled.
    const migratedIterationAi = migrateLegacyPluginIterationAi(extension_settings);
    delete settings.plainTextFunctionCallMode;
    settings.toolCallRetryMax = normalizeToolCallRetryMax(settings.toolCallRetryMax, defaultSettings.toolCallRetryMax);
    delete settings.maxJournalEntries;
    const initializedPrompts = initializePromptDefaults(settings, PROMPT_DEFAULTS);
    if (migratedIterationAi.mutated || initializedPrompts) {
        saveSettingsDebounced();
    }
}

export function getSettings() {
    ensureSettings();
    return extension_settings[MODULE_NAME];
}
