// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// CardApp settings declaration (lens-shared/settings-schema, apiVersion 1):
// registered with Workbench, or rendered natively in the Extensions drawer when
// Workbench is unavailable. Exposes the dedicated `card-app-studio` AI slot.

import { normalizeToolCallRetryMax } from '../../lib/iter-tool-calling.js';
import { createBehaviorSummary, summaryModelToLines } from '../../lens-shared/behavior-summary.js';
import { readTaskAiAssignment, writeTaskAiAssignment } from '../../lens-shared/model/task-ai-assignment.js';
import { createEmitter } from '../../lens-shared/settings-schema/core.js';
import { mountExtensionSettings } from '../../lens-shared/settings-schema/index.js';
import { getWorkbenchApi } from '../../lens-shared/workbench-api.js';
import { buildCardAppSummaryModel } from './behavior-summary-model.js';
import {
    LIGHTWEIGHT_DEFAULT_SETTINGS as defaultSettings,
    ensureCardAppSettingsLightweight as ensureCardAppSettings,
} from './settings-defaults.js';
import { i18n as defaultI18n } from './i18n.js';

export const CARD_APP_SETTINGS_ID = 'card-app';
export const CARD_APP_STUDIO_AI_SLOT_ID = 'card-app-studio';
const DEFAULT_UI_BLOCK_ID = 'card_app_settings';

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

