// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    IMPERSONATE_REPLY_TOOL_NAME,
    DEFAULT_IMPERSONATE_SETTINGS,
    DEFAULT_IMPERSONATION_PROMPT,
    buildImpersonateTaskMessages,
    buildImpersonateTools,
    buildImpersonateTranscript,
    extractImpersonateCandidates,
    flattenImpersonateWorldInfo,
    formatGroupCharactersBlock,
    getEffectiveImpersonationPrompt,
    normalizeImpersonateSettings,
    resolveImpersonateTargets,
    serializeImpersonationPromptOverride,
} from './impersonate-core.js';
import {
    BUILTIN_PRESET_IDS,
    BUILTIN_PRESET_REFS,
    ensureBuiltinPresetLoaded,
    isBuiltinPresetRef,
} from './lib/builtin-presets.js';
import { escapeHtml } from './lib/html-escape.js';
import {
    buildPluginGroupedPresetModel,
    getConnectionProfileNames,
    getOpenAIPresetNames,
} from './lens-shared/preset-selectors.js';
import {
    createVisibilityRefreshController,
    isElementInHiddenContainer,
} from './lens-shared/deferred-ui-refresh.js';
import {
    destroyGroupedPresetSelect,
    enhanceGroupedPresetSelect,
    syncGroupedPresetSelect,
} from './lens-shared/grouped-preset-select.js';
import {
    destroyLukerSelect,
    enhanceLukerSelect,
    isLukerSelectActive,
    syncLukerSelect,
} from './lens-shared/select.js';
import {
    openBuiltinPresetViewer,
    openPresetDerivation,
} from './lens-shared/preset-examples.js';
import { t, translate } from './i18n.js';
import { getWorkbenchApi } from './lens-shared/workbench-api.js';
import { subscribeBindingLifecycle, syncNamedBinding } from './lib/binding-lifecycle.js';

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

function resolveExtractionErrorMessage(code) {
    switch (code) {
        case 'missing_tool_call':
            return translate('Impersonate failed because the model did not call the reply tool. Check that the selected model supports tool calling or enable plain-text function calling in your connection profile.');
        case 'empty_replies':
            return translate('Impersonate returned no usable replies. Try again or adjust your impersonation prompt.');
        default:
            return translate('Impersonate returned no usable replies. Try again or adjust your impersonation prompt.');
    }
}

/**
 * Open the multi-candidate draft picker modal when Impersonate returns 2+ drafts.
 * Automatically closes as cancelled if the active chat changes or `signal` aborts while open.
 * @param {object} params
 * @param {Array<{ label: string, text: string }>} params.candidates
 * @param {boolean} [params.allowSend=true]
 * @param {AbortSignal | null} [params.signal]
 * @param {object | null} [params.eventSource]
 * @param {object | null} [params.eventTypes]
 * @param {() => boolean} [params.isStaleEpoch]
 * @returns {Promise<{ action: 'fill' | 'send', text: string } | { action: 'cancel' }>}
 */
