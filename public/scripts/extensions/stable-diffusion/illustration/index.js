import { extension_settings, getContext } from '../../../extensions.js';
import { ensureSwipes, eventSource, event_types, saveSettingsDebounced } from '../../../../script.js';
import { t, translate } from '../../../i18n.js';
import { callGenericPopup, POPUP_TYPE } from '../../../popup.js';
import { migrateIllustrationPromptSettings } from './settings.js';
import { initSettingsUi } from './settings-ui.js';
import { initMenus, setIllustrationEnabled } from './menus.js';
import { GenerationQueue } from './queue.js';
import { createImageService } from './image-service.js';
import { createIllustrationPipeline } from './pipeline.js';
import { initIllustrationActions } from './actions.js';
import { clearSwipeIllustrationRecords, renderFailedIllustrationMarkup } from './records.js';
import { buildIllustrationStripRegexScript } from './message.js';
import { emitMessageChanged } from './message-events.js';
import { createStudioSessionStore } from '../lens/studio-store.js';
import { getSdWorkspace, initSdLens } from '../lens/index.js';
import { openWorkspaceInPopup } from '../../../lens-shared/workspace-popup.js';
import { attachImageActivityDock, getImageActivityStore } from '../activity.js';
import { getWorkbenchApi } from '../../../lens-shared/workbench-api.js';
import { saveSettingsChecked } from '../../../lens-shared/model/patch.js';
import { subscribeBindingLifecycle, syncNamedBinding } from '../../../lib/binding-lifecycle.js';

let activeIllustrationErrorToast = null;
let failedMarkupHookRegistered = false;

function clearIllustrationErrorToast() {
    if (!activeIllustrationErrorToast) {
        return;
    }
    try {
        toastr.clear(activeIllustrationErrorToast);
    } catch (error) {
        console.error('[sd] could not clear image generation error toast', error);
    }
    activeIllustrationErrorToast = null;
}

function notifyIllustrationError(message) {
    if (typeof toastr === 'undefined') {
        return;
    }
    clearIllustrationErrorToast();
    const toast = toastr.error(String(message || ''), t`Image Generation`, {
        timeOut: 0,
        extendedTimeOut: 0,
        closeButton: true,
        tapToDismiss: true,
        progressBar: false,
        onHidden: () => {
            if (activeIllustrationErrorToast === toast) {
                activeIllustrationErrorToast = null;
            }
        },
    });
    if (toast?.length) {
        activeIllustrationErrorToast = toast;
    }
}

