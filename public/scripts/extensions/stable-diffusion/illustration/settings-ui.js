// SPDX-License-Identifier: AGPL-3.0-or-later
//
// AI illustration settings as one declaration (lens-shared/settings-schema):
// registered with the Workbench, or rendered natively in the Image Generation
// drawer when the Workbench is unavailable. Covers every illustration setting
// (switches, prompt presets, prompts, models, character profile agent, queue
// limits) and declares the Simple-edition image tiers plus the Workbench
// hooks (backup, feature preset packs, AI slots).

import { translate } from '../../../i18n.js';
import { callGenericPopup, POPUP_RESULT, POPUP_TYPE } from '../../../popup.js';
import { BUILTIN_PRESET_REFS } from '../../../lib/builtin-presets.js';
import { openBuiltinPresetViewer, openPresetDerivation } from '../../../lens-shared/preset-examples.js';
import { getOpenAIPresetNames } from '../../../lens-shared/preset-selectors.js';
import { createBehaviorSummary, createExternalFieldFocuser, summaryModelToLines } from '../../../lens-shared/behavior-summary.js';
import { button as lensButton } from '../../../lens-shared/ui.js';
import { createEmitter } from '../../../lens-shared/settings-schema/core.js';
import { mountExtensionSettings } from '../../../lens-shared/settings-schema/index.js';
import { onActivate } from '../../../lens-shared/settings-schema/native.js';
import { openWorkspaceInPopup } from '../../../lens-shared/workspace-popup.js';
import { getWorkbenchApi } from '../../../lens-shared/workbench-api.js';
import { saveSettingsChecked } from '../../../lens-shared/model/patch.js';
import { computeImageCapabilities } from '../capabilities.js';
import { buildIllustrationMainSummary, buildIllustrationProfileAgentSummary } from '../behavior-summary-models.js';
import { getSdWorkspace } from '../lens/index.js';
import { setSdSettingsStore } from '../settings-store.js';
import { findCharacterImageConflict } from './task.js';
import {
    ILLUSTRATION_NUMBER_RULES,
    addPresetFromCurrent,
    deletePreset,
    getPresetById,
    selectPreset,
    updatePreset,
} from './settings.js';
import { getDefaultPromptValues } from './presets.js';
import { openLegacyCharacterDesignMigrationDialog } from './legacy-migration-dialog.js';
import { createIllustrationQuickTiers, wasSdConfiguredAtStartup } from './quick-tiers.js';
import { createIllustrationWorkbenchHooks } from './workbench-hooks.js';
import { DEFAULT_EXPLORATION_PROMPT } from '../exploration/prompts.js';

const CONTAINER_ID = 'sd_illustration_container';
const SETTINGS_ID = 'stable-diffusion';
const T = (text, key = null) => () => translate(text, key);

const MAIN_SUMMARY_FIELD_MAP = Object.freeze({
    enabled: '__master__',
    autoGenerate: 'autoGenerate',
    preset: 'currentPresetId',
    apiPresetName: 'preset.llm.apiPresetName',
    llmPresetName: 'preset.llm.llmPresetName',
    contextMessageCount: 'contextMessageCount',
    maxConcurrentGenerations: 'maxConcurrentGenerations',
    minGenerationInterval: 'minGenerationInterval',
    imageDisplayWidth: 'imageDisplayWidth',
});

const PROFILE_SUMMARY_FIELD_MAP = Object.freeze({
    visualInspection: 'preset.visualInspection',
    explorationApiPreset: 'preset.explorationLlm.apiPresetName',
    explorationLlmPreset: 'preset.explorationLlm.llmPresetName',
});

