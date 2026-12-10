// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    DEFAULT_IMPERSONATE_SETTINGS,
    DEFAULT_IMPERSONATION_PROMPT,
    buildImpersonateTaskMessages,
    buildImpersonateTranscript,
    flattenImpersonateWorldInfo,
    formatGroupCharactersBlock,
    getEffectiveImpersonationPrompt,
    normalizeImpersonateSettings,
    resolveImpersonateTargets,
    serializeImpersonationPromptOverride,
    shouldStreamImpersonate,
} from './impersonate-core.js';
import {
    BUILTIN_PRESET_IDS,
    BUILTIN_PRESET_REFS,
    ensureBuiltinPresetLoaded,
    isBuiltinPresetRef,
} from './lib/builtin-presets.js';
import { resolveOpenAiStreamFlag } from './generate-task.js';
import { resolveModelCapabilities as defaultResolveModelCapabilities } from './lib/provider-capabilities.js';
import { escapeHtml } from './lib/html-escape.js';
import {
    buildPluginGroupedPresetModel,
    getOpenAIPresetNames,
    renderConnectionProfileOptions,
    renderPluginOpenAIPresetOptions,
} from './lens-shared/preset-selectors.js';
import {
    destroyGroupedPresetSelect,
    enhanceGroupedPresetSelect,
    isGroupedPresetSelectActive,
    syncGroupedPresetSelect,
} from './lens-shared/grouped-preset-select.js';
import {
    openBuiltinPresetViewer,
    openPresetDerivation,
} from './lens-shared/preset-examples.js';
import { t, translate } from './i18n.js';
import { getWorkbenchApi } from './lens-shared/workbench-api.js';

function isAbortLikeError(error, signal) {
    if (signal?.aborted) return true;
    if (!error) return false;
    return error?.name === 'AbortError'
        || error?.code === 'aborted'
        || String(error?.message || '') === 'Cancelled by stop event';
}

function resolveTargetErrorMessage(resolution) {
    switch (resolution?.code) {
        case 'non_cc_api':
            return translate('Impersonate requires a Chat Completion API. Switch to Chat Completion or select a connection profile in Impersonate settings.');
        case 'missing_api_preset':
            return t`Impersonate connection profile "${resolution.name}" not found. Select another profile in Impersonate settings.`;
        case 'missing_llm_preset':
            return t`Impersonate preset "${resolution.name}" not found. Select another preset in Impersonate settings.`;
        default:
            return translate('Impersonate configuration is invalid.');
    }
}

function getActiveGroupContext(context) {
    if (!context?.groupId || !Array.isArray(context.groups)) {
        return { group: null, activeMemberNames: [] };
    }
    const group = context.groups.find(g => g?.id === context.groupId) || null;
    if (!group || !Array.isArray(group.members)) {
        return { group: null, activeMemberNames: [] };
    }
    const disabled = new Set(Array.isArray(group.disabled_members) ? group.disabled_members : []);
    const characters = Array.isArray(context.characters) ? context.characters : [];
    const byAvatar = new Map(characters.filter(Boolean).map(c => [c.avatar, c]));
    const activeMemberNames = [];
    const seen = new Set();
    for (const avatar of group.members) {
        if (!avatar || disabled.has(avatar) || seen.has(avatar)) continue;
        seen.add(avatar);
        const char = byAvatar.get(avatar);
        const name = String(char?.name || '').trim();
        if (name) activeMemberNames.push(name);
    }
    return { group, activeMemberNames };
}

function resolveEffectiveContextBudget(resolvedPreset, oaiSettings) {
    const maxContext = Number(resolvedPreset?.openai_max_context) > 0
        ? Number(resolvedPreset.openai_max_context)
        : Number(oaiSettings?.openai_max_context) || 0;
    const maxTokens = Number(resolvedPreset?.openai_max_tokens) > 0
        ? Number(resolvedPreset.openai_max_tokens)
        : Number(oaiSettings?.openai_max_tokens) || 0;
    if (maxContext <= 0) return 0;
    return Math.max(0, maxContext - maxTokens);
}