export async function initIllustration(bridge) {
    const context = getContext();
    const getLiveSdSettings = () => extension_settings.sd || {};
    const sdSettings = getLiveSdSettings();

    const currentProfileId = String(context.getExtensionApi?.('connection-manager')?.getState?.()?.selectedProfileId || '');
    const currentProfile = (context.connectionProfiles?.list?.() || [])
        .find(profile => String(profile.id || '') === currentProfileId);

    const previousSettings = sdSettings.illustration;
    const { settings: migratedSettings, changed } = migrateIllustrationPromptSettings(previousSettings, {
        llm: {
            apiPresetName: String(currentProfile?.name || ''),
            llmPresetName: '',
        },
        now: 0,
        presetNames: {
            tagStyle: t`Tag style`,
            naturalStyle: t`Natural language style`,
        },
    });
    sdSettings.illustration = migratedSettings;
    if (changed && true) {
        try {
            await saveSettingsChecked(context);
        } catch (error) {
            sdSettings.illustration = previousSettings;
            console.error('[sd] failed to persist migrated illustration prompt settings:', error);
            notifyIllustrationError(String(error?.message || error));
        }
    }

    const getLiveIllustrationSettings = () => {
        const live = extension_settings.sd?.illustration;
        return live && typeof live === 'object' ? live : migratedSettings;
    };
    const settings = new Proxy(migratedSettings, {
        get(_target, prop) {
            const current = getLiveIllustrationSettings();
            return Reflect.get(current, prop, current);
        },
        set(_target, prop, value) {
            const current = getLiveIllustrationSettings();
            return Reflect.set(current, prop, value, current);
        },
        has(_target, prop) {
            return Reflect.has(getLiveIllustrationSettings(), prop);
        },
        deleteProperty(_target, prop) {
            return Reflect.deleteProperty(getLiveIllustrationSettings(), prop);
        },
        ownKeys() {
            return Reflect.ownKeys(getLiveIllustrationSettings());
        },
        getOwnPropertyDescriptor(_target, prop) {
            const current = getLiveIllustrationSettings();
            const desc = Reflect.getOwnPropertyDescriptor(current, prop);
            if (!desc) return undefined;
            return { ...desc, configurable: true };
        },
        defineProperty(_target, prop, descriptor) {
            return Reflect.defineProperty(getLiveIllustrationSettings(), prop, descriptor);
        },
    });

    if (typeof context.updateGlobalState === 'function') {
        try {
            await createStudioSessionStore(context).migrateLegacySettingsSessionsOnce(
                settings,
                () => saveSettingsDebounced(),
            );
        } catch (error) {
            console.error('[sd] failed to migrate legacy studio sessions to GlobalState:', error);
            notifyIllustrationError(String(error?.message || error));
        }
    }

    attachImageActivityDock(getImageActivityStore(), context);

    let regexRegistration = null;
    if (typeof context.regex?.registerRegexProvider === 'function') {
        regexRegistration = context.regex.registerRegexProvider('sd-illustration', () => (
            settings.enabled
                ? [buildIllustrationStripRegexScript({ placement: context.regex?.placement })]
                : []
        ));
    }

    const settingsUi = await initSettingsUi({
        settings,
        saveSettings: () => saveSettingsDebounced(),
        context,
        getCapabilitiesSnapshot: typeof bridge?.getCapabilitiesSnapshot === 'function'
            ? () => bridge.getCapabilitiesSnapshot()
            : null,
        onEnabledChange: enabled => {
            setIllustrationEnabled(enabled);
            regexRegistration?.refresh?.();
        },
        onFunctionToolChanged: typeof bridge?.onFunctionToolChanged === 'function'
            ? () => bridge.onFunctionToolChanged()
            : null,
    });

    const queue = new GenerationQueue({
        maxConcurrent: settings.maxConcurrentGenerations,
        minInterval: settings.minGenerationInterval,
    });
    const imageService = createImageService({
        bridge,
        queue,
        getQueueConfig: () => ({
            maxConcurrent: settings.maxConcurrentGenerations,
            minInterval: settings.minGenerationInterval,
        }),
        context,
    });

    initSdLens({
        getContext: () => context,
        imageService,
        getRunStore: () => getImageActivityStore(),
        comfyBridge: bridge?.comfyBridge || null,
        onPresetsCommitted: () => {
            settingsUi?.refreshPresetOptions?.();
            settingsUi?.refreshConnectionOptions?.();
            settingsUi?.refreshLlmPresetOptions?.();
        },
    });
    let actions = null;
    const beginActivityJob = typeof bridge.beginActivityJob === 'function'
        ? options => {
            clearIllustrationErrorToast();
            return bridge.beginActivityJob(options);
        }
        : null;
    const pipeline = createIllustrationPipeline({
        context,
        imageService,
        settings,
        hooks: {
            toast: (message, type = 'error') => toastr[type]?.(message, t`Image Generation`),
            notifyError: notifyIllustrationError,
            t,
            translate,
            beginActivityJob,
            saveChat: () => context.saveChat(),
            updateMessageBlock: (messageId, message) => context.updateMessageBlock(messageId, message),
            notifyMessageChanged: messageId => emitMessageChanged(context, messageId),
            ensureSwipes,
            getChatId: () => context.chatId,
            getChat: () => context.chat,
            confirmReplace: async () => {
                const result = await callGenericPopup(
                    t`This message already has illustrations. Replace them?`,
                    POPUP_TYPE.CONFIRM,
                );
                return Number(result) === 1;
            },
        },
    });

    eventSource.on(event_types.MESSAGE_RECEIVED, (messageId, type) => {
        void pipeline.handleMessageReceived(messageId, type);
    });

    eventSource.on(event_types.MESSAGE_SWIPED, (messageId, payload) => {
        const id = Number(messageId);
        pipeline.cancelForMessage(id);
        actions?.cancelForMessage(id);
        if (payload?.pendingGeneration) {
            clearSwipeIllustrationRecords(context.chat?.[id]);
        }
    });
    eventSource.on(event_types.MESSAGE_DELETED, chatLength => {
        const length = Number(chatLength);
        pipeline.cancelInvalidJobs(length);
        actions?.cancelFrom(length);
    });
    eventSource.on(event_types.CHAT_CHANGED, () => {
        pipeline.cancelAll();
        actions?.cancelAll();
    });

    const syncIllustrationPresetBindings = (subKey, field, matcher, nextValue) => {
        const presets = Array.isArray(settings?.presets) ? settings.presets : [];
        let mutated = false;
        for (const preset of presets) {
            if (syncNamedBinding(preset?.[subKey], field, matcher, nextValue)) {
                mutated = true;
            }
        }
        return mutated;
    };

    subscribeBindingLifecycle(eventSource, event_types, {
        onChatConnectionRenamed: ({ oldName, newName }) => {
            const m1 = syncIllustrationPresetBindings('llm', 'apiPresetName', oldName, newName);
            const m2 = syncIllustrationPresetBindings('explorationLlm', 'apiPresetName', oldName, newName);
            if (!m1 && !m2) return;
            saveSettingsDebounced();
            settingsUi.refreshFields();
        },
        onChatConnectionDeleted: ({ needles }) => {
            const m1 = syncIllustrationPresetBindings('llm', 'apiPresetName', needles, '');
            const m2 = syncIllustrationPresetBindings('explorationLlm', 'apiPresetName', needles, '');
            if (!m1 && !m2) return;
            saveSettingsDebounced();
            settingsUi.refreshFields();
        },
        onPresetRenamed: ({ oldName, newName }) => {
            const m1 = syncIllustrationPresetBindings('llm', 'llmPresetName', oldName, newName);
            const m2 = syncIllustrationPresetBindings('explorationLlm', 'llmPresetName', oldName, newName);
            if (!m1 && !m2) return;
            saveSettingsDebounced();
            settingsUi.refreshFields();
        },
        onPresetDeleted: ({ name }) => {
            const m1 = syncIllustrationPresetBindings('llm', 'llmPresetName', name, '');
            const m2 = syncIllustrationPresetBindings('explorationLlm', 'llmPresetName', name, '');
            if (!m1 && !m2) return;
            saveSettingsDebounced();
            settingsUi.refreshFields();
        },
    });

    for (const event of [
        event_types.PRESET_CHANGED,
        event_types.PRESET_RENAMED,
        event_types.PRESET_DELETED,
        event_types.PRESET_GROUPS_CHANGED,
        event_types.OAI_PRESET_CHANGED_AFTER,
    ].filter(Boolean)) {
        eventSource.on(event, () => {
            settingsUi.refreshLlmPresetOptions();
        });
    }
    for (const event of [event_types.CONNECTION_PROFILE_CREATED, event_types.CONNECTION_PROFILE_UPDATED, event_types.CONNECTION_PROFILE_DELETED]) {
        eventSource.on(event, () => {
            settingsUi.refreshConnectionOptions();
        });
    }

    const openWorkbenchStudio = () => {
        const liveCtx = getContext() || context;
        const workbench = getWorkbenchApi(liveCtx);
        if (typeof workbench?.open === 'function') {
            void workbench.open({
                ws: 'sd',
                subview: 'studio',
                ...(workbench.getUiMode?.() === 'simple' ? { chrome: 'focused' } : {}),
            });
            return;
        }
        const workspace = getSdWorkspace();
        if (workspace) openWorkspaceInPopup(workspace, { opts: { subview: 'studio' }, title: t`Image Generation` });
    };

    const studioButton = $('#sd_open_workbench_studio');
    studioButton.off('click.sdWorkbench').on('click.sdWorkbench', openWorkbenchStudio);
    if (!getWorkbenchApi(context)) {
        studioButton.find('span').text(translate('Image Studio', 'sd_illustration_open_studio'));
        $('#sd_comfy_iterate_workflow').hide();
    }

    await initMenus({
        settings,
        onGenerateLast: () => { void pipeline.runForLastAssistantMessage(); },
        onGenerateMessage: messageId => { void pipeline.runForMessage({ messageId, source: 'manual' }); },
        onOpenStudio: openWorkbenchStudio,
    });

    actions = initIllustrationActions({
        context,
        pipeline,
        imageService,
        settings,
        ensureSwipes,
        toast: (message, type = 'error') => toastr[type]?.(message, t`Image Generation`),
        notifyError: notifyIllustrationError,
        beginActivityJob,
        t,
    });

    const messageFormatter = context.messageFormatter;
    if (!failedMarkupHookRegistered && typeof messageFormatter?.addHook === 'function') {
        messageFormatter.addHook((mes, ctx) => {
            if (!settings.enabled || ctx.isReasoning || ctx.isUser || ctx.isSystem) {
                return mes;
            }
            const messageId = Number(ctx.messageId);
            if (!Number.isInteger(messageId) || messageId < 0) {
                return mes;
            }
            const message = context.chat?.[messageId];
            if (!message) {
                return mes;
            }
            // Streaming previews receive text that is not yet in the message.
            const sourceText = message.extra?.display_text ?? message.mes;
            if (String(sourceText ?? '') !== mes) {
                return mes;
            }
            return renderFailedIllustrationMarkup(mes, message, { failedLabel: t`Image generation failed` });
        }, {
            stage: messageFormatter.stage.BEFORE_REGEX,
            order: messageFormatter.order.LATE,
        });
        failedMarkupHookRegistered = true;
    }
}
