// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

import { ensureSimulationReviewLocaleData } from '../../iteration-library/simulation-review/i18n/index.js';
import { escapeHtml } from '../../lib/html-escape.js';
import { openSkillManagerPanel } from '../../skills/skill-manager-panel.js';
import { initializePromptDefaults } from '../../lib/prompt-values.js';
import { cloneJsonValue, isPlainObject } from '../../lib/json-state-journal.js';
import {
    MODULE_NAME,
    PROMPT_DEFAULTS,
    PROMPT_FIELDS,
    defaultSettings,
} from './defaults.js';
import { i18n, i18nFormat } from './i18n.js';
import { createBehaviorSummary, summaryModelToLines } from '../../lens-shared/behavior-summary.js';
import { createEmitter } from '../../lens-shared/settings-schema/core.js';
import { mountExtensionSettings } from '../../lens-shared/settings-schema/index.js';
import { getOpenAIPresetNames as getSharedOpenAIPresetNames } from '../../lens-shared/preset-selectors.js';
import { buildCpaSummaryModel } from './behavior-summary-model.js';
import { getWorkbenchApi } from '../../lens-shared/workbench-api.js';
import { migrateLegacyPluginIterationAi } from '../../lens-shared/model/workbench-ai-migration.js';

const __ctx = Luker.getContext();
const saveSettingsDebounced = __ctx.saveSettingsDebounced;
const extension_settings = __ctx.extensionSettings;
const getContext = Luker.getContext;
const Popup = __ctx.Popup;

const UI_BLOCK_ID = 'completion_preset_assistant_settings';
const OPENAI_BUTTON_ID = 'completion_preset_assistant_openai_button';


function clone(value, fallback = {}) {
    return cloneJsonValue(value, fallback);
}

function ensureSettings() {
    if (!extension_settings[MODULE_NAME] || typeof extension_settings[MODULE_NAME] !== 'object') {
        extension_settings[MODULE_NAME] = clone(defaultSettings);
    }
    const settings = extension_settings[MODULE_NAME];
    const migratedIterationAi = migrateLegacyPluginIterationAi(extension_settings);
    let mutated = migratedIterationAi.mutated;
    for (const legacyKey of [
        'requestApiProfileName',
        'requestApiPresetName',
        'requestLlmPresetName',
        'includeWorldInfo',
        'toolCallRetryMax',
        'iterSystemPrompt',
    ]) {
        if (Object.hasOwn(settings, legacyKey)) {
            delete settings[legacyKey];
            mutated = true;
        }
    }
    if (initializePromptDefaults(settings, PROMPT_DEFAULTS) || mutated) {
        saveSettingsDebounced();
    }
    return settings;
}

function getOpenAIPresetNames(context = getContext()) {
    return getSharedOpenAIPresetNames(context, { sort: true });
}

function getCurrentTargetRef(context = getContext()) {
    const ref = context?.presets?.getSelected?.('openai');
    return ref && typeof ref === 'object' ? clone(ref, null) : null;
}

function getStoredDefaultSnapshot(context = getContext()) {
    const snapshot = context?.presets?.getStored?.({ collection: 'openai', name: 'Default' });
    return snapshot && typeof snapshot === 'object' ? clone(snapshot, null) : null;
}

function findCanonicalPresetName(names = [], requestedName = '') {
    const normalizedRequested = String(requestedName || '').trim().toLocaleLowerCase();
    if (!normalizedRequested) return '';
    return names.find((name) => String(name || '').trim().toLocaleLowerCase() === normalizedRequested) || '';
}

async function buildNewPresetBaseline(context = getContext()) {
    const manager = typeof context?.getPresetManager === 'function'
        ? context.getPresetManager('openai')
        : null;
    if (typeof manager?.getDefaultPreset === 'function') {
        try {
            const restored = await manager.getDefaultPreset('Default');
            if (restored?.isDefault && isPlainObject(restored?.preset)) {
                return clone(restored.preset, {});
            }
        } catch (error) {
            console.error(`[${MODULE_NAME}] Failed to load packaged Default preset baseline`, error);
            toastr.error(i18nFormat('Create preset failed: ${0}', error?.message || error));
            throw error;
        }
    }
    const defaultSnapshot = getStoredDefaultSnapshot(context);
    if (isPlainObject(defaultSnapshot?.body)) return clone(defaultSnapshot.body, {});
    const error = new Error(i18n('Create preset failed.'));
    console.error(`[${MODULE_NAME}] Packaged Default preset baseline is unavailable`, error);
    toastr.error(error.message);
    throw error;
}