function resolveEffectiveSourceAndModel({ context, apiPresetName, oaiSettings, getChatCompletionModel }) {
    let override = null;
    if (apiPresetName && typeof context?.connectionProfiles?.resolve === 'function') {
        const resolved = context.connectionProfiles.resolve({
            profileName: apiPresetName,
            defaultApi: 'openai',
            defaultSource: String(oaiSettings?.chat_completion_source || ''),
        });
        override = resolved?.apiSettingsOverride && typeof resolved.apiSettingsOverride === 'object'
            ? resolved.apiSettingsOverride
            : null;
    }
    const merged = { ...(oaiSettings || {}), ...(override || {}) };
    const resolvedSource = String(merged.chat_completion_source || '');
    const resolvedModel = typeof getChatCompletionModel === 'function'
        ? String(getChatCompletionModel(merged) || '')
        : String(merged.openai_model || merged.claude_model || merged.google_model || merged.custom_model || '');
    return { resolvedSource, resolvedModel };
}

/**
 * Execute isolated AI Impersonate via Luker's `generateTask` / `generateTaskStream` pipeline.
 * @param {object} params
 * @returns {Promise<string>}
 */
export async function runIsolatedImpersonate({
    context,
    quietPrompt = '',
    signal = undefined,
    genEpoch = 0,
    getChatTransitionEpoch = () => 0,
    mainApi = 'openai',
    oaiSettings = null,
    openAiRuntime = null,
    powerUser = null,
    cleanUpMessage,
    getStoppingStrings,
    getTokenCountAsync,
    getTokenCountsAsync = null,
    substituteParams,
    getChatCompletionModel = null,
    notifyError = () => {},
    setTextareaValue = () => {},
    emitImpersonateReady = async () => {},
    resolveModelCapabilities = defaultResolveModelCapabilities,
    fetchImpl = undefined,
} = {}) {
    const isStaleEpoch = () => getChatTransitionEpoch() !== genEpoch;
    const impersonateSettings = normalizeImpersonateSettings(powerUser?.impersonate);

    const connectionProfiles = typeof context?.connectionProfiles?.list === 'function'
        ? context.connectionProfiles.list()
        : [];
    const presetNames = getOpenAIPresetNames(context);

    const target = resolveImpersonateTargets({
        settings: impersonateSettings,
        mainApi,
        connectionProfiles,
        presetNames,
    });
    if (!target.ok) {
        notifyError(resolveTargetErrorMessage(target));
        return '';
    }

    const { apiPresetName, resolvedPresetRef } = target;
    let resolvedPresetBody = null;
    try {
        if (isBuiltinPresetRef(resolvedPresetRef)) {
            resolvedPresetBody = await ensureBuiltinPresetLoaded(resolvedPresetRef, {
                signal,
                ...(fetchImpl ? { fetchImpl } : {}),
            });
        } else if (resolvedPresetRef) {
            const manager = context?.getPresetManager?.('openai');
            if (typeof manager?.ensurePresetHydrated === 'function') {
                await manager.ensurePresetHydrated(resolvedPresetRef, { signal });
            }
            resolvedPresetBody = manager?.getStoredPreset?.(resolvedPresetRef)
                ?? manager?.getPresetSettings?.(resolvedPresetRef)
                ?? null;
        } else {
            resolvedPresetBody = oaiSettings;
        }
    } catch (error) {
        if (isAbortLikeError(error, signal) || isStaleEpoch()) {
            return '';
        }
        notifyError(String(error?.message || error));
        return '';
    }

    if (signal?.aborted || isStaleEpoch()) {
        return '';
    }

    const name1 = String(context?.name1 || 'User');
    const name2 = String(context?.name2 || '');
    const { group, activeMemberNames } = getActiveGroupContext(context);
    const isGroupChat = Boolean(group);
    const groupSubstitute = (text, _user, charName) => substituteParams(text, {
        skipSideEffects: true,
        name2Override: charName,
    });
    const groupCharactersBlock = isGroupChat
        ? formatGroupCharactersBlock(group, context?.characters || [], { substitute: groupSubstitute })
        : '';

    const rawPersona = String(powerUser?.persona_description || '').trim();
    const userPersona = isGroupChat && rawPersona
        ? substituteParams(rawPersona, {
            skipSideEffects: true,
            ...(!name2 && activeMemberNames.length > 0 ? { name2Override: activeMemberNames.join(', ') } : {}),
        })
        : '';

    const rawSystemPrompt = getEffectiveImpersonationPrompt(impersonateSettings);
    const systemPrompt = substituteParams(rawSystemPrompt, {
        skipSideEffects: true,
        ...(!name2 && activeMemberNames.length > 0 ? { name2Override: activeMemberNames.join(', ') } : {}),
    });

    const direction = String(quietPrompt || '').trim();
    const floorRecords = typeof context?.readPluginFloors === 'function'
        ? context.readPluginFloors({ roles: ['user', 'assistant'] })
        : [];

    let runtimeWorldInfo = null;
    if (typeof context?.resolveWorldInfoForMessages === 'function') {
        runtimeWorldInfo = await context.resolveWorldInfoForMessages([], {
            type: 'impersonate',
            fallbackToCurrentChat: true,
            postActivationHook: flattenImpersonateWorldInfo,
        });
        if (signal?.aborted || isStaleEpoch()) {
            return '';
        }
    }

    const totalBudget = resolveEffectiveContextBudget(resolvedPresetBody, oaiSettings);
    let transcriptBudget = null;
    if (totalBudget > 0 && typeof getTokenCountAsync === 'function') {
        const activeCharacter = !isGroupChat && context?.characterId !== undefined
            ? context?.characters?.[context.characterId]
            : null;
        const worldInfoOverhead = runtimeWorldInfo
            ? [
                ...(Array.isArray(runtimeWorldInfo.worldInfoBeforeEntries) ? runtimeWorldInfo.worldInfoBeforeEntries : []),
                ...(Array.isArray(runtimeWorldInfo.worldInfoAfterEntries) ? runtimeWorldInfo.worldInfoAfterEntries : []),
            ].filter(Boolean).join('\n\n')
            : '';
        const overheadSample = [
            systemPrompt,
            userPersona,
            groupCharactersBlock,
            direction,
            worldInfoOverhead,
            !isGroupChat ? rawPersona : '',
            String(activeCharacter?.description || ''),
            String(activeCharacter?.personality || ''),
            String(activeCharacter?.scenario || ''),
            String(activeCharacter?.mes_example || ''),
        ].filter(Boolean).join('\n\n');
        const overheadTokens = overheadSample ? await getTokenCountAsync(overheadSample) : 0;
        if (signal?.aborted || isStaleEpoch()) {
            return '';
        }
        transcriptBudget = Math.max(0, totalBudget - overheadTokens);
    }

    const transcript = await buildImpersonateTranscript(floorRecords, {
        chat: Array.isArray(context?.chat) ? context.chat : [],
        name1,
        name2: name2 || activeMemberNames[0] || 'Character',
        maxTokens: transcriptBudget,
        countTokens: getTokenCountAsync,
        countTokensBatch: getTokenCountsAsync,
        signal,
    });

    if (signal?.aborted || isStaleEpoch()) {
        return '';
    }

    const taskMessages = buildImpersonateTaskMessages({
        systemPrompt,
        transcript,
        userPersona,
        groupCharactersBlock,
        direction,
        userName: name1,
    });

    const stoppingStrings = typeof getStoppingStrings === 'function'
        ? getStoppingStrings(true, false, 'openai')
        : [];

    const { resolvedSource, resolvedModel } = resolveEffectiveSourceAndModel({
        context,
        apiPresetName,
        oaiSettings,
        getChatCompletionModel,
    });

    const effectiveOpenAiRuntime = openAiRuntime ?? (oaiSettings ? { oai_settings: oaiSettings } : null);
    const streamEnabled = shouldStreamImpersonate({
        resolvedPresetRef,
        openAiRuntime: effectiveOpenAiRuntime,
        resolvedModel,
        resolvedSource,
        resolveOpenAiStreamFlag,
        resolveModelCapabilities,
    }) && typeof context?.generateTaskStream === 'function';

    const taskOptions = {
        taskMessages,
        includeCharacterCard: !isGroupChat,
        worldInfoSource: 'chat',
        worldInfoType: 'impersonate',
        postActivationHook: flattenImpersonateWorldInfo,
        ...(runtimeWorldInfo ? { runtimeWorldInfo } : {}),
        llmPresetName: resolvedPresetRef,
        apiPresetName,
        substituteMacros: false,
        abortSignal: signal,
    };

    const clean = (raw, isFinal) => {
        if (typeof cleanUpMessage !== 'function') {
            return String(raw || '').trim();
        }
        return cleanUpMessage({
            getMessage: String(raw || ''),
            isImpersonate: true,
            isContinue: false,
            displayIncompleteSentences: !isFinal,
            stoppingStrings,
        });
    };

    try {
        let finalText = '';
        if (streamEnabled) {
            const { stream, result } = context.generateTaskStream(taskOptions);
            result?.catch?.(() => {});
            let accumulated = '';
            for await (const chunk of stream) {
                if (signal?.aborted || isStaleEpoch()) {
                    return '';
                }
                if (chunk?.type !== 'text' || typeof chunk.delta !== 'string' || !chunk.delta) {
                    continue;
                }
                accumulated += chunk.delta;
                const progressive = clean(accumulated, false);
                if (!signal?.aborted && !isStaleEpoch()) {
                    setTextareaValue(progressive);
                }
            }
            const terminal = await result;
            if (signal?.aborted || isStaleEpoch()) {
                return '';
            }
            finalText = clean(terminal?.assistantText ?? accumulated, true);
        } else {
            const terminal = await context.generateTask(taskOptions);
            if (signal?.aborted || isStaleEpoch()) {
                return '';
            }
            finalText = clean(terminal?.assistantText ?? '', true);
        }

        if (signal?.aborted || isStaleEpoch()) {
            return '';
        }

        setTextareaValue(finalText);
        await emitImpersonateReady(finalText);
        return finalText;
    } catch (error) {
        if (isAbortLikeError(error, signal) || isStaleEpoch()) {
            return '';
        }
        notifyError(String(error?.message || error));
        return '';
    }
}