function resolveSchemaFieldTarget(schemaKey, scopeEl) {
    if (!scopeEl || !schemaKey) return [];
    if (schemaKey === '__master__') {
        const nativeMaster = scopeEl.querySelector('.lns-master');
        if (nativeMaster) {
            const input = nativeMaster.querySelector('input[type="checkbox"]') || nativeMaster;
            return [{ control: input, highlight: nativeMaster }];
        }
        const wbMaster = scopeEl.querySelector('.lss-master');
        if (wbMaster) {
            const control = wbMaster.querySelector('[role="switch"], button, input') || wbMaster;
            return [{ control, highlight: wbMaster }];
        }
        return [];
    }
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

const PRESET_PATHS = Object.freeze({
    'preset.illustrationPrompt': ['illustrationPrompt'],
    'preset.studioPrompt': ['studioPrompt'],
    'preset.explorationPrompt': ['explorationPrompt'],
    'preset.visualInspection': ['visualInspection'],
    'preset.llm.apiPresetName': ['llm', 'apiPresetName'],
    'preset.llm.llmPresetName': ['llm', 'llmPresetName'],
    'preset.explorationLlm.apiPresetName': ['explorationLlm', 'apiPresetName'],
    'preset.explorationLlm.llmPresetName': ['explorationLlm', 'llmPresetName'],
});

function clampRule(value, rule) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return rule.fallback;
    return Math.min(rule.max, Math.max(rule.min, Math.round(parsed)));
}

async function choosePromptStyle() {
    const result = await callGenericPopup(
        translate('Choose a default prompt style'),
        POPUP_TYPE.TEXT,
        '',
        {
            okButton: false,
            cancelButton: true,
            defaultResult: POPUP_RESULT.CUSTOM1,
            customButtons: [
                { text: translate('Tag style'), result: POPUP_RESULT.CUSTOM1 },
                { text: translate('Natural language style'), result: POPUP_RESULT.CUSTOM2 },
            ],
        },
    );
    if (result === POPUP_RESULT.CUSTOM1) return 'tag';
    if (result === POPUP_RESULT.CUSTOM2) return 'natural';
    return null;
}

/**
 * Mounts the AI illustration settings (Workbench registration or native UI).
 * @param {{
 *   settings: object,
 *   saveSettings: () => void,
 *   context: object,
 *   onEnabledChange?: (enabled: boolean) => void,
 *   onFunctionToolChanged?: ((enabled: boolean) => void) | null,
 *   getCapabilitiesSnapshot?: (() => object) | null,
 * }} options
 */