async function handleCreateNewPreset() {
    const context = getContext();
    const requestedName = String(await Popup.show.input(
        i18n('Create New Preset'),
        i18n('Enter a name for the new preset.'),
        '',
    ) || '').trim();
    if (!requestedName) return;

    const existingName = findCanonicalPresetName(getOpenAIPresetNames(context), requestedName);
    if (existingName) {
        toastr.warning(i18nFormat('Preset already exists: ${0}', existingName));
        return;
    }

    let baseline;
    try {
        baseline = await buildNewPresetBaseline(context);
    } catch {
        return;
    }

    try {
        const result = await context.presets.save(
            { collection: 'openai', name: requestedName },
            baseline,
            { select: true },
        );
        if (!result?.ok || !result?.ref) {
            throw new Error(i18n('Create preset failed.'));
        }
        toastr.success(i18nFormat('Preset created: ${0}', result.ref.name || requestedName));
        if (getWorkbenchApi(context)) await openCpaIteration();
    } catch (error) {
        toastr.error(i18nFormat('Create preset failed: ${0}', error?.message || error));
        console.error(`[${MODULE_NAME}] Failed to create preset`, error);
    }
}

async function openBundleSkillsForCurrentPreset() {
    const context = getContext();
    const targetRef = getCurrentTargetRef(context);
    if (!targetRef || !targetRef.name) {
        toastr.warning(i18n('No preset is currently selected.'));
        return;
    }
    const initialScope = {
        kind: 'preset',
        name: String(targetRef.name),
    };
    try {
        await openSkillManagerPanel({ context, t: i18n, initialScope });
    } catch (e) {
        toastr.error(i18nFormat('Failed to open Skill Manager: ${0}', e?.message || e));
        console.error(`[${MODULE_NAME}] Failed to open Skill Manager`, e);
    }
}

async function openCpaIteration() {
    const context = getContext();

    const targetRef = getCurrentTargetRef(context);
    if (!targetRef) {
        toastr.warning(i18n('No preset is currently selected.'));
        return null;
    }

    const wb = getWorkbenchApi(context);
    if (typeof wb?.open !== 'function') {
        toastr.error(i18n('Workbench is unavailable.'));
        return null;
    }

    return wb.open({ page: 'ai', ws: 'preset', scope: 'preset' });
}

function ensureOpenAiToolbarButton() {
    if (!getWorkbenchApi(getContext())) return;
    const toolbar = jQuery('#openai_api-presets .preset_manager_select_actions').first();
    if (!toolbar.length || toolbar.find(`#${OPENAI_BUTTON_ID}`).length) return;

    toolbar.append(`
<div id="${OPENAI_BUTTON_ID}" class="menu_button menu_button_icon completion-preset-assistant-open" title="${escapeHtml(i18n('Open Assistant'))}">
    <i class="fa-fw fa-solid fa-wand-magic-sparkles"></i>
</div>`);
}

// ---- settings declaration ----------------------------------------------

const emitter = createEmitter();
let mounted = null;

const store = Object.freeze({
    get: (path) => ensureSettings()[path],
    set(path, value) {
        if (!PROMPT_FIELDS.some(f => f.key === path)) return;
        ensureSettings()[path] = String(value ?? '');
        saveSettingsDebounced();
        emitter.emit();
    },
    subscribe: (listener) => emitter.subscribe(listener),
});