// ---------------------------------------------------------------------------
// Shared Settings UI (User Settings Drawer + Quick Gear Modal)
// ---------------------------------------------------------------------------

const mountedForms = new Set();
let uiInitialized = false;

function refreshFormDropdowns(form, context, powerUser) {
    const settings = normalizeImpersonateSettings(powerUser?.impersonate);
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;

    if (form.apiSelect && form.apiSelect !== activeEl) {
        form.apiSelect.innerHTML = renderConnectionProfileOptions(context, settings.api_preset, {
            emptyLabel: translate('(Current API config)'),
            missingLabel: translate('(missing)'),
            sort: true,
        });
        form.apiSelect.value = settings.api_preset;
    }
    if (form.llmSelect && form.llmSelect !== activeEl && !isGroupedPresetSelectActive(form.llmSelect)) {
        form.llmSelect.innerHTML = renderPluginOpenAIPresetOptions(context, settings.llm_preset, {
            mode: 'root',
            defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
            missingLabel: translate('(missing)'),
            translate,
        });
        form.llmSelect.value = settings.llm_preset;
        syncGroupedPresetSelect(form.llmSelect);
    }
}

function syncFormValues(form, context, powerUser, { skipElement = null } = {}) {
    const settings = normalizeImpersonateSettings(powerUser?.impersonate);
    if (form.quickCheckbox && form.quickCheckbox !== skipElement) {
        form.quickCheckbox.checked = Boolean(powerUser?.quick_impersonate);
    }
    refreshFormDropdowns(form, context, powerUser);
    if (form.promptTextarea && form.promptTextarea !== skipElement) {
        form.promptTextarea.value = getEffectiveImpersonationPrompt(settings);
    }
    if (form.deriveButton) {
        const wbAvailable = typeof getWorkbenchApi(context)?.open === 'function';
        form.deriveButton.hidden = !wbAvailable;
        form.deriveButton.disabled = !wbAvailable;
        form.deriveButton.style.display = wbAvailable ? '' : 'none';
    }
}