export function createCardAppSettingsDef(deps = {}) {
    const getContext = typeof deps.getContext === 'function'
        ? deps.getContext
        : () => (globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null);
    const getSettings = typeof deps.getSettings === 'function'
        ? deps.getSettings
        : () => ensureCardAppSettings(getContext());
    const i18n = typeof deps.i18n === 'function' ? deps.i18n : defaultI18n;
    const emitter = deps.emitter || createEmitter();

    const T = (text) => () => i18n(text);

    const store = Object.freeze({
        get(path) {
            if (path === 'studioApiPresetName') {
                return readTaskAiAssignment(CARD_APP_STUDIO_AI_SLOT_ID, getContext()).connection;
            }
            if (path === 'studioLlmPresetName') {
                return readTaskAiAssignment(CARD_APP_STUDIO_AI_SLOT_ID, getContext()).preset;
            }
            const settings = getSettings();
            if (path === 'toolCallRetryMax') return settings.toolCallRetryMax ?? defaultSettings.toolCallRetryMax;
            if (path === 'autoApprove') return Boolean(settings.autoApprove);
            return settings[path];
        },
        set(path, value) {
            const ctx = getContext();
            if (path === 'studioApiPresetName' || path === 'studioLlmPresetName') {
                const patch = path === 'studioApiPresetName'
                    ? { connection: String(value ?? '').trim() }
                    : { preset: String(value ?? '').trim() };
                writeTaskAiAssignment(CARD_APP_STUDIO_AI_SLOT_ID, patch, ctx);
                if (typeof deps.saveSettingsDebounced === 'function' && deps.saveSettingsDebounced !== ctx?.saveSettingsDebounced) {
                    deps.saveSettingsDebounced();
                }
                emitter.emit();
                return;
            }
            const settings = getSettings();
            if (path === 'cardAppStudioSystemPrompt') {
                settings.cardAppStudioSystemPrompt = String(value ?? '');
            } else if (path === 'toolCallRetryMax') {
                settings.toolCallRetryMax = normalizeToolCallRetryMax(value, 0);
            } else if (path === 'autoApprove') {
                settings.autoApprove = Boolean(value);
            } else {
                return;
            }
            if (typeof deps.saveSettingsDebounced === 'function') {
                deps.saveSettingsDebounced();
            } else {
                ctx?.saveSettingsDebounced?.();
            }
            emitter.emit();
        },
        subscribe(listener) {
            const off = emitter.subscribe(listener);
            const ctx = getContext();
            const evt = ctx?.eventTypes?.SETTINGS_UPDATED;
            if (evt) ctx?.eventSource?.on?.(evt, listener);
            return () => {
                off();
                if (evt) ctx?.eventSource?.removeListener?.(evt, listener);
            };
        },
    });

    const buildSummaryModel = () => buildCardAppSummaryModel({
        toolCallRetryMax: store.get('toolCallRetryMax'),
        autoApprove: store.get('autoApprove'),
        workbenchAvailable: Boolean(getWorkbenchApi(getContext())),
        i18n,
    });
    const summary = () => summaryModelToLines(buildSummaryModel()).join('\n\n');

    function behaviorSummaryField() {
        return {
            type: 'custom',
            mount(host) {
                let boundScope = null;
                const summaryCard = createBehaviorSummary({
                    id: 'card-app-settings-summary',
                    ariaLabel: i18n('CardApp Studio behavior summary'),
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
        const ctx = getContext();
        const charId = ctx?.getExtensionApi?.('card-app')?.getCharId?.();
        if (!charId) {
            globalThis.toastr?.warning?.(i18n('No character selected or character has no avatar.'));
            return;
        }
        ctx?.getExtensionApi?.('workbench')?.collapse?.();
        const { openCardAppStudio: open } = await import('./studio/studio.js');
        await open(charId);
    }

    return {
        apiVersion: 1,
        id: CARD_APP_SETTINGS_ID,
        extension: 'card-app',
        title: T('CardApp'),
        description: T('Custom frontend UI and CardApp Studio for character cards'),
        icon: 'code',
        tone: 'card',
        order: 60,
        advanced: true,
        store,
        status: (s) => {
            const count = s.toolCallRetryMax ?? defaultSettings.toolCallRetryMax;
            return `${count} ${i18n(Number(count) === 1 ? 'retry' : 'retries')}`;
        },
        hooks: {
            aiSlots: [
                {
                    id: CARD_APP_STUDIO_AI_SLOT_ID,
                    label: T('CardApp Studio'),
                    note: T('AI connection and preset used inside CardApp Studio'),
                    connection: { key: 'studioApiPresetName', kind: 'chat' },
                    preset: { key: 'studioLlmPresetName' },
                },
            ],
        },
        groups: [
            {
                id: 'studio',
                title: T('CardApp Studio'),
                help: summary,
                fields: [
                    behaviorSummaryField(),
                    { key: 'autoApprove', type: 'toggle', label: T('Auto-apply file changes') },
                    { key: 'toolCallRetryMax', type: 'number', label: T('Tool-call retries on invalid/missing tool call (N)'), min: 0 },
                ],
            },
            {
                id: 'prompts',
                title: T('Custom System Prompts (advanced)'),
                collapsed: true,
                fields: [
                    { key: 'cardAppStudioSystemPrompt', type: 'textarea', rows: 8, label: T('CardApp Studio prompt') },
                    {
                        type: 'button',
                        label: T('Reset to default'),
                        run: async () => {
                            const { DEFAULT_CARDAPP_STUDIO_SYSTEM_PROMPT } = await import('./defaults.js');
                            store.set('cardAppStudioSystemPrompt', DEFAULT_CARDAPP_STUDIO_SYSTEM_PROMPT);
                        },
                    },
                ],
            },
        ],
        links: [
            { id: 'cardapp-studio', label: T('CardApp Studio'), icon: 'code', run: openCardAppStudio },
        ],
    };
}

export function createCardAppSettingsUi(deps = {}) {
    const uiBlockId = deps.UI_BLOCK_ID || DEFAULT_UI_BLOCK_ID;
    const emitter = createEmitter();
    let mounted = null;

    const def = createCardAppSettingsDef({ ...deps, emitter });

    function ensureUi() {
        if (typeof document === 'undefined' || !document.querySelector('#extensions_settings2')) return;
        if (mounted && (mounted.mode === 'workbench' || document.getElementById(uiBlockId))) {
            mounted.refresh();
            return;
        }
        mounted?.destroy?.();
        mounted = mountExtensionSettings(def, { host: '#extensions_settings2', id: uiBlockId });
    }

    function refreshUiState() {
        emitter.emit();
    }

    function destroy() {
        mounted?.destroy?.();
        mounted = null;
    }

    return {
        def,
        ensureUi,
        refreshUiState,
        destroy,
    };
}