export async function openImpersonateCandidatePicker({
    candidates = [],
    allowSend = true,
    signal = null,
    eventSource = null,
    eventTypes = null,
    isStaleEpoch = () => false,
} = {}) {
    if (!Array.isArray(candidates) || candidates.length === 0 || signal?.aborted || isStaleEpoch()) {
        return { action: 'cancel' };
    }

    const { Popup, POPUP_TYPE, POPUP_RESULT } = await import('./popup.js');
    if (signal?.aborted || isStaleEpoch()) {
        return { action: 'cancel' };
    }

    const container = document.createElement('div');
    container.className = 'impersonate_candidate_picker flex-container flexFlowColumn';

    const fillLabel = escapeHtml(translate('Fill input'));
    const sendLabel = escapeHtml(translate('Fill & send'));
    const cardsHtml = candidates.map((candidate, index) => {
        const labelBadge = candidate.label
            ? `<span class="impersonate_candidate_label">${escapeHtml(candidate.label)}</span>`
            : '';
        const sendButton = allowSend !== false
            ? `<button type="button" class="menu_button menu_button_small impersonate_candidate_send" data-impersonate-action="send" data-candidate-index="${index}">${sendLabel}</button>`
            : '';
        return `
            <article class="impersonate_candidate_card" data-candidate-index="${index}">
                <header class="impersonate_candidate_header">
                    <div class="impersonate_candidate_label_wrap">${labelBadge}</div>
                    <span class="impersonate_candidate_index">#${index + 1}</span>
                </header>
                <div class="impersonate_candidate_text">${escapeHtml(candidate.text)}</div>
                <footer class="impersonate_candidate_actions">
                    <button type="button" class="menu_button menu_button_small impersonate_candidate_fill" data-impersonate-action="fill" data-candidate-index="${index}">${fillLabel}</button>
                    ${sendButton}
                </footer>
            </article>
        `;
    }).join('');

    container.innerHTML = `
        <h3 class="margin0 impersonate_candidate_picker_title">${escapeHtml(translate('Choose an Impersonate draft'))}</h3>
        <div class="impersonate_candidate_list">${cardsHtml}</div>
    `;

    let chosen = null;
    let cancelledExternally = false;
    let popup = null;

    const onExternalCancel = () => {
        if (chosen) return;
        cancelledExternally = true;
        if (popup && typeof popup.complete === 'function') {
            popup.complete(POPUP_RESULT.CANCELLED);
        }
    };

    const chatChangedEvent = eventTypes?.CHAT_CHANGED;
    if (chatChangedEvent && typeof eventSource?.on === 'function') {
        eventSource.on(chatChangedEvent, onExternalCancel);
    }
    if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onExternalCancel, { once: true });
    }

    const cleanupListeners = () => {
        if (chatChangedEvent && typeof eventSource?.removeListener === 'function') {
            eventSource.removeListener(chatChangedEvent, onExternalCancel);
        } else if (chatChangedEvent && typeof eventSource?.off === 'function') {
            eventSource.off(chatChangedEvent, onExternalCancel);
        }
        if (signal && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', onExternalCancel);
        }
    };

    container.addEventListener('click', (event) => {
        const target = event.target instanceof Element
            ? event.target.closest('button[data-impersonate-action]')
            : null;
        if (!target || cancelledExternally || signal?.aborted || isStaleEpoch()) return;
        const action = target.getAttribute('data-impersonate-action');
        const index = Number(target.getAttribute('data-candidate-index'));
        if ((action !== 'fill' && action !== 'send') || !Number.isInteger(index)) return;
        const candidate = candidates[index];
        if (!candidate) return;
        if (action === 'send' && allowSend === false) return;
        chosen = { action, text: candidate.text };
        if (popup && typeof popup.complete === 'function') {
            popup.complete(POPUP_RESULT.AFFIRMATIVE);
        }
    });

    popup = new Popup(container, POPUP_TYPE.TEXT, '', {
        okButton: false,
        cancelButton: translate('Cancel'),
        wide: false,
        wider: true,
        allowVerticalScrolling: true,
        leftAlign: true,
        allowEscapeClose: true,
        onClose: () => {
            cleanupListeners();
        },
    });

    try {
        const popupResult = await popup.show();
        if (cancelledExternally || signal?.aborted || isStaleEpoch() || popupResult !== POPUP_RESULT.AFFIRMATIVE || !chosen) {
            return { action: 'cancel' };
        }
        return chosen;
    } finally {
        cleanupListeners();
    }
}

