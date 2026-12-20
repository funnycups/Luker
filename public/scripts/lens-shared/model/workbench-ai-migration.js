// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Idempotent one-time migration from legacy per-plugin iteration AI fields
// into `extension_settings.workbench.ai`. Safe to call from both Workbench and
// plugin `ensureSettings()` regardless of loading order or whether Workbench
// is enabled. Never touches `extension_settings.sd` (its `preset.llm` belongs
// to background illustration prompting).

const LEGACY_MIGRATION_RULES = [
    {
        pluginKey: 'memory_graph',
        connectionKeys: ['requestApiPresetName', 'schemaIterationApiPresetName'],
        presetKeys: ['requestLlmPresetName', 'schemaIterationPresetName'],
        deleteKeys: [
            'requestApiPresetName',
            'requestLlmPresetName',
            'schemaIterationApiPresetName',
            'schemaIterationPresetName',
        ],
        targets: ['memory', 'memory_graph'],
    },
    {
        pluginKey: 'orchestrator',
        connectionKeys: ['requestApiPresetName', 'aiSuggestApiPresetName'],
        presetKeys: ['requestLlmPresetName', 'aiSuggestPresetName', 'aiSuggestPromptPresetName'],
        deleteKeys: [
            'requestApiPresetName',
            'requestLlmPresetName',
            'aiSuggestApiPresetName',
            'aiSuggestPresetName',
            'aiSuggestPromptPresetName',
        ],
        targets: ['orch'],
    },
    {
        pluginKey: 'character_editor_assistant',
        connectionKeys: ['requestApiPresetName'],
        presetKeys: ['requestLlmPresetName'],
        deleteKeys: [],
        targets: ['card'],
    },
    {
        pluginKey: 'character_editor_assistant',
        connectionKeys: ['lorebookSyncApiPresetName', 'requestApiPresetName'],
        presetKeys: ['lorebookSyncLlmPresetName', 'requestLlmPresetName'],
        deleteKeys: [
            'requestApiPresetName',
            'requestLlmPresetName',
            'lorebookSyncApiPresetName',
            'lorebookSyncLlmPresetName',
        ],
        targets: ['world'],
    },
    {
        pluginKey: 'completion_preset_assistant',
        connectionKeys: ['requestApiProfileName', 'requestApiPresetName'],
        presetKeys: ['requestLlmPresetName'],
        deleteKeys: [
            'requestApiProfileName',
            'requestApiPresetName',
            'requestLlmPresetName',
        ],
        targets: ['preset'],
    },
];

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function trimString(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function firstNonEmpty(source, keys) {
    for (const key of keys) {
        const val = trimString(source[key]);
        if (val) return val;
    }
    return '';
}

/**
 * Migrates legacy iteration AI keys from plugin settings into
 * `extensionSettings.workbench.ai` (only filling empty target fields) and
 * deletes all legacy keys in place.
 *
 * @param {any} extensionSettings
 * @returns {{ mutated: boolean, migratedTargets: string[] }}
 */
export function migrateLegacyPluginIterationAi(extensionSettings) {
    if (!isPlainObject(extensionSettings)) {
        return { mutated: false, migratedTargets: [] };
    }

    let mutated = false;
    const migratedTargets = [];
    const migratedSet = new Set();

    const ensureWorkbenchAi = () => {
        if (!isPlainObject(extensionSettings.workbench)) {
            extensionSettings.workbench = isPlainObject(extensionSettings.luker_workbench)
                ? JSON.parse(JSON.stringify(extensionSettings.luker_workbench))
                : {};
        }
        if (!isPlainObject(extensionSettings.workbench.ai)) {
            extensionSettings.workbench.ai = {};
        }
        return extensionSettings.workbench.ai;
    };

    const existingWorkbench = () => (
        isPlainObject(extensionSettings.workbench)
            ? extensionSettings.workbench
            : (isPlainObject(extensionSettings.luker_workbench) ? extensionSettings.luker_workbench : null)
    );

    for (const rule of LEGACY_MIGRATION_RULES) {
        const pluginSettings = extensionSettings[rule.pluginKey];
        if (!isPlainObject(pluginSettings)) continue;

        const connection = firstNonEmpty(pluginSettings, rule.connectionKeys);
        const preset = firstNonEmpty(pluginSettings, rule.presetKeys);

        if (connection || preset) {
            for (const targetKey of rule.targets) {
                const currentWb = existingWorkbench();
                const currentTarget = isPlainObject(currentWb?.ai) && isPlainObject(currentWb.ai[targetKey])
                    ? currentWb.ai[targetKey]
                    : null;
                const writeConnection = Boolean(connection) && !trimString(currentTarget?.connection);
                const writePreset = Boolean(preset) && !trimString(currentTarget?.preset);
                if (!writeConnection && !writePreset) continue;

                const wbAi = ensureWorkbenchAi();
                if (!isPlainObject(wbAi[targetKey])) {
                    wbAi[targetKey] = {};
                }
                if (writeConnection) wbAi[targetKey].connection = connection;
                if (writePreset) wbAi[targetKey].preset = preset;
                mutated = true;
                if (!migratedSet.has(targetKey)) {
                    migratedSet.add(targetKey);
                    migratedTargets.push(targetKey);
                }
            }
        }

        for (const legacyKey of rule.deleteKeys) {
            if (Object.hasOwn(pluginSettings, legacyKey)) {
                delete pluginSettings[legacyKey];
                mutated = true;
            }
        }
    }

    return { mutated, migratedTargets };
}
