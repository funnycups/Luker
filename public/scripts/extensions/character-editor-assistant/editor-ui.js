// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Character Editor Assistant settings as one declaration
// (lens-shared/settings-schema): registered with the Workbench, or rendered
// natively in the Extensions drawer when the Workbench is unavailable. The
// Workbench card / lorebook targets read the background AI and editor prompt
// from this declaration's store.

import { BUILTIN_PRESET_REFS } from '../../lib/builtin-presets.js';
import { openBuiltinPresetViewer, openPresetDerivation } from '../../lens-shared/preset-examples.js';
import { getOpenAIPresetNames } from '../../lens-shared/preset-selectors.js';
import { normalizeToolCallRetryMax } from '../../lib/iter-tool-calling.js';
import { createBehaviorSummary, summaryModelToLines } from '../../lens-shared/behavior-summary.js';
import { createEmitter } from '../../lens-shared/settings-schema/core.js';
import { mountExtensionSettings } from '../../lens-shared/settings-schema/index.js';
import { buildCeaSummaryModel } from './behavior-summary-model.js';
import { getWorkbenchApi } from '../../lens-shared/workbench-api.js';

const SETTINGS_ID = 'character-editor-assistant';
const TEXT_KEYS = new Set(['requestApiPresetName', 'requestLlmPresetName']);
const PROMPT_KEYS = new Set(['editorIterationSystemPrompt', 'cardAppStudioSystemPrompt']);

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