/**
 * Execute isolated AI Impersonate via Luker's tool-based `generateTask` pipeline.
 * Generation and extraction run strictly inside `runInGenerationLease`, releasing
 * the foreground lock and activity guard before any multi-draft picker modal or
 * Fill & send dispatch runs.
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
    powerUser = null,
    cleanUpMessage,
    getStoppingStrings,
    getTokenCountAsync,
    getTokenCountsAsync = null,
    substituteParams,
    notifyError = () => {},
    setTextareaValue = () => {},
    focusTextarea = () => {},
    emitImpersonateReady = async () => {},
    runInGenerationLease = async (fn) => await fn(),
    canSendImmediately = () => true,
    sendMessage = null,
    pickCandidate = openImpersonateCandidatePicker,
    eventSource = null,
    eventTypes = null,
    fetchImpl = undefined,
} = {}) {
    const isStaleEpoch = () => getChatTransitionEpoch() !== genEpoch;
    const impersonateSettings = normalizeImpersonateSettings(powerUser?.impersonate);

    const connectionProfiles = typeof context?.connectionProfiles?.list === 'function'
        ? context.connectionProfiles.list()
        : [];
    const presetNames = getOpenAIPresetNames(context);

    const target = resolveImpersonateTargets({
        context,
        settings: impersonateSettings,
        mainApi,
        connectionProfiles,
        presetNames,
    });
    if (!target.ok) {
        notifyError(resolveTargetErrorMessage(target));
        return '';
    }

    const leaseRunner = typeof runInGenerationLease === 'function'
        ? runInGenerationLease
        : (async (fn) => await fn());

    const generationOutcome = await leaseRunner(async () => {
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
                return null;
            }
            notifyError(String(error?.message || error));
            return null;
        }

        if (signal?.aborted || isStaleEpoch()) {
            return null;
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
                return null;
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
                return null;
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
            return null;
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

        const taskOptions = {
            taskMessages,
            includeCharacterCard: !isGroupChat,
            worldInfoSource: 'chat',
            worldInfoType: 'impersonate',
            postActivationHook: flattenImpersonateWorldInfo,
            ...(runtimeWorldInfo ? { runtimeWorldInfo } : {}),
            llmPresetName: resolvedPresetRef,
            apiPresetName,
            tools: buildImpersonateTools(),
            toolChoice: 'auto',
            functionCallMode: 'auto',
            functionCallOptions: {
                protocolStyle: 'json_schema',
                requiredFunctionName: IMPERSONATE_REPLY_TOOL_NAME,
            },
            substituteMacros: false,
            abortSignal: signal,
        };

        const clean = (raw) => {
            if (typeof cleanUpMessage !== 'function') {
                return String(raw || '').trim();
            }
            return cleanUpMessage({
                getMessage: String(raw || ''),
                isImpersonate: true,
                isContinue: false,
                displayIncompleteSentences: false,
                stoppingStrings,
            });
        };

        let terminal;
        try {
            terminal = await context.generateTask(taskOptions);
        } catch (error) {
            if (isAbortLikeError(error, signal) || isStaleEpoch()) {
                return null;
            }
            notifyError(String(error?.message || error));
            return null;
        }

        if (signal?.aborted || isStaleEpoch()) {
            return null;
        }

        const extracted = extractImpersonateCandidates(terminal?.toolCalls, { cleanText: clean });
        if (!extracted.ok) {
            notifyError(resolveExtractionErrorMessage(extracted.code));
            return null;
        }

        return { candidates: extracted.candidates };
    });

    if (!generationOutcome || !Array.isArray(generationOutcome.candidates) || generationOutcome.candidates.length === 0) {
        return '';
    }
    if (signal?.aborted || isStaleEpoch()) {
        return '';
    }

    const { candidates } = generationOutcome;
    if (candidates.length === 1) {
        const singleText = candidates[0].text;
        setTextareaValue(singleText);
        await emitImpersonateReady(singleText);
        return singleText;
    }

    const allowSend = typeof canSendImmediately === 'function' ? Boolean(canSendImmediately()) : true;
    const picker = typeof pickCandidate === 'function' ? pickCandidate : openImpersonateCandidatePicker;
    const selection = await picker({
        candidates,
        allowSend,
        signal,
        eventSource,
        eventTypes,
        isStaleEpoch,
    });

    if (signal?.aborted || isStaleEpoch() || !selection || selection.action === 'cancel' || !selection.text) {
        return '';
    }

    setTextareaValue(selection.text);
    await emitImpersonateReady(selection.text);
    if (selection.action === 'send' && allowSend && typeof sendMessage === 'function') {
        await sendMessage();
    } else {
        focusTextarea?.();
    }
    return selection.text;
}

// ---------------------------------------------------------------------------
// Shared Settings UI (User Settings Drawer + Quick Gear Modal)
// ---------------------------------------------------------------------------

const mountedForms = new Set();
let uiInitialized = false;

function buildImpersonateApiSelectModel(context, selectedName) {
    const selected = String(selectedName || '').trim();
    const names = getConnectionProfileNames(context, { sort: true });
    const flatOptions = [
        { value: '', label: translate('(Current API config)') },
        ...names.map(name => ({ value: name, label: name })),
    ];
    if (selected && !names.includes(selected)) {
        flatOptions.push({
            value: selected,
            label: `${selected} ${translate('(missing)')}`,
        });
    }
    return {
        pinned: [],
        ungrouped: flatOptions,
        groups: [],
        flatOptions,
        ancestorGroupIdsByValue: new Map(),
    };
}

function refreshFormDropdowns(form, powerUser) {
    const settings = normalizeImpersonateSettings(powerUser?.impersonate);
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;

    if (form.apiSelect && form.apiSelect !== activeEl && !isLukerSelectActive(form.apiSelect)) {
        syncLukerSelect(form.apiSelect, settings.api_preset);
    }
    if (form.llmSelect && form.llmSelect !== activeEl && !isLukerSelectActive(form.llmSelect)) {
        syncGroupedPresetSelect(form.llmSelect, settings.llm_preset);
    }
}

function syncFormValues(form, context, powerUser, { skipElement = null } = {}) {
    const settings = normalizeImpersonateSettings(powerUser?.impersonate);
    if (form.quickCheckbox && form.quickCheckbox !== skipElement) {
        form.quickCheckbox.checked = Boolean(powerUser?.quick_impersonate);
    }
    refreshFormDropdowns(form, powerUser);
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
            form.refreshController?.destroy();
            mountedForms.delete(form);
            continue;
        }
        if (skipElement) {
            if (form.refreshController && isElementInHiddenContainer(form.visibilityTarget || form.root)) {
                form.refreshController.schedule();
            } else {
                syncFormValues(form, context, powerUser, { skipElement });
            }
            continue;
        }
        if (form.refreshController) {
            form.refreshController.schedule();
        } else {
            syncFormValues(form, context, powerUser);
        }
    }
}

function ensureImpersonateSettingsObject(powerUser) {
    if (!powerUser || typeof powerUser !== 'object') return { ...DEFAULT_IMPERSONATE_SETTINGS };
    powerUser.impersonate = normalizeImpersonateSettings(powerUser.impersonate);
    return powerUser.impersonate;
}

function bindImpersonateForm(form, { getContextFn, powerUser, saveSettingsDebounced }) {
    const context = getContextFn();
    const visibilityTarget = form.visibilityTarget || form.root;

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
        if (typeof HTMLSelectElement !== 'undefined' && form.apiSelect instanceof HTMLSelectElement) {
            enhanceLukerSelect(form.apiSelect, {
                searchable: 'auto',
                syncBackingOptions: true,
                resolveModel: (val) => buildImpersonateApiSelectModel(getContextFn(), val),
                translate,
            });
        }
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
                syncBackingOptions: true,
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

    if (visibilityTarget) {
        form.refreshController = createVisibilityRefreshController({
            getTarget: () => visibilityTarget,
            coalesce: 'microtask',
            onRefresh: () => syncFormValues(form, getContextFn(), powerUser),
        });
    }

    mountedForms.add(form);

    if (visibilityTarget?.isConnected && isElementInHiddenContainer(visibilityTarget)) {
        form.refreshController?.schedule();
    } else {
        syncFormValues(form, context, powerUser);
    }
}

/**
 * Sync User Settings drawer and any open quick-settings modal from `powerUser`.
 * @param {{ context: object, powerUser: object }} params
 */