function syncAllMountedForms(context, powerUser, { skipElement = null } = {}) {
    for (const form of mountedForms) {
        if (form.root && !form.root.isConnected) {
            mountedForms.delete(form);
            continue;
        }
        syncFormValues(form, context, powerUser, { skipElement });
    }
}

function ensureImpersonateSettingsObject(powerUser) {
    if (!powerUser || typeof powerUser !== 'object') return { ...DEFAULT_IMPERSONATE_SETTINGS };
    powerUser.impersonate = normalizeImpersonateSettings(powerUser.impersonate);
    return powerUser.impersonate;
}

function bindImpersonateForm(form, { getContextFn, powerUser, saveSettingsDebounced }) {
    const context = getContextFn();
    syncFormValues(form, context, powerUser);

    if (form.quickCheckbox) {
        form.quickCheckbox.addEventListener('input', () => {
            const checked = Boolean(form.quickCheckbox.checked);
            powerUser.quick_impersonate = checked;
            const quickBtn = typeof document !== 'undefined' ? document.getElementById('mes_impersonate') : null;
            if (quickBtn) {
                quickBtn.style.display = checked ? '' : 'none';
            }
            saveSettingsDebounced();
            syncAllMountedForms(getContextFn(), powerUser, { skipElement: form.quickCheckbox });
        });
    }

    if (form.apiSelect) {
        form.apiSelect.addEventListener('change', () => {
            const target = ensureImpersonateSettingsObject(powerUser);
            target.api_preset = String(form.apiSelect.value || '').trim();
            saveSettingsDebounced();
            syncAllMountedForms(getContextFn(), powerUser, { skipElement: form.apiSelect });
        });
    }

    if (form.llmSelect) {
        if (typeof HTMLSelectElement !== 'undefined' && form.llmSelect instanceof HTMLSelectElement) {
            enhanceGroupedPresetSelect(form.llmSelect, {
                resolveModel: (val) => buildPluginGroupedPresetModel(getContextFn(), null, {
                    selectedName: val,
                    mode: 'root',
                    defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
                    missingLabel: translate('(missing)'),
                    translate,
                }),
                translate,
            });
        }
        form.llmSelect.addEventListener('change', () => {
            const target = ensureImpersonateSettingsObject(powerUser);
            target.llm_preset = String(form.llmSelect.value || '').trim();
            saveSettingsDebounced();
            syncAllMountedForms(getContextFn(), powerUser, { skipElement: form.llmSelect });
        });
    }

    if (form.promptTextarea) {
        form.promptTextarea.addEventListener('input', () => {
            const target = ensureImpersonateSettingsObject(powerUser);
            target.prompt = serializeImpersonationPromptOverride(form.promptTextarea.value);
            saveSettingsDebounced();
            syncAllMountedForms(getContextFn(), powerUser, { skipElement: form.promptTextarea });
        });
    }

    if (form.restoreButton) {
        const restorePrompt = () => {
            const target = ensureImpersonateSettingsObject(powerUser);
            target.prompt = '';
            if (form.promptTextarea) {
                form.promptTextarea.value = DEFAULT_IMPERSONATION_PROMPT;
            }
            saveSettingsDebounced();
            syncAllMountedForms(getContextFn(), powerUser);
        };
        form.restoreButton.addEventListener('click', restorePrompt);
        form.restoreButton.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                restorePrompt();
            }
        });
    }

    if (form.viewBuiltinButton) {
        form.viewBuiltinButton.addEventListener('click', async () => {
            try {
                const liveContext = getContextFn();
                await openBuiltinPresetViewer(BUILTIN_PRESET_REFS.pluginOnly, {
                    deriveMode: 'jailbreak-only',
                    context: liveContext,
                    onCopied: (savedName) => {
                        const target = ensureImpersonateSettingsObject(powerUser);
                        target.llm_preset = String(savedName || '').trim();
                        saveSettingsDebounced();
                        syncAllMountedForms(getContextFn(), powerUser);
                    },
                });
            } catch (err) {
                if (typeof globalThis.toastr !== 'undefined') {
                    globalThis.toastr.error(String(err?.message || err));
                }
            }
        });
    }

    if (form.deriveButton) {
        form.deriveButton.addEventListener('click', async () => {
            try {
                const liveContext = getContextFn();
                const workbench = getWorkbenchApi(liveContext);
                if (typeof workbench?.open !== 'function') return;
                await openPresetDerivation('jailbreak-only', {
                    referencePreset: BUILTIN_PRESET_REFS.pluginOnly,
                    workbench,
                });
            } catch (err) {
                if (typeof globalThis.toastr !== 'undefined') {
                    globalThis.toastr.error(String(err?.message || err));
                }
            }
        });
    }

    mountedForms.add(form);
}