export async function initSettingsUi({
    settings,
    saveSettings,
    context,
    onEnabledChange,
    onFunctionToolChanged = null,
    getCapabilitiesSnapshot = null,
}) {
    const emitter = createEmitter();
    let busy = false;

    const sdSettings = () => context?.extensionSettings?.sd || {};
    const currentPreset = () => getPresetById(settings, settings.currentPresetId);
    const reportError = (error) => globalThis.toastr?.error?.(String(error?.message || error), translate('Image Generation'));
    const capabilities = () => {
        if (typeof getCapabilitiesSnapshot === 'function') return getCapabilitiesSnapshot() || null;
        const sd = context?.extensionSettings?.sd;
        return sd && typeof sd === 'object' ? computeImageCapabilities(sd) : null;
    };

    // ---- store --------------------------------------------------------------

    function readPath(path) {
        if (path.startsWith('sd.')) return sdSettings()[path.slice(3)];
        const presetPath = PRESET_PATHS[path];
        if (presetPath) {
            const preset = currentPreset();
            if (!preset) return undefined;
            const value = presetPath.reduce((obj, key) => (obj && typeof obj === 'object' ? obj[key] : undefined), preset);
            if (path === 'preset.visualInspection') return Boolean(value);
            return value ?? '';
        }
        return settings[path];
    }

    function writePath(path, raw) {
        if (path.startsWith('sd.')) {
            const sd = sdSettings();
            const key = path.slice(3);
            const next = Boolean(raw);
            const prev = Boolean(sd[key]);
            sd[key] = next;
            if (key === 'function_tool' && next !== prev) {
                onFunctionToolChanged?.(next);
            }
            saveSettings();
            return;
        }
        const presetPath = PRESET_PATHS[path];
        if (presetPath) {
            const preset = currentPreset();
            if (!preset) return;
            const [field, sub] = presetPath;
            const patch = sub
                ? { [field]: { ...(preset[field] || {}), [sub]: String(raw ?? '') } }
                : { [field]: field === 'visualInspection' ? Boolean(raw) : String(raw ?? '') };
            updatePreset(settings, preset.id, patch, Date.now());
        } else if (path === 'enabled') {
            settings.enabled = Boolean(raw);
            onEnabledChange?.(settings.enabled);
        } else if (path === 'autoGenerate') {
            settings.autoGenerate = Boolean(raw);
        } else if (path === 'currentPresetId') {
            const id = String(raw || '');
            if (!id || !getPresetById(settings, id)) return;
            selectPreset(settings, id);
        } else if (Object.hasOwn(ILLUSTRATION_NUMBER_RULES, path)) {
            settings[path] = clampRule(raw, ILLUSTRATION_NUMBER_RULES[path]);
        } else {
            return;
        }
        saveSettings();
    }

    const store = Object.freeze({
        get: readPath,
        set(path, value) {
            writePath(path, value);
            emitter.emit();
        },
        subscribe(listener) {
            const off = emitter.subscribe(listener);
            const types = context?.eventTypes || {};
            const events = [
                types.SETTINGS_UPDATED,
                types.PRESET_CHANGED,
                types.PRESET_RENAMED,
                types.PRESET_DELETED,
                types.PRESET_GROUPS_CHANGED,
                types.OAI_PRESET_CHANGED_AFTER,
                types.CONNECTION_PROFILE_CREATED,
                types.CONNECTION_PROFILE_UPDATED,
                types.CONNECTION_PROFILE_DELETED,
            ].filter(Boolean);
            for (const evt of events) context?.eventSource?.on?.(evt, listener);
            const container = globalThis.document?.getElementById?.('sd_container');
            const onExternalChange = (event) => {
                const id = event?.target?.id;
                if (id === 'sd_character_reference_enabled' || id === 'sd_character_reference_mode') {
                    listener();
                }
            };
            container?.addEventListener?.('sd:capabilities-updated', listener);
            container?.addEventListener?.('input', onExternalChange);
            container?.addEventListener?.('change', onExternalChange);
            return () => {
                off();
                for (const evt of events) context?.eventSource?.removeListener?.(evt, listener);
                container?.removeEventListener?.('sd:capabilities-updated', listener);
                container?.removeEventListener?.('input', onExternalChange);
                container?.removeEventListener?.('change', onExternalChange);
            };
        },
    });
    setSdSettingsStore(store);

    // ---- preset actions -----------------------------------------------------

    async function runExclusive(task) {
        if (busy) return;
        busy = true;
        emitter.emit();
        try {
            await task();
        } catch (error) {
            reportError(error);
        } finally {
            busy = false;
            emitter.emit();
        }
    }

    const newPreset = () => runExclusive(async () => {
        const template = currentPreset();
        const needsStyle = !template
            || !String(template.illustrationPrompt || '').trim()
            || !String(template.studioPrompt || '').trim();
        const promptStyle = needsStyle ? await choosePromptStyle() : undefined;
        if (needsStyle && !promptStyle) return;
        if ((template?.id || '') !== (currentPreset()?.id || '')) return;
        const name = template
            ? translate('Copy of ${0}').replace('${0}', template.name || translate('Preset'))
            : translate(promptStyle === 'natural' ? 'Natural language style' : 'Tag style');
        const previousId = settings.currentPresetId;
        const preset = addPresetFromCurrent(settings, { name, promptStyle, llm: template?.llm || {}, now: Date.now() });
        selectPreset(settings, preset.id);
        try {
            await saveSettingsChecked(context);
        } catch (error) {
            const index = settings.presets.findIndex(candidate => candidate.id === preset.id);
            if (index !== -1) settings.presets.splice(index, 1);
            if (settings.currentPresetId === preset.id) settings.currentPresetId = previousId;
            throw error;
        }
    });

    const renamePreset = () => runExclusive(async () => {
        const preset = currentPreset();
        if (!preset) {
            globalThis.toastr?.warning?.(translate('No preset selected.'), translate('Image Generation'));
            return;
        }
        const name = await callGenericPopup(translate('Preset name'), POPUP_TYPE.INPUT, preset.name);
        if (!name || String(name) === preset.name) return;
        updatePreset(settings, preset.id, { name: String(name) }, Date.now());
        saveSettings();
    });

    const removePreset = () => runExclusive(async () => {
        const preset = currentPreset();
        if (!preset) {
            globalThis.toastr?.warning?.(translate('No preset selected.'), translate('Image Generation'));
            return;
        }
        const confirmed = await callGenericPopup(translate('Delete this prompt preset?'), POPUP_TYPE.CONFIRM);
        if (!confirmed) return;
        deletePreset(settings, preset.id);
        saveSettings();
    });

    const resetPrompt = (field) => runExclusive(async () => {
        const preset = currentPreset();
        if (!preset) return;
        let value;
        if (field === 'explorationPrompt') {
            value = DEFAULT_EXPLORATION_PROMPT;
        } else {
            const style = await choosePromptStyle();
            if (!style || currentPreset()?.id !== preset.id) return;
            value = getDefaultPromptValues(style)[field];
        }
        const previous = preset[field];
        const previousUpdatedAt = preset.updatedAt;
        updatePreset(settings, preset.id, { [field]: value }, Date.now());
        try {
            await saveSettingsChecked(context);
        } catch (error) {
            preset[field] = previous;
            preset.updatedAt = previousUpdatedAt;
            throw error;
        }
    });

    function presetActionsField() {
        const actions = [
            ['New', 'sd_illustration_preset_new', newPreset, () => false],
            ['Rename', 'sd_illustration_preset_rename', renamePreset, () => !currentPreset()],
            ['Delete', 'sd_illustration_preset_delete', removePreset, () => !currentPreset()],
        ];
        return {
            type: 'custom',
            mount(host, { renderer }) {
                const row = document.createElement('div');
                row.className = 'sd_illustration_button_row';
                const buttons = actions.map(([fallback, key, run, isDisabled]) => {
                    let node;
                    if (renderer === 'workbench') {
                        node = lensButton(translate(fallback, key), () => { void run(); }, { small: true });
                    } else {
                        node = document.createElement('div');
                        node.className = 'menu_button menu_button_small';
                        node.setAttribute('role', 'button');
                        node.tabIndex = 0;
                        node.textContent = translate(fallback, key);
                        onActivate(node, () => {
                            if (!node.classList.contains('disabled')) void run();
                        });
                    }
                    row.append(node);
                    return { node, isDisabled };
                });
                host.append(row);
                const update = () => {
                    for (const { node, isDisabled } of buttons) {
                        const disabled = busy || isDisabled();
                        node.classList.toggle('disabled', disabled);
                        if (node.getAttribute('role') === 'button') {
                            node.setAttribute('aria-disabled', String(disabled));
                            node.tabIndex = disabled ? -1 : 0;
                        }
                        if ('disabled' in node) node.disabled = disabled;
                    }
                };
                update();
                return { update, destroy: () => row.remove() };
            },
        };
    }

    // ---- live behavior summaries & "?" popup lines --------------------------

    const externalFieldFocuser = createExternalFieldFocuser();
    const focusSdCharacterReferenceCheckbox = (renderer) => {
        if (typeof document === 'undefined') return false;
        if (renderer === 'workbench') {
            getWorkbenchApi(context)?.collapse?.();
            const extDrawer = document.getElementById('rm_extensions_block');
            if (extDrawer && extDrawer.classList.contains('closedDrawer')) {
                const extToggle = document.querySelector('#extensions-settings-button > .drawer-toggle > .drawer-icon')
                    || document.querySelector('#extensions-settings-button .drawer-toggle')
                    || document.getElementById('extensions-settings-button');
                extToggle?.click?.();
            }
        }
        const target = document.getElementById('sd_character_reference_enabled');
        if (!(target instanceof Element)) return false;
        return externalFieldFocuser.focus(target, { highlightEl: target.closest('.checkbox_label') || target });
    };

    const presetNames = () => getOpenAIPresetNames(context);
    const buildMainSummaryModel = () => {
        const preset = currentPreset();
        return buildIllustrationMainSummary({
            enabled: settings.enabled,
            autoGenerate: settings.autoGenerate,
            hasPreset: Boolean(preset),
            presetName: preset ? String(preset.name || '') : '',
            apiPresetName: preset?.llm?.apiPresetName || '',
            llmPresetName: preset?.llm?.llmPresetName || '',
            presets: presetNames(),
            contextMessageCount: settings.contextMessageCount,
            maxConcurrentGenerations: settings.maxConcurrentGenerations,
            minGenerationInterval: settings.minGenerationInterval,
            imageDisplayWidth: settings.imageDisplayWidth,
            characterImageConflict: findCharacterImageConflict(capabilities()),
            translate,
        });
    };
    const buildProfileSummaryModel = ({ canJumpExternal = false } = {}) => {
        const preset = currentPreset();
        const caps = capabilities();
        return buildIllustrationProfileAgentSummary({
            characterReferenceEnabled: Boolean(caps?.characterReferenceEnabled ?? sdSettings().character_reference_enabled),
            canActivateCharacterReference: Boolean(canJumpExternal && globalThis.document?.getElementById?.('sd_character_reference_enabled')),
            visualInspection: Boolean(preset?.visualInspection),
            explorationApiPreset: preset?.explorationLlm?.apiPresetName || '',
            explorationLlmPreset: preset?.explorationLlm?.llmPresetName || '',
            illustrationApiPreset: preset?.llm?.apiPresetName || '',
            illustrationLlmPreset: preset?.llm?.llmPresetName || '',
            presets: presetNames(),
            translate,
        });
    };
    const mainSummary = () => summaryModelToLines(buildMainSummaryModel()).join('\n\n');
    const profileAgentSummary = () => summaryModelToLines(buildProfileSummaryModel()).join('\n\n');

    function behaviorSummaryField({ id, ariaLabel, fieldMap, buildModel, onTokenActivate = null }) {
        return {
            type: 'custom',
            mount(host, { renderer }) {
                let boundScope = null;
                const summary = createBehaviorSummary({
                    id,
                    ariaLabel: ariaLabel(),
                    resolveField: (fieldKey, scopeEl) => {
                        const mapped = Object.hasOwn(fieldMap, fieldKey) ? fieldMap[fieldKey] : fieldKey;
                        return resolveSchemaFieldTarget(mapped, scopeEl);
                    },
                    onTokenActivate: onTokenActivate ? (fields) => onTokenActivate(fields, renderer) : null,
                    build: () => buildModel({ canJumpExternal: true }),
                });
                host.append(summary.el);
                const syncScope = () => {
                    const nextScope = host.closest('[data-settings-id]') || host.parentElement;
                    if (nextScope && nextScope !== boundScope) {
                        boundScope = nextScope;
                        summary.bindScope(nextScope);
                    }
                };
                syncScope();
                return {
                    update() {
                        syncScope();
                        summary.update();
                    },
                    destroy() {
                        boundScope = null;
                        externalFieldFocuser.clear();
                        summary.destroy();
                        summary.el.remove();
                    },
                };
            },
        };
    }

    // ---- declaration --------------------------------------------------------

    const noPreset = () => busy || !currentPreset();
    const hasWorkbench = () => Boolean(getWorkbenchApi(context));
    const pendingLegacy = () => Array.isArray(settings.pendingCharacterDesignPrompts) && settings.pendingCharacterDesignPrompts.length > 0;
    const openStudio = () => {
        const workspace = getSdWorkspace();
        if (workspace) openWorkspaceInPopup(workspace, { opts: { subview: 'studio' }, title: translate('Image Generation') });
    };

    const numberField = (key, fallback, i18nKey, step = 1) => ({
        key,
        type: 'number',
        label: () => translate(fallback, i18nKey),
        min: ILLUSTRATION_NUMBER_RULES[key].min,
        max: ILLUSTRATION_NUMBER_RULES[key].max,
        step,
    });

    const def = {
        apiVersion: 1,
        id: SETTINGS_ID,
        extension: 'stable-diffusion',
        title: () => translate('AI Illustration', 'sd_illustration_title'),
        description: T('Generate story illustrations and manage image studio workflows'),
        icon: 'image',
        tone: 'sd',
        order: 30,
        workspace: 'sd',
        store,
        master: { key: 'enabled', label: () => translate('Enable AI illustration', 'sd_illustration_enabled') },
        status: (s) => {
            if (!s.enabled) return translate('Off');
            const preset = currentPreset();
            return [preset?.name || '', translate(s.autoGenerate ? 'Auto illustrate' : 'Manual draw')].filter(Boolean).join(' · ');
        },
        groups: [
            {
                id: 'basic',
                title: T('Common'),
                simple: true,
                help: mainSummary,
                fields: [
                    behaviorSummaryField({
                        id: 'sd-illustration-main',
                        ariaLabel: () => translate('AI illustration behavior summary'),
                        fieldMap: MAIN_SUMMARY_FIELD_MAP,
                        buildModel: buildMainSummaryModel,
                    }),
                    { key: 'autoGenerate', type: 'toggle', label: () => translate('Illustrate assistant messages automatically', 'sd_illustration_auto_generate') },
                    {
                        key: 'currentPresetId',
                        type: 'select',
                        label: () => translate('Prompt preset', 'sd_illustration_preset'),
                        options: () => (settings.presets.length
                            ? settings.presets.map(preset => ({ value: preset.id, label: String(preset.name || preset.id) }))
                            : [{ value: '', label: translate('No presets') }]),
                        disabledWhen: () => busy,
                    },
                    presetActionsField(),
                    {
                        type: 'button',
                        label: T('Review legacy prompts'),
                        visibleWhen: pendingLegacy,
                        describe: () => translate('Legacy character design prompts need review'),
                        run: () => openLegacyCharacterDesignMigrationDialog({ settings, context, onResolved: () => emitter.emit() }),
                    },
                    {
                        type: 'button',
                        label: T('Iterate prompts with AI'),
                        visibleWhen: hasWorkbench,
                        run: () => getWorkbenchApi(context)?.open?.({ page: 'ai', ws: 'sd' }),
                    },
                ],
            },
            {
                id: 'prompts',
                title: T('Prompts'),
                collapsed: true,
                fields: [
                    { key: 'preset.illustrationPrompt', type: 'textarea', rows: 8, label: () => translate('Message illustration prompt', 'sd_illustration_prompt'), disabledWhen: noPreset },
                    { type: 'button', label: T('Reset to default'), disabledWhen: noPreset, run: () => resetPrompt('illustrationPrompt') },
                    { key: 'preset.studioPrompt', type: 'textarea', rows: 5, label: T('Studio prompt'), disabledWhen: noPreset },
                    { type: 'button', label: T('Reset to default'), disabledWhen: noPreset, run: () => resetPrompt('studioPrompt') },
                ],
            },
            {
                id: 'model',
                title: T('Model'),
                collapsed: true,
                fields: [
                    { key: 'preset.llm.apiPresetName', type: 'connection-profile', label: () => translate('Connection profile', 'sd_illustration_api_preset'), emptyLabel: T('Follow Background Helper API'), disabledWhen: noPreset },
                    { key: 'preset.llm.llmPresetName', type: 'preset-ref', label: () => translate('Completion preset', 'sd_illustration_llm_preset'), builtin: 'plugin-only', disabledWhen: noPreset },
                    {
                        type: 'button',
                        label: T('View built-in plugin-only'),
                        run: () => openBuiltinPresetViewer(BUILTIN_PRESET_REFS.pluginOnly, {
                            deriveMode: 'jailbreak-only',
                            context,
                            onCopied: (savedName) => {
                                if (currentPreset() && !busy) store.set('preset.llm.llmPresetName', savedName);
                            },
                        }),
                    },
                    {
                        type: 'button',
                        label: T('Derive from an existing preset'),
                        visibleWhen: hasWorkbench,
                        run: () => openPresetDerivation('jailbreak-only', {
                            referencePreset: BUILTIN_PRESET_REFS.pluginOnly,
                            workbench: getWorkbenchApi(context),
                        }),
                    },
                ],
            },
            {
                id: 'profile-agent',
                title: T('Character profile agent'),
                collapsed: true,
                help: profileAgentSummary,
                fields: [
                    behaviorSummaryField({
                        id: 'sd-illustration-profile-agent',
                        ariaLabel: () => translate('Character profile agent behavior summary'),
                        fieldMap: PROFILE_SUMMARY_FIELD_MAP,
                        buildModel: buildProfileSummaryModel,
                        onTokenActivate: (fields, renderer) => {
                            if (fields.includes('characterReferenceEnabled')) {
                                return focusSdCharacterReferenceCheckbox(renderer);
                            }
                            return false;
                        },
                    }),
                    {
                        key: 'preset.visualInspection',
                        type: 'toggle',
                        label: () => translate('Allow the profile agent to visually inspect candidate reference images', 'sd_illustration_visual_inspection'),
                        help: () => translate('Send previews of downloaded or generated candidate reference images to verify subject accuracy and visual clarity. Requires a vision-capable model for the profile agent.', 'sd_illustration_visual_inspection_title'),
                        disabledWhen: noPreset,
                    },
                    { key: 'preset.explorationLlm.apiPresetName', type: 'connection-profile', label: T('Character profile agent connection'), emptyLabel: T('(Inherit illustration connection)'), disabledWhen: noPreset },
                    { key: 'preset.explorationLlm.llmPresetName', type: 'preset-ref', label: T('Character profile agent completion preset'), builtin: 'plugin-only', inheritLabel: T('(Inherit illustration preset)'), disabledWhen: noPreset },
                    { key: 'preset.explorationPrompt', type: 'textarea', rows: 5, label: T('Character profile agent prompt'), disabledWhen: noPreset },
                    { type: 'button', label: T('Reset to default'), disabledWhen: noPreset, run: () => resetPrompt('explorationPrompt') },
                ],
            },
            {
                id: 'queue',
                title: T('Generation queue'),
                collapsed: true,
                fields: [
                    numberField('contextMessageCount', 'Context messages', 'sd_illustration_context_count'),
                    numberField('maxConcurrentGenerations', 'Concurrent image generations', 'sd_illustration_max_concurrent'),
                    numberField('minGenerationInterval', 'Minimum interval between requests, milliseconds', 'sd_illustration_min_interval', 100),
                    numberField('imageDisplayWidth', 'Image display width, percent', 'sd_illustration_display_width'),
                ],
            },
        ],
        links: [
            {
                id: 'open-studio',
                label: () => translate('Image Studio', 'sd_illustration_open_studio'),
                icon: 'wand-magic-sparkles',
                workspace: 'sd',
                open: { subview: 'studio', chrome: 'focused' },
                run: openStudio,
            },
            {
                id: 'sd-preset-pack',
                label: () => translate('Preset pack', 'sd_pack_link_label'),
                icon: 'box-archive',
                run: () => {
                    const wb = getWorkbenchApi(context);
                    if (typeof wb?.openPresetPackModal === 'function') {
                        return wb.openPresetPackModal({ kind: 'image' });
                    }
                    globalThis.toastr?.info?.(translate('Workbench is required to open the Preset Pack manager.', 'sd_pack_workbench_required'));
                    return null;
                },
            },
        ],
        quickTiers: createIllustrationQuickTiers({
            context,
            settings,
            saveSettings,
            onEnabledChange,
            onFunctionToolChanged,
            onChanged: () => emitter.emit(),
            currentPreset,
        }),
        hooks: (() => {
            const wbHooks = createIllustrationWorkbenchHooks({
                context,
                settings,
                onEnabledChange,
                onFunctionToolChanged,
                onChanged: () => emitter.emit(),
            });
            return {
                runPanelProducer: () => Boolean(settings.enabled),
                wasConfiguredAtStartup: () => wasSdConfiguredAtStartup({ context, settings }),
                backup: wbHooks.backup,
                presetPack: wbHooks.presetPack,
                aiSlots: [
                    {
                        id: 'sdIllustration',
                        label: () => translate('Image Generation · Prompt writer'),
                        note: () => translate('Turns story scenes into drawing prompts — a cheap fast model is enough'),
                        connection: { key: 'preset.llm.apiPresetName', kind: 'chat' },
                        preset: { key: 'preset.llm.llmPresetName' },
                    },
                    {
                        id: 'sdProfileAgent',
                        label: () => translate('Image Generation · Character profile agent'),
                        note: () => translate('Researches character looks and reference images — empty follows the prompt writer'),
                        connection: {
                            key: 'preset.explorationLlm.apiPresetName',
                            kind: 'chat',
                            emptyLabel: T('(Inherit illustration connection)'),
                        },
                        preset: {
                            key: 'preset.explorationLlm.llmPresetName',
                            emptyLabel: T('(Inherit illustration preset)'),
                        },
                    },
                ],
                askSnapshot: () => {
                    const sd = sdSettings();
                    return {
                        illustrationEnabled: Boolean(settings.enabled),
                        autoGenerate: Boolean(settings.autoGenerate),
                        interactiveMode: Boolean(sd.interactive_mode),
                        functionTool: Boolean(sd.function_tool),
                        source: String(sd.source || ''),
                    };
                },
            };
        })(),
    };

    const mounted = mountExtensionSettings(def, { host: '#sd_container', id: CONTAINER_ID });
    const refresh = () => {
        emitter.emit();
        mounted.refresh();
    };

    return {
        mode: mounted.mode,
        refreshPresetOptions: refresh,
        refreshConnectionOptions: refresh,
        refreshLlmPresetOptions: refresh,
        refreshFields: refresh,
        refreshSummaries: refresh,
        destroy() {
            mounted.destroy();
            setSdSettingsStore(null);
        },
    };
}