export function syncImpersonateSettingsUi({ context, powerUser }) {
    syncAllMountedForms(context, powerUser);
}

/**
 * Subscribes impersonate settings to connection-profile and chat-completion
 * preset rename/delete events so stored references never dangle.
 *
 * @param {{ getContextFn?: () => object, context?: object, powerUser: object, saveSettingsDebounced?: () => void, eventSource?: object, eventTypes?: object }} params
 * @returns {() => void}
 */
export function bindImpersonateLifecycleSync({
    getContextFn = null,
    context = null,
    powerUser,
    saveSettingsDebounced = null,
    eventSource = null,
    eventTypes = null,
}) {
    const resolveContext = typeof getContextFn === 'function' ? getContextFn : () => context;
    const commitIfChanged = (mutated) => {
        if (!mutated) return;
        saveSettingsDebounced?.();
        syncAllMountedForms(resolveContext(), powerUser);
    };
    return subscribeBindingLifecycle(eventSource, eventTypes, {
        onChatConnectionRenamed: ({ oldName, newName }) => {
            const target = powerUser?.impersonate;
            commitIfChanged(syncNamedBinding(target, 'api_preset', oldName, newName));
        },
        onPresetRenamed: ({ oldName, newName }) => {
            const target = powerUser?.impersonate;
            commitIfChanged(syncNamedBinding(target, 'llm_preset', oldName, newName));
        },
    });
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
        visibilityTarget: root.querySelector(':scope > .inline-drawer-content') || root,
        quickCheckbox: document.getElementById('quick_impersonate'),
        apiSelect: document.getElementById('impersonate_api_preset'),
        llmSelect: document.getElementById('impersonate_llm_preset'),
        promptTextarea: document.getElementById('impersonate_prompt'),
        restoreButton: document.getElementById('impersonate_prompt_restore'),
        viewBuiltinButton: document.getElementById('impersonate_view_builtin_preset'),
        deriveButton: document.getElementById('impersonate_derive_preset'),
    };
    bindImpersonateForm(form, { getContextFn: resolveContext, powerUser, saveSettingsDebounced });
    bindImpersonateLifecycleSync({
        getContextFn: resolveContext,
        powerUser,
        saveSettingsDebounced,
        eventSource,
        eventTypes,
    });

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
                <label for="impersonate_popup_api_preset"><small>${escapeHtml(translate('Connection profile', 'impersonate_connection_profile'))}</small></label>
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

    const cleanupPopupForm = () => {
        popupForm.refreshController?.destroy();
        destroyLukerSelect(popupForm.apiSelect);
        destroyGroupedPresetSelect(popupForm.llmSelect);
        mountedForms.delete(popupForm);
    };

    const popup = new Popup(container, POPUP_TYPE.TEXT, '', {
        okButton: translate('Close'),
        wide: false,
        allowVerticalScrolling: true,
        leftAlign: true,
        onClosing: () => {
            cleanupPopupForm();
            return true;
        },
    });
    await popup.show();
    cleanupPopupForm();
}

export {
    DEFAULT_IMPERSONATION_PROMPT,
    normalizeImpersonateSettings,
};