/**
 * Sync User Settings drawer and any open quick-settings modal from `powerUser`.
 * @param {{ context: object, powerUser: object }} params
 */
export function syncImpersonateSettingsUi({ context, powerUser }) {
    syncAllMountedForms(context, powerUser);
}

/**
 * Bind the User Settings collapsible `Impersonate` drawer and subscribe to preset/profile refresh events.
 * @param {{ getContextFn?: () => object, context?: object, powerUser: object, saveSettingsDebounced: () => void, eventSource?: object, eventTypes?: object }} params
 */
export function initImpersonateSettingsUi({
    getContextFn = null,
    context = null,
    powerUser,
    saveSettingsDebounced,
    eventSource = null,
    eventTypes = null,
}) {
    if (uiInitialized || typeof document === 'undefined') {
        return;
    }
    const root = document.getElementById('impersonate_settings_block');
    if (!root) {
        return;
    }
    uiInitialized = true;
    const resolveContext = typeof getContextFn === 'function' ? getContextFn : () => context;

    const form = {
        root,
        quickCheckbox: document.getElementById('quick_impersonate'),
        apiSelect: document.getElementById('impersonate_api_preset'),
        llmSelect: document.getElementById('impersonate_llm_preset'),
        promptTextarea: document.getElementById('impersonate_prompt'),
        restoreButton: document.getElementById('impersonate_prompt_restore'),
        viewBuiltinButton: document.getElementById('impersonate_view_builtin_preset'),
        deriveButton: document.getElementById('impersonate_derive_preset'),
    };
    bindImpersonateForm(form, { getContextFn: resolveContext, powerUser, saveSettingsDebounced });

    const refreshEvents = [
        eventTypes?.APP_READY,
        eventTypes?.CONNECTION_PROFILE_CREATED,
        eventTypes?.CONNECTION_PROFILE_UPDATED,
        eventTypes?.CONNECTION_PROFILE_DELETED,
        eventTypes?.PRESET_CHANGED,
        eventTypes?.PRESET_DELETED,
        eventTypes?.PRESET_RENAMED,
        eventTypes?.PRESET_GROUPS_CHANGED,
        eventTypes?.OAI_PRESET_CHANGED_AFTER,
        eventTypes?.SETTINGS_UPDATED,
    ].filter(Boolean);

    const drawerToggle = root.querySelector('.inline-drawer-toggle');
    if (drawerToggle) {
        drawerToggle.addEventListener('click', () => {
            syncAllMountedForms(resolveContext(), powerUser);
        });
    }

    if (eventSource && typeof eventSource.on === 'function') {
        const onRefresh = () => {
            syncAllMountedForms(resolveContext(), powerUser);
        };
        for (const evt of refreshEvents) {
            eventSource.on(evt, onRefresh);
        }
    }
}