function resolveSchemaFieldTarget(schemaKey, scopeEl) {
    if (!scopeEl || !schemaKey) return [];
    const escaped = typeof globalThis.CSS?.escape === 'function'
        ? globalThis.CSS.escape(schemaKey)
        : schemaKey.replace(/["\\]/g, '\\$&');
    const rows = scopeEl.querySelectorAll(`[data-field-key="${escaped}"]`);
    return Array.from(rows).map((row) => {
        const control = row.querySelector('input:not([type="hidden"]), select, textarea, [role="switch"], button, [tabindex]:not([tabindex="-1"])') || row;
        const highlight = row.querySelector('.checkbox_label') || row;
        return { control, highlight };
    });
}

function buildSummaryModel() {
    const settings = ensureSettings();
    return buildCpaSummaryModel({
        iterBaseSystemPrompt: settings.iterBaseSystemPrompt,
        iterModePromptOrchestratorOptimize: settings.iterModePromptOrchestratorOptimize,
        iterModePromptJailbreakOnly: settings.iterModePromptJailbreakOnly,
        defaultPrompts: {
            iterBaseSystemPrompt: defaultSettings.iterBaseSystemPrompt,
            iterModePromptOrchestratorOptimize: defaultSettings.iterModePromptOrchestratorOptimize,
            iterModePromptJailbreakOnly: defaultSettings.iterModePromptJailbreakOnly,
        },
        i18n,
    });
}

function summaryText() {
    return summaryModelToLines(buildSummaryModel()).join('\n\n');
}

function behaviorSummaryField() {
    return {
        type: 'custom',
        mount(host) {
            let boundScope = null;
            const summaryCard = createBehaviorSummary({
                id: 'cpa-settings-summary',
                ariaLabel: i18n('Completion Preset Assistant behavior summary'),
                resolveField: (fieldKey, scopeEl) => resolveSchemaFieldTarget(fieldKey, scopeEl),
                build: buildSummaryModel,
            });
            host.append(summaryCard.el);
            const syncScope = () => {
                const nextScope = host.closest('[data-settings-id]') || host.parentElement;
                if (nextScope && nextScope !== boundScope) {
                    boundScope = nextScope;
                    summaryCard.bindScope(nextScope);
                }
            };
            syncScope();
            return {
                update() {
                    syncScope();
                    summaryCard.update();
                },
                destroy() {
                    boundScope = null;
                    summaryCard.destroy();
                    summaryCard.el.remove();
                },
            };
        },
    };
}

function buildDef() {
    const T = (text) => () => i18n(text);
    const hasWorkbench = Boolean(getWorkbenchApi(getContext()));
    const customized = () => PROMPT_FIELDS.filter(({ key }) => String(ensureSettings()[key] ?? '') !== String(defaultSettings[key] ?? '')).length;
    const links = [
        { id: 'create', label: T('Create New Preset'), icon: 'plus', run: () => handleCreateNewPreset() },
        { id: 'skills', label: T('Bundle skills with this preset'), icon: 'cubes', run: () => openBundleSkillsForCurrentPreset() },
    ];
    if (hasWorkbench) links.unshift({ id: 'open', label: T('Open Assistant'), icon: 'wand-magic-sparkles', run: () => openCpaIteration() });
    return {
        apiVersion: 1,
        id: 'completion-preset-assistant',
        extension: 'completion-preset-assistant',
        title: T('Completion Preset Assistant'),
        description: T('AI edits for completion presets'),
        icon: 'sliders',
        tone: 'preset',
        order: 70,
        advanced: true,
        store,
        status: () => {
            const n = customized();
            return n ? i18nFormat('${0} custom prompts', n) : i18n('Default prompts');
        },
        groups: [
            {
                id: 'summary',
                title: T('Prompts & AI'),
                fields: [behaviorSummaryField()],
            },
            {
                id: 'prompts',
                title: T('Advanced prompts'),
                collapsed: true,
                help: summaryText,
                fields: PROMPT_FIELDS.flatMap(({ key, label }) => [
                    { key, type: 'textarea', rows: 6, label: T(label) },
                    { type: 'button', label: T('Reset to default'), run: () => store.set(key, defaultSettings[key] ?? '') },
                ]),
            },
        ],
        links,
    };
}

function refreshUiState() {
    ensureOpenAiToolbarButton();
    emitter.emit();
}

function ensureUi() {
    if (!jQuery('#extensions_settings2').length) return;
    ensureOpenAiToolbarButton();
    jQuery(document).off('.cpaOpen').on('click.cpaOpen', `#${OPENAI_BUTTON_ID}`, async function () {
        await openCpaIteration();
    });
    if (mounted && (mounted.mode === 'workbench' || document.getElementById(UI_BLOCK_ID))) {
        mounted.refresh();
        return;
    }
    mounted?.destroy?.();
    mounted = mountExtensionSettings(buildDef(), { host: '#extensions_settings2', id: UI_BLOCK_ID });
}

function getPresetEventCollection(event = null) {
    return String(event?.collection || event?.apiId || '').trim();
}

jQuery(async () => {
    ensureSimulationReviewLocaleData();
    ensureSettings();
    ensureUi();
    const context = getContext();
    context.eventSource.on(context.eventTypes.PRESET_CHANGED, (event) => {
        if (getPresetEventCollection(event) === 'openai') refreshUiState();
    });
    context.eventSource.on(context.eventTypes.PRESET_RENAMED, (event) => {
        if (getPresetEventCollection(event) === 'openai') refreshUiState();
    });
    context.eventSource.on(context.eventTypes.PRESET_DELETED, (event) => {
        if (getPresetEventCollection(event) === 'openai') refreshUiState();
    });
});