export function createCharacterEditorUi(deps) {
    const {
        UI_BLOCK_ID,
        defaultSettings,
        getContext,
        getSettings,
        i18n,
        openCharacterEditorPopup,
        saveSettingsDebounced,
    } = deps;

    const T = (text) => () => i18n(text);
    const emitter = createEmitter();
    let mounted = null;

    const store = Object.freeze({
        get(path) {
            const settings = getSettings();
            if (path === 'toolCallRetryMax') return settings.toolCallRetryMax ?? defaultSettings.toolCallRetryMax;
            return settings[path];
        },
        set(path, value) {
            const settings = getSettings();
            if (TEXT_KEYS.has(path)) settings[path] = String(value ?? '').trim();
            else if (PROMPT_KEYS.has(path)) settings[path] = String(value ?? '');
            else if (path === 'toolCallRetryMax') settings.toolCallRetryMax = normalizeToolCallRetryMax(value, 0);
            else return;
            saveSettingsDebounced();
            emitter.emit();
        },
        subscribe(listener) {
            const off = emitter.subscribe(listener);
            const ctx = getContext();
            const types = ctx?.eventTypes || {};
            const events = [
                types.OAI_PRESET_CHANGED_AFTER,
                types.PRESET_CHANGED,
                types.PRESET_DELETED,
                types.PRESET_RENAMED,
                types.PRESET_GROUPS_CHANGED,
                types.SETTINGS_UPDATED,
            ].filter(Boolean);
            for (const evt of events) ctx?.eventSource?.on?.(evt, listener);
            return () => {
                off();
                for (const evt of events) ctx?.eventSource?.removeListener?.(evt, listener);
            };
        },
    });

    const buildSummaryModel = () => buildCeaSummaryModel({
        requestApiPresetName: store.get('requestApiPresetName'),
        requestLlmPresetName: store.get('requestLlmPresetName'),
        presets: getOpenAIPresetNames(getContext()),
        toolCallRetryMax: store.get('toolCallRetryMax'),
        i18n,
    });
    const summary = () => summaryModelToLines(buildSummaryModel()).join('\n\n');

    function behaviorSummaryField() {
        return {
            type: 'custom',
            mount(host) {
                let boundScope = null;
                const summaryCard = createBehaviorSummary({
                    id: 'cea-settings-summary',
                    ariaLabel: i18n('Character Editor Assistant behavior summary'),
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

    async function openCardAppStudio() {
        const charId = getContext().getExtensionApi?.('card-app')?.getCharId?.();
        if (!charId) {
            globalThis.toastr?.warning?.(i18n('No character selected or character has no avatar.'));
            return;
        }
        const { openCardAppStudio: open } = await import('./studio/studio.js');
        await open(charId);
    }

    const hasWorkbench = () => Boolean(getWorkbenchApi(getContext()));
    const resetButton = (key) => ({
        type: 'button',
        label: T('Reset to default'),
        run: () => store.set(key, defaultSettings[key]),
    });

    function buildDef() {
        const links = [{ id: 'cardapp-studio', label: T('CardApp Studio'), icon: 'code', run: openCardAppStudio }];
        if (hasWorkbench()) {
            links.unshift({ id: 'open-editor', label: T('Open Editor'), icon: 'pen-to-square', run: () => openCharacterEditorPopup(getContext()) });
        }
        return {
            apiVersion: 1,
            id: SETTINGS_ID,
            extension: 'character-editor-assistant',
            title: T('Character Editor Assistant'),
            description: T('AI edits for character cards and lorebooks'),
            icon: 'pen',
            tone: 'card',
            order: 60,
            advanced: true,
            store,
            status: (s) => [s.requestApiPresetName || i18n('(Current API config)'), s.requestLlmPresetName].filter(Boolean).join(' · '),
            groups: [
                {
                    id: 'ai',
                    title: T('Iteration AI'),
                    help: summary,
                    fields: [
                        behaviorSummaryField(),
                        { key: 'requestApiPresetName', type: 'connection-profile', label: T('Iteration AI API preset (Connection profile)'), emptyLabel: T('(Current API config)') },
                        { key: 'requestLlmPresetName', type: 'preset-ref', label: T('Iteration AI prompt preset (params + prompt)'), builtin: 'plugin-only' },
                        {
                            type: 'button',
                            label: T('View built-in plugin-only'),
                            run: () => openBuiltinPresetViewer(BUILTIN_PRESET_REFS.pluginOnly, {
                                deriveMode: 'jailbreak-only',
                                context: getContext(),
                                onCopied: (savedName) => store.set('requestLlmPresetName', savedName),
                            }),
                        },
                        {
                            type: 'button',
                            label: T('Derive from an existing preset'),
                            visibleWhen: hasWorkbench,
                            run: () => openPresetDerivation('jailbreak-only', {
                                referencePreset: BUILTIN_PRESET_REFS.pluginOnly,
                                workbench: getWorkbenchApi(getContext()),
                            }),
                        },
                        { key: 'toolCallRetryMax', type: 'number', label: T('Tool-call retries on invalid/missing tool call (N)'), min: 0 },
                    ],
                },
                {
                    id: 'prompts',
                    title: T('Custom System Prompts (advanced)'),
                    collapsed: true,
                    fields: [
                        { key: 'editorIterationSystemPrompt', type: 'textarea', rows: 8, label: T('Editor iteration prompt') },
                        resetButton('editorIterationSystemPrompt'),
                        { key: 'cardAppStudioSystemPrompt', type: 'textarea', rows: 8, label: T('CardApp Studio prompt') },
                        resetButton('cardAppStudioSystemPrompt'),
                    ],
                },
            ],
            links,
            hooks: {
                aiSlots: [{
                    id: 'cardEditor',
                    label: () => i18n('Character card & lorebook AI edits'),
                    note: () => i18n('Used when AI edits character cards and lorebooks'),
                    connection: { key: 'requestApiPresetName', kind: 'chat' },
                    preset: { key: 'requestLlmPresetName' },
                }],
            },
        };
    }

    function ensureUi() {
        if (typeof document === 'undefined' || !document.querySelector('#extensions_settings2')) return;
        if (mounted && (mounted.mode === 'workbench' || document.getElementById(UI_BLOCK_ID))) {
            mounted.refresh();
            return;
        }
        mounted?.destroy?.();
        mounted = mountExtensionSettings(buildDef(), { host: '#extensions_settings2', id: UI_BLOCK_ID });
    }

    async function refreshUiState() {
        emitter.emit();
    }

    return {
        ensureUi,
        refreshUiState,
    };
}