/**
 * Open the quick Impersonate Settings popup modal from the `#options` menu gear button.
 * @param {{ context: object, powerUser: object, saveSettingsDebounced: () => void }} params
 */
export async function openImpersonateSettingsPopup({ context, powerUser, saveSettingsDebounced }) {
    const { Popup, POPUP_TYPE } = await import('./popup.js');
    const container = document.createElement('div');
    container.className = 'impersonate_settings_popup flex-container flexFlowColumn';
    container.innerHTML = `
        <h3 class="margin0">${escapeHtml(translate('Impersonate settings'))}</h3>
        <div class="impersonate_settings_form flex-container flexFlowColumn">
            <label class="checkbox_label" for="impersonate_popup_quick_impersonate" title="${escapeHtml(translate('Show a button in the input area to ask the AI to impersonate your character for a single message'))}">
                <input id="impersonate_popup_quick_impersonate" type="checkbox" />
                <small>${escapeHtml(translate('Quick \'Impersonate\' button'))}</small>
            </label>
            <div class="impersonate_settings_field flex-container flexFlowColumn">
                <label for="impersonate_popup_api_preset"><small>${escapeHtml(translate('Connection profile'))}</small></label>
                <select id="impersonate_popup_api_preset" class="text_pole"></select>
            </div>
            <div class="impersonate_settings_field flex-container flexFlowColumn">
                <label for="impersonate_popup_llm_preset"><small>${escapeHtml(translate('Chat completion preset'))}</small></label>
                <select id="impersonate_popup_llm_preset" class="text_pole"></select>
                <div class="impersonate_settings_actions flex-container">
                    <button type="button" id="impersonate_popup_view_builtin_preset" class="menu_button menu_button_small">${escapeHtml(translate('View built-in plugin-only'))}</button>
                    <button type="button" id="impersonate_popup_derive_preset" class="menu_button menu_button_small">${escapeHtml(translate('Derive from an existing preset'))}</button>
                </div>
            </div>
            <div class="impersonate_settings_field flex-container flexFlowColumn">
                <div class="range-block-title openai_restorable">
                    <label for="impersonate_popup_prompt"><small>${escapeHtml(translate('Impersonation prompt'))}</small></label>
                    <div id="impersonate_popup_prompt_restore" title="${escapeHtml(translate('Restore default prompt'))}" class="right_menu_button" role="button" tabindex="0">
                        <div class="fa-solid fa-clock-rotate-left"></div>
                    </div>
                </div>
                <textarea id="impersonate_popup_prompt" class="text_pole textarea_compact" rows="4"></textarea>
            </div>
        </div>
    `;

    const popupForm = {
        root: container,
        quickCheckbox: container.querySelector('#impersonate_popup_quick_impersonate'),
        apiSelect: container.querySelector('#impersonate_popup_api_preset'),
        llmSelect: container.querySelector('#impersonate_popup_llm_preset'),
        promptTextarea: container.querySelector('#impersonate_popup_prompt'),
        restoreButton: container.querySelector('#impersonate_popup_prompt_restore'),
        viewBuiltinButton: container.querySelector('#impersonate_popup_view_builtin_preset'),
        deriveButton: container.querySelector('#impersonate_popup_derive_preset'),
    };
    const resolveContext = () => globalThis.Luker?.getContext?.() ?? context;
    bindImpersonateForm(popupForm, { getContextFn: resolveContext, powerUser, saveSettingsDebounced });

    const popup = new Popup(container, POPUP_TYPE.TEXT, '', {
        okButton: translate('Close'),
        wide: false,
        allowVerticalScrolling: true,
        leftAlign: true,
        onClosing: () => {
            destroyGroupedPresetSelect(popupForm.llmSelect);
            mountedForms.delete(popupForm);
            return true;
        },
    });
    await popup.show();
    destroyGroupedPresetSelect(popupForm.llmSelect);
    mountedForms.delete(popupForm);
}

export {
    DEFAULT_IMPERSONATION_PROMPT,
    normalizeImpersonateSettings,
};
