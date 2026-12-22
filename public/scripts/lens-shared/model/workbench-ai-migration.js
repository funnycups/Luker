// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Idempotent one-time migration from legacy per-plugin iteration AI fields
// and legacy `workbench.ai.card` into `extension_settings.workbench.ai['card-app-studio']`,
// while deleting retired legacy plugin iteration AI keys in place. Safe to call
// from both Workbench and plugin `ensureSettings()` regardless of loading order
// or whether Workbench is enabled. Never touches `extension_settings.sd` (its
// `preset.llm` belongs to background illustration prompting).

const LEGACY_MIGRATION_RULES = [
    {
        pluginKey: 'memory_graph',
        connectionKeys: [],
        presetKeys: [],
        deleteKeys: [
            'requestApiPresetName',
            'requestLlmPresetName',
            'schemaIterationApiPresetName',
            'schemaIterationPresetName',
        ],
        targets: [],
    },
    {
        pluginKey: 'orchestrator',
        connectionKeys: [],
        presetKeys: [],
        deleteKeys: [
            'requestApiPresetName',
            'requestLlmPresetName',
            'aiSuggestApiPresetName',
            'aiSuggestPresetName',
            'aiSuggestPromptPresetName',
        ],
        targets: [],
    },
    {
        pluginKey: 'character_editor_assistant',
        connectionKeys: ['requestApiPresetName'],
        presetKeys: ['requestLlmPresetName'],
        deleteKeys: [
            'requestApiPresetName',
            'requestLlmPresetName',
            'lorebookSyncApiPresetName',
            'lorebookSyncLlmPresetName',
        ],
        targets: ['card-app-studio'],
    },
    {
        pluginKey: 'completion_preset_assistant',
        connectionKeys: [],
        presetKeys: [],
        deleteKeys: [
            'requestApiProfileName',
            'requestApiPresetName',
            'requestLlmPresetName',
        ],
        targets: [],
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
 * Migrates legacy CardApp Studio AI assignment from `workbench.ai.card` and
 * `character_editor_assistant.request*` into `extensionSettings.workbench.ai['card-app-studio']`
 * (only filling empty target fields) and deletes retired legacy iteration AI keys in place.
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

    const fillTarget = (targetKey, connection, preset) => {
        if (!connection && !preset) return;
        const currentWb = existingWorkbench();
        const currentTarget = isPlainObject(currentWb?.ai) && isPlainObject(currentWb.ai[targetKey])
            ? currentWb.ai[targetKey]
            : null;
        const writeConnection = Boolean(connection) && !trimString(currentTarget?.connection);
        const writePreset = Boolean(preset) && !trimString(currentTarget?.preset);
        if (!writeConnection && !writePreset) return;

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
    };

    // 1. Prefer legacy workbench.ai.card (newer slot) over older character_editor_assistant.request*
    //    and delete the retired `ai.card` slot in place so clearing `card-app-studio` later stays empty.
    const currentWb = existingWorkbench();
    const legacyWbCard = isPlainObject(currentWb?.ai?.card) ? currentWb.ai.card : null;
    if (legacyWbCard) {
        fillTarget('card-app-studio', trimString(legacyWbCard.connection), trimString(legacyWbCard.preset));
    }
    for (const wbKey of ['workbench', 'luker_workbench']) {
        const wbBucket = extensionSettings[wbKey];
        if (isPlainObject(wbBucket?.ai) && Object.hasOwn(wbBucket.ai, 'card')) {
            delete wbBucket.ai.card;
            mutated = true;
        }
    }

    // 2. Migrate remaining legacy plugin keys and delete retired fields in place
    for (const rule of LEGACY_MIGRATION_RULES) {
        const pluginSettings = extensionSettings[rule.pluginKey];
        if (!isPlainObject(pluginSettings)) continue;

        const connection = firstNonEmpty(pluginSettings, rule.connectionKeys);
        const preset = firstNonEmpty(pluginSettings, rule.presetKeys);

        if (connection || preset) {
            for (const targetKey of rule.targets) {
                fillTarget(targetKey, connection, preset);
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
