import { Fuse, Handlebars } from '../lib.js';

import {
    saveSettingsDebounced,
    flushPendingSettingsSave,
    reconcileServerSettingsDelta,
    setImmersiveMode,
    scrollChatToBottom,
    characters,
    reloadMarkdownProcessor,
    reloadCurrentChat,
    getRequestHeaders,
    substituteParams,
    eventSource,
    event_types,
    getCurrentChatId,
    printCharactersDebounced,
    selectCharacterById,
    setEditedMessageId,
    chat,
    getFirstDisplayedMessageId,
    showMoreMessages,
    saveSettings,
    saveChatConditional,
    setAnimationDuration,
    ANIMATION_DURATION_DEFAULT,
    setActiveGroup,
    setActiveCharacter,
    entitiesFilter,
    doNewChat,
    online_status,
    messageFormatting,
    deleteMessage,
    settingsReady,
    name2,
    this_chid,
    getThumbnailUrl,
} from '../script.js';
import { hasActiveSource, hasKeepAliveHold, subscribeActivityGuard } from './activity-guard.js';
import { createMobileKeepAliveController, selectRandomCharacter } from './lib/mobile-keep-alive-controller.js';
import { accountLocalStorage } from './lens-shared/current-account.js';
import {
    createSettingsPreferenceAppliers,
    getNotificationEnvironment,
    isOnboardingCompleted,
    markOnboardingCompleted,
    normalizeOnboardingCompleted,
    NOTIFICATION_PERMISSION_STORAGE_KEY,
} from './lib/settings-onboarding-state.js';
import { hasNativeBackgroundMarker } from './lib/system-notification.js';
import { getPipViewStatus, updatePipView } from './luker-pip-view.js';
import { installNativeSystemBarsWatchers as createNativeSystemBarsWatchers } from './shell/native-system-bars-watcher.js';
import { DEFAULT_IMPERSONATE_SETTINGS, normalizeImpersonateSettings } from './impersonate-core.js';
import { initImpersonateSettingsUi, syncImpersonateSettingsUi } from './impersonate.js';
import { isMobile, initMovingUI, favsToHotswap, shouldSendOnEnter, autoFitSendTextAreaDebounced } from './RossAscends-mods.js';
import {
    getActiveKeepAliveMode,
    getAvailableWebModes,
    getKeepAlivePlatform,
    hasNativeKeepAliveBridge,
    initKeepAlive,
    isKeepAliveSupported,
    isPipWindowOpen,
    onKeepAliveStateChanged,
    primePipKeepAlive,
    releasePipKeepAlive,
    setAndroidGenerationActive,
    setKeepAliveMode,
    setPipPrimingEnabled,
    updateIOSGenerationStatus,
} from './luker-keep-alive.js';
import { initAppEndpointControls } from './app-endpoint-controls.js';
import { applyComposerDraftLayout, refreshComposerDraftLayout } from './composer-draft-layout.js';
import {
    groups,
    selected_group,
} from './group-chats.js';
import { getActiveCharacterForPersonas, getCharacterDedicatedPersonas } from './lib/active-personas.js';
import {
    instruct_presets,
    loadInstructMode,
    names_behavior_types,
    selectInstructPreset,
    updateBindModelTemplatesState,
} from './instruct-mode.js';

import { getTagsList, tag_import_setting, tag_map, tag_sort_mode, tags } from './tags.js';
import { initTokenizerSelects, isSelectableTokenizer, tokenizers } from './tokenizers.js';
import { BIAS_CACHE } from './logit-bias.js';
import { renderTemplateAsync } from './templates.js';

import { countOccurrences, debounce, delay, download, getFileText, getSanitizedFilename, getStringHash, isFalseBoolean, isOdd, isTrueBoolean, onlyUnique, resetScrollHeight, shuffle, sortMoments, stringToRange, timestampToMoment } from './utils.js';
import { FILTER_TYPES } from './filters.js';
import { PARSER_FLAG, SlashCommandParser } from './slash-commands/SlashCommandParser.js';
import { SlashCommand } from './slash-commands/SlashCommand.js';
import { ARGUMENT_TYPE, SlashCommandArgument, SlashCommandNamedArgument } from './slash-commands/SlashCommandArgument.js';
import { AUTOCOMPLETE_SELECT_KEY, AUTOCOMPLETE_STATE, AUTOCOMPLETE_WIDTH } from './autocomplete/AutoComplete.js';
import { didMobileLayoutWidthChange, isWorldInfoEditorInputFocused } from './browser-fixes.js';
import { SlashCommandEnumValue, enumTypes } from './slash-commands/SlashCommandEnumValue.js';
import { classifyThemeLuminance } from './theme-luminance.js';
import { commonEnumProviders, enumIcons } from './slash-commands/SlashCommandCommonEnumsProvider.js';
import { Popup, POPUP_TYPE, callGenericPopup, fixToastrForDialogs } from './popup.js';
import { createCodeEditor } from './lib/code-editor.js';
import { loadSystemPrompts } from './sysprompt.js';
import { fuzzySearchCategories } from './filters.js';
import { accountStorage } from './util/AccountStorage.js';
import { extractDominantColor, generateThemePalette, deriveBackgroundName } from './util/ThemeGenerator.js';
import { DEFAULT_REASONING_TEMPLATE, loadReasoningTemplates } from './reasoning.js';
import { bindModelTemplates } from './chat-templates.js';
import { extension_prompt_roles, extension_prompt_types, IMAGE_OVERSWIPE, MEDIA_DISPLAY } from './constants.js';
import { setFrontendConsoleDebugLoggingEnabled } from './frontend-log-manager.js';
import { setAndroidDebugRecordingEnabled, isAndroidDebugTrailAvailable, getAndroidDebugRecordingActualState } from './luker-android-debug-trail.js';
import { t, translate } from './i18n.js';
import {
    cleanupDeletedThemePalettePreference,
    getActiveThemePaletteColor,
    getStoredThemePalettePreference,
    initThemePalettes,
    normalizeThemePalettes,
    rebindActiveThemePaletteKey,
    setStoredThemePalettePreference,
    syncThemePalettes,
} from './theme-palettes.js';
import {
    initThemeAppearance,
    rebindActiveThemeAppearanceKey,
    refreshTypographySizeReadout,
    syncThemeAppearance,
} from './theme-appearance.js';
import { initFontLibrary, loadUserFonts } from './font-library.js';
import { openFontManagerPopup } from './font-manager-popup.js';
import {
    CUSTOM_STYLE_ID,
    RETIRED_THEME_PREFERENCE_KEYS,
    THEME_LAYOUT_DEFAULT_KEYS,
    THEME_SKIN_SCALAR_KEYS,
    buildThemeDraftStoragePayload,
    createThemeManager,
    isValidThemeLayoutValue,
    parseThemeDraftStoragePayload,
    reconcileThemeDraft,
    resolveThemeLayoutBase,
    sanitizeImportedTheme,
    stripInternalThemeFieldsClient,
} from './theme-manager.js';
import {
    commitThemeTrashWithErrorReport,
    createThemeLifecycle,
    mountThemeRenameButton,
    syncThemeRenameButtonState,
} from './theme-lifecycle.js';
import { enhanceLukerSelect, refreshOpenLukerSelect, syncLukerSelect, syncLukerSelectsIn } from './lens-shared/select.js';
import { buildBulkDeleteConfirmBody } from './lens-shared/select-actions.js';
import { showUndoToast } from './undo-toast.js';
import { downloadTextFilesAsZip } from './zip-export.js';
import { getBackgroundPath, isCustomBackgroundUrl } from './backgrounds.js';
import { downloadCurrentSelfProfileReport, setSelfProfilerPreference, syncSelfProfilerEnabled } from './self-profiler.js';
import { registerDebugMenuAction, setDebugMenuToggleState } from './debug-export.js';
import { isSummaryResourceEntry, listThemeDirectory, loadNamedDocumentCollection, readNamedDocument, readPresetDocument } from './named-resource-read.js';
import { invalidateThemeResourceReads } from './lib/preset-resource-invalidation.js';
import { invalidateResourceReadsByPrefix } from './resource-read.js';
import { hydrateSummaryTemplateList, trackPresetApplication } from './util/preset-hydration.js';
import { persona_description_positions as _persona_description_positions } from './personas.js';
import { registerCustomCssVisibleCallback, revealUserSettingsControl } from './user-settings-ui.js';

export const toastPositionClasses = [
    'toast-top-left',
    'toast-top-center',
    'toast-top-right',
    'toast-bottom-left',
    'toast-bottom-center',
    'toast-bottom-right',
];

export const MAX_CONTEXT_DEFAULT = 8192;
export const MAX_RESPONSE_DEFAULT = 2048;
const MAX_CONTEXT_UNLOCKED = 512 * 1024;
const MAX_RESPONSE_UNLOCKED = 64 * 1024;
const unlockedMaxContextStep = 512;
const maxContextMin = 512;
const maxContextStep = 64;

const defaultStoryString = '{{#if system}}{{system}}\n{{/if}}{{#if description}}{{description}}\n{{/if}}{{#if personality}}{{char}}\'s personality: {{personality}}\n{{/if}}{{#if scenario}}Scenario: {{scenario}}\n{{/if}}{{#if persona}}{{persona}}\n{{/if}}';
const defaultExampleSeparator = '***';
const defaultChatStart = '***';
const defaultToastPosition = 'toast-top-center';

const avatar_styles = {
    ROUND: 0,
    RECTANGULAR: 1,
    SQUARE: 2,
    ROUNDED: 3,
};

export const chat_styles = {
    DEFAULT: 0,
    BUBBLES: 1,
    DOCUMENT: 2,
};

export const send_on_enter_options = {
    DISABLED: -1,
    AUTO: 0,
    ENABLED: 1,
};

export const persona_description_positions = _persona_description_positions;

const messageNotificationDetailModes = {
    STATUS: 'status',
    CONTENT: 'content',
};

const THEME_COLOR_PICKER_DEFS = Object.freeze([
    Object.freeze({ key: 'main_text_color', selector: '#main-text-color-picker', type: 'main' }),
    Object.freeze({ key: 'italics_text_color', selector: '#italics-color-picker', type: 'italics' }),
    Object.freeze({ key: 'underline_text_color', selector: '#underline-color-picker', type: 'underline' }),
    Object.freeze({ key: 'quote_text_color', selector: '#quote-color-picker', type: 'quote' }),
    Object.freeze({ key: 'blur_tint_color', selector: '#blur-tint-color-picker', type: 'blurTint' }),
    Object.freeze({ key: 'chat_tint_color', selector: '#chat-tint-color-picker', type: 'chatTint' }),
    Object.freeze({ key: 'user_mes_blur_tint_color', selector: '#user-mes-blur-tint-color-picker', type: 'userMesBlurTint' }),
    Object.freeze({ key: 'bot_mes_blur_tint_color', selector: '#bot-mes-blur-tint-color-picker', type: 'botMesBlurTint' }),
    Object.freeze({ key: 'shadow_color', selector: '#shadow-color-picker', type: 'shadow' }),
    Object.freeze({ key: 'border_color', selector: '#border-color-picker', type: 'border' }),
]);

export const power_user = {
    charListGrid: false,
    counting_tokenizer: tokenizers.BEST_MATCH,
    encoding_tokenizer: tokenizers.BEST_MATCH,
    token_padding: 64,
    fast_token_preview: false,
    collapse_newlines: false,
    pin_examples: false,
    strip_examples: false,
    trim_sentences: false,
    always_force_name2: false,
    user_prompt_bias: '',
    show_user_prompt_bias: true,
    auto_continue: {
        enabled: false,
        allow_chat_completions: false,
        target_length: 400,
    },
    markdown_escape_strings: '',
    chat_truncation: 100,
    streaming_fps: 30,
    smooth_streaming: false,
    smooth_streaming_no_think: false,
    smooth_streaming_speed: 50,
    stream_fade_in: false,

    fast_ui_mode: true,
    toastr_position: defaultToastPosition,
    chat_width: 50,
    never_resize_avatars: false,
    show_card_avatar_urls: false,
    play_message_sound: false,
    play_sound_unfocused: true,
    message_complete_notification: false,
    message_complete_notification_detail_mode: messageNotificationDetailModes.CONTENT,
    auto_save_msg_edits: false,
    confirm_message_delete: true,

    sort_field: 'name',
    sort_order: 'asc',
    sort_rule: null,
    font_scale: 1,

    custom_css_enabled: true,

    waifuMode: false,
    movingUI: false,
    movingUIState: {},
    movingUIPreset: '',
    theme: 'Lens',
    theme_overrides: {},

    gestures: true,
    arrow_key_swipes: true,
    auto_swipe: false,
    auto_swipe_minimum_length: 0,
    auto_swipe_blacklist: [],
    auto_swipe_blacklist_threshold: 2,
    auto_scroll_chat_to_bottom: true,
    auto_scroll_to_new_message_top: false,
    auto_fix_generated_markdown: true,
    send_on_enter: send_on_enter_options.AUTO,
    frontend_debug_logging: false,
    android_debug_recording: false,
    self_profiling_enabled: false,
    console_log_prompts: false,
    request_token_probabilities: false,
    show_group_chat_queue: false,
    allow_name1_display: false,
    allow_name2_display: false,
    immersive_mode_last_state: false,
    immersive_mode_keep_top_bar: false,
    expand_composer_on_long_draft: true,
    luker_mobile_keep_alive_android_enabled: false,
    luker_mobile_keep_alive_harmony_enabled: false,
    luker_mobile_keep_alive_ios_enabled: false,
    luker_mobile_keep_alive_web_audio_enabled: false,
    luker_mobile_keep_alive_web_pip_enabled: false,
    luker_open_external_links_in_browser: true,
    luker_onboarding_completed: [],
    hotswap_enabled: true,
    timer_enabled: true,
    timestamps_enabled: true,
    timestamp_model_icon: false,
    mesIDDisplay_enabled: false,
    hideChatAvatars_enabled: false,
    max_context_unlocked: false,
    message_token_count_enabled: false,
    expand_message_actions: false,
    enableZenSliders: false,
    enableLabMode: false,
    prefer_character_prompt: true,
    prefer_character_jailbreak: true,
    quick_continue: false,
    quick_impersonate: false,
    impersonate: { ...DEFAULT_IMPERSONATE_SETTINGS },
    continue_on_send: false,
    trim_spaces: true,
    relaxed_api_urls: false,
    world_import_dialog: true,
    enable_auto_select_input: false,
    enable_md_hotkeys: false,
    tag_import_setting: tag_import_setting.ASK,
    tag_sort_mode: tag_sort_mode.MANUAL,
    disable_group_trimming: false,
    single_line: false,
    preset_groups: {},

    instruct: {
        enabled: false,
        preset: 'Alpaca',
        input_sequence: '### Instruction:',
        input_suffix: '',
        output_sequence: '### Response:',
        output_suffix: '',
        system_sequence: '',
        system_suffix: '',
        last_system_sequence: '',
        first_input_sequence: '',
        first_output_sequence: '',
        last_input_sequence: '',
        last_output_sequence: '',
        story_string_prefix: '',
        story_string_suffix: '',
        stop_sequence: '',
        wrap: true,
        macro: true,
        names_behavior: names_behavior_types.FORCE,
        activation_regex: '',
        bind_to_context: false,
        user_alignment_message: '',
        system_same_as_user: false,
        /** @deprecated Use output_suffix instead */
        separator_sequence: '',
        sequences_as_stop_strings: true,
    },

    context: {
        preset: 'Default',
        story_string: defaultStoryString,
        chat_start: defaultChatStart,
        example_separator: defaultExampleSeparator,
        use_stop_strings: true,
        names_as_stop_strings: true,
        story_string_position: extension_prompt_types.IN_PROMPT,
        story_string_role: extension_prompt_roles.SYSTEM,
        story_string_depth: 1,
    },

    instruct_derived: false,
    context_derived: false,
    context_size_derived: false,
    /** User-defined model identifier / chat template hash to instruct/context template mappings */
    model_templates_mappings: {},
    /** The chat template hash of the currently loaded model, if any; used when deriving mappings */
    chat_template_hash: '',

    sysprompt: {
        enabled: true,
        name: 'Neutral - Chat',
        content: 'Write {{char}}\'s next reply in a fictional chat between {{char}} and {{user}}.',
        post_history: '',
    },

    reasoning: {
        name: DEFAULT_REASONING_TEMPLATE,
        auto_parse: false,
        add_to_prompts: false,
        auto_expand: false,
        show_hidden: false,
        prefix: '<think>',
        suffix: '</think>',
        separator: '\n',
        max_additions: 1,
    },

    personas: {},
    default_persona: null,
    persona_descriptions: {},

    persona_description: '',
    persona_description_position: persona_description_positions.IN_PROMPT,
    persona_description_role: 0,
    persona_description_depth: 2,
    persona_description_lorebook: '',
    persona_show_notifications: true,
    persona_sort_order: 'asc',

    custom_stopping_strings: '',
    custom_stopping_strings_macro: true,
    fuzzy_search: false,
    encode_tags: false,
    experimental_macro_engine: true,
    servers: [],
    bogus_folders: false,
    zoomed_avatar_magnification: false,
    show_tag_filters: false,
    aux_field: 'character_version',
    stscript: {
        matching: 'fuzzy',
        autocomplete: {
            state: AUTOCOMPLETE_STATE.DISABLED,
            autoHide: false,
            style: 'theme',
            font: {
                scale: 0.8,
            },
            width: {
                left: AUTOCOMPLETE_WIDTH.CHAT,
                right: AUTOCOMPLETE_WIDTH.CHAT,
            },
            select: AUTOCOMPLETE_SELECT_KEY.TAB + AUTOCOMPLETE_SELECT_KEY.ENTER,
            /** Whether to show macro autocomplete in all macro-enabled fields (not just expanded editors) */
            showInAllMacroFields: false,
        },
        parser: {
            /**@type {Object.<PARSER_FLAG,boolean>} */
            flags: {},
        },
    },
    restore_user_input: true,
    reduced_motion: false,
    compact_input_area: true,
    show_swipe_num_all_messages: false,
    auto_connect: false,
    auto_load_chat: false,
    forbid_external_media: true,
    message_media_lazy_load: true,
    external_media_allowed_overrides: [],
    external_media_forbidden_overrides: [],
    pin_styles: true,
    click_to_edit: false,
    media_display: MEDIA_DISPLAY.LIST,
    image_overswipe: IMAGE_OVERSWIPE.GENERATE,
};

// Keep the legacy extension API without persisting the ambiguous setting.
Object.defineProperty(power_user, 'tokenizer', {
    configurable: true,
    get() {
        return this.counting_tokenizer;
    },
    set(value) {
        this.counting_tokenizer = value;
    },
});

const THEME_CSS_DRAFT_STORAGE_PREFIX = 'luker_theme_css_draft:';
let accountsEnabledHint = false;
/**
 * @type {{
 *   mode: 'draft' | 'conflict',
 *   themeKey: string,
 *   draftCss: string | undefined,
 *   draftScalars: Record<string, any>,
 *   serverBaseCss: string,
 *   serverBaseScalars: Record<string, any>,
 *   serverBaseHash: string,
 *   serverScalarsBaseHash: string,
 * } | null}
 */
let pendingThemeDraftState = null;
let lastAutoRevealedDraftKey = '';

const themeCssDraftStorage = accountLocalStorage(() => {
    const ctx = globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
    if (ctx?.currentUser?.handle) {
        return ctx;
    }
    if (ctx?.settingsReady || settingsReady) {
        return { settingsReady: true, accountsEnabled: Boolean(ctx?.accountsEnabled ?? accountsEnabledHint) };
    }
    if (!accountsEnabledHint) {
        return { settingsReady: true, accountsEnabled: false };
    }
    return ctx;
});

function readLocalThemeCssDraft(themeKey) {
    if (typeof themeKey !== 'string' || !themeKey) {
        return null;
    }
    const raw = themeCssDraftStorage.getItem(`${THEME_CSS_DRAFT_STORAGE_PREFIX}${themeKey}`);
    return parseThemeDraftStoragePayload(raw);
}

function writeLocalThemeDraft(themeKey, { baseCss, draftCss, baseScalars, draftScalars }) {
    if (typeof themeKey !== 'string' || !themeKey) {
        return;
    }
    const payload = buildThemeDraftStoragePayload({
        baseCss,
        draftCss,
        baseScalars,
        draftScalars,
        hashFn: getStringHash,
    });
    if (!payload) {
        clearLocalThemeCssDraft(themeKey);
        return;
    }
    themeCssDraftStorage.setItem(`${THEME_CSS_DRAFT_STORAGE_PREFIX}${themeKey}`, JSON.stringify(payload));
}

function clearLocalThemeCssDraft(themeKey) {
    if (typeof themeKey !== 'string' || !themeKey) {
        return;
    }
    themeCssDraftStorage.removeItem(`${THEME_CSS_DRAFT_STORAGE_PREFIX}${themeKey}`);
}

function restoreLocalThemeCssDraft(themeKey, savedDraft) {
    if (typeof themeKey !== 'string' || !themeKey) {
        return;
    }
    const parsed = parseThemeDraftStoragePayload(savedDraft);
    if (!parsed) {
        return;
    }
    const payload = {
        ...parsed,
        updatedAt: parsed.updatedAt || Date.now(),
    };
    themeCssDraftStorage.setItem(`${THEME_CSS_DRAFT_STORAGE_PREFIX}${themeKey}`, JSON.stringify(payload));
}

const customCssEditorController = {
    value: '',
    readOnly: false,
    /** @type {any} */
    handle: null,
    /** @type {Promise<any> | null} */
    mountPromise: null,
    /** @type {any} */
    maximizedHandle: null,

    getHost() {
        return typeof document !== 'undefined' ? document.getElementById('customCSS') : null;
    },

    syncHostAttrs() {
        const host = this.getHost();
        if (!host) return;
        const flag = Boolean(this.readOnly);
        host.dataset.readonly = String(flag);
        host.setAttribute('aria-disabled', String(flag));
        host.setAttribute('aria-readonly', String(flag));
        host.classList.toggle('is-readonly', flag);
    },

    ensureMounted() {
        if (this.handle) return Promise.resolve(this.handle);
        if (this.mountPromise) return this.mountPromise;
        const host = this.getHost();
        if (!host) return Promise.resolve(null);
        this.syncHostAttrs();
        this.mountPromise = createCodeEditor(host, {
            value: this.value,
            language: 'css',
            tabSize: 2,
            readOnly: this.readOnly,
            theme: 'auto',
            ariaLabel: t`Custom CSS`,
            onChange: (next) => {
                if (!themeManager.getActiveTheme() || themeManager.isActiveThemeBuiltin()) {
                    return;
                }
                this.value = next;
                power_user.custom_css = next;
            },
        }).then((handle) => {
            if (!handle) {
                this.mountPromise = null;
                return null;
            }
            this.handle = handle;
            handle.setValue(this.value, { resetHistory: true });
            handle.setReadOnly(this.readOnly);
            requestAnimationFrame(() => handle.requestMeasure());
            return handle;
        }).catch((err) => {
            this.mountPromise = null;
            console.error('[power-user] Failed to mount custom CSS CodeMirror editor:', err);
            if (typeof toastr !== 'undefined') {
                toastr.error(String(err?.message || err), t`Custom CSS`);
            }
            return null;
        });
        return this.mountPromise;
    },

    setValue(next, opts = {}) {
        const str = String(next ?? '');
        this.value = str;
        const resetHistory = Boolean(opts?.resetHistory);
        if (this.handle && (resetHistory || this.handle.getValue() !== str)) {
            this.handle.setValue(str, opts);
        }
        if (this.maximizedHandle && (resetHistory || this.maximizedHandle.getValue() !== str)) {
            this.maximizedHandle.setValue(str, opts);
        }
    },

    setReadOnly(flag) {
        this.readOnly = Boolean(flag);
        this.syncHostAttrs();
        this.handle?.setReadOnly(this.readOnly);
        this.maximizedHandle?.setReadOnly(this.readOnly);
    },

    async focus() {
        revealUserSettingsControl('CustomCSS-block', { switchTab: true, scroll: true });
        const handle = await this.ensureMounted();
        handle?.focus();
    },

    onDrawerOpened() {
        if (!this.handle) {
            void this.ensureMounted();
        } else {
            requestAnimationFrame(() => this.handle?.requestMeasure());
        }
    },
};

function openCustomCssMaximizeModal() {
    if (!themeManager.getActiveTheme() || themeManager.isActiveThemeBuiltin()) {
        return;
    }
    const wrapper = document.createElement('div');
    wrapper.className = 'luker_custom_css_modal_editor';
    const controller = new AbortController();
    let modalHandle = null;

    const cleanup = () => {
        controller.abort();
        if (modalHandle) {
            if (customCssEditorController.maximizedHandle === modalHandle) {
                customCssEditorController.maximizedHandle = null;
            }
            modalHandle.destroy();
            modalHandle = null;
        }
    };

    const popup = new Popup(wrapper, POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        onOpen: () => {
            void createCodeEditor(wrapper, {
                value: String(power_user.custom_css ?? ''),
                language: 'css',
                tabSize: 2,
                readOnly: false,
                theme: 'auto',
                ariaLabel: t`Custom CSS`,
                signal: controller.signal,
                onChange: (next) => {
                    if (!themeManager.getActiveTheme() || themeManager.isActiveThemeBuiltin()) {
                        return;
                    }
                    customCssEditorController.value = next;
                    power_user.custom_css = next;
                },
            }).then((handle) => {
                if (!handle || controller.signal.aborted) {
                    handle?.destroy();
                    return;
                }
                modalHandle = handle;
                customCssEditorController.maximizedHandle = handle;
                handle.focus();
            }).catch((err) => {
                if (controller.signal.aborted) return;
                console.error('[power-user] Failed to mount maximized custom CSS CodeMirror editor:', err);
                if (typeof toastr !== 'undefined') {
                    toastr.error(String(err?.message || err), t`Custom CSS`);
                }
            });
        },
        onClose: cleanup,
    });

    void popup.show().finally(cleanup);
}

/**
 * Tells listeners that a theme value was applied: a colour, blur, shadow, avatar style, chat style or Custom CSS.
 * Switching themes applies many values at once, so the event fires once after they settle.
 */
const emitThemeUpdated = debounce(() => eventSource.emit(event_types.THEME_UPDATED));

const themeManager = createThemeManager({
    getThemeOverride: (themeKey) => getThemeOverride(themeKey),
    onLayoutOverrideChanged: (themeKey, patch) => patchThemeOverride(themeKey, patch),
    onCustomCssApplied: (cssText, options = {}) => {
        const next = String(cssText ?? '');
        const enabled = power_user.custom_css_enabled !== false;
        if (!options?.builtinSessionOverlay) {
            customCssEditorController.setValue(next, { resetHistory: Boolean(options?.resetHistory) });
            themeManager.applyCustomStyleTag(enabled ? next : '');
        } else if (!enabled) {
            themeManager.applyCustomStyleTag('');
        }
        refreshComposerDraftLayout();
        syncNativeSystemBarsColor();
        emitThemeUpdated();
    },
    onThemeDraftChanged: ({ themeKey, baseCss, draftCss, baseScalars, draftScalars, isDirty }) => {
        if (!themeKey) {
            return;
        }
        if (isDirty) {
            writeLocalThemeDraft(themeKey, { baseCss, draftCss, baseScalars, draftScalars });
            pendingThemeDraftState = {
                mode: 'draft',
                themeKey,
                draftCss,
                draftScalars: { ...draftScalars },
                serverBaseCss: baseCss,
                serverBaseScalars: { ...baseScalars },
                serverBaseHash: String(getStringHash(baseCss)),
                serverScalarsBaseHash: String(getStringHash(JSON.stringify(baseScalars))),
            };
        } else {
            clearLocalThemeCssDraft(themeKey);
            if (pendingThemeDraftState?.themeKey === themeKey) {
                pendingThemeDraftState = null;
            }
        }
        syncThemeActionControls();
    },
    onPalettesApplied: (themeKey, palettes, themeName) => {
        syncThemePalettes(themeKey, palettes, { legacyThemeName: themeName || themeKey, notify: false });
        refreshComposerDraftLayout();
        syncThemeChromeColors();
    },
    onBuiltinWriteBlocked: (field, themeName) => {
        console.warn(`Ignored write to "${field}" on read-only built-in theme "${themeName}". Create an editable copy first.`);
    },
    onStylesheetLoaded: () => {
        refreshComposerDraftLayout();
        syncThemeChromeColors();
    },
});

themeManager.installPowerUserProxies(power_user);

const themeLifecycle = createThemeLifecycle({
    themeManager,
    powerUser: power_user,
    getRequestHeaders: () => getRequestHeaders(),
    flushPendingSettingsSave: () => flushPendingSettingsSave(),
    reconcileServerSettingsDelta: (operations) => reconcileServerSettingsDelta(operations),
    readCssDraft: (themeKey) => readLocalThemeCssDraft(themeKey),
    writeCssDraft: (themeKey, savedDraft) => restoreLocalThemeCssDraft(themeKey, savedDraft),
    clearCssDraft: (themeKey) => clearLocalThemeCssDraft(themeKey),
    clearPendingCssDraft: (themeKey) => {
        if (pendingThemeDraftState?.themeKey === themeKey) {
            pendingThemeDraftState = null;
        }
    },
    reconcileActiveDraft: () => {
        reconcileActiveThemeDraft();
    },
    readPalettePref: (themeKey) => getStoredThemePalettePreference(themeKey),
    setPalettePref: (themeKey, mode) => setStoredThemePalettePreference(themeKey, mode),
    cleanupPalettePref: (deletedKey, options) => cleanupDeletedThemePalettePreference(deletedKey, options),
    rebindActiveThemeKeys: (nextThemeKey) => {
        rebindActiveThemePaletteKey(nextThemeKey);
        rebindActiveThemeAppearanceKey(nextThemeKey);
        syncLayoutOverrideResetButtons();
    },
    applyTheme: async (name, options) => await applyTheme(name, options),
    resetToNoTheme: async () => {
        themeManager.setActiveTheme(null);
        await themeManager.mountBuiltinStylesheet('');
        applyAllThemeSkinScalarsToDomAndUi();
        applyChatDisplay();
        applyAvatarStyle();
        applyCustomCSS();
        syncThemePalettes('', null, { notify: false });
        syncThemeAppearance('');
        syncLayoutOverrideResetButtons();
        syncThemeChromeColors();
    },
    renderSelect: (selectedName, selectedSource) => {
        renderThemeSelectOptions(selectedName, selectedSource);
    },
    saveSettings: () => {
        saveSettingsDebounced();
    },
});

/**
 * Lists all known built-in and user themes with active state and preference keys.
 * @returns {Array<{ name: string, source: 'user' | 'builtin', builtin: boolean, key: string, active: boolean }>}
 */
export function listThemes() {
    return themeLifecycle.listThemes();
}

/**
 * Returns metadata for the currently active theme, or null if none is active.
 * @returns {{ name: string, source: 'user' | 'builtin', builtin: boolean, key: string, active: true } | null}
 */
export function getActiveTheme() {
    return themeLifecycle.getActiveTheme();
}

/**
 * Deletes a user theme by name and synchronizes caches, drafts, overrides, and UI.
 * Inactive deletions never switch or reapply the active theme.
 * @param {string} name User theme name to delete.
 * @returns {Promise<{ deleted: true, name: string, wasActive: boolean, activeTheme: { name: string, source: 'user' | 'builtin', builtin: boolean, key: string, active: true } | null, fallbackError: Error | null }>}
 */
export async function deleteUserTheme(name) {
    return await themeLifecycle.deleteUserTheme(name);
}

/**
 * Atomically renames a user theme by name and synchronizes caches, overrides, and UI.
 * @param {string} oldName Existing user theme name.
 * @param {string} newName New user theme name.
 */
export async function renameUserTheme(oldName, newName) {
    return await themeLifecycle.renameUserTheme(oldName, newName);
}

/**
 * Deletes one or more user themes atomically via `/api/themes/delete-batch`.
 * @param {string[]} names User theme names to delete.
 * @param {{ undoable?: boolean }} [options]
 */
export async function deleteUserThemes(names, options = {}) {
    return await themeLifecycle.deleteUserThemes(names, options);
}

/**
 * Restores previously deleted user themes from a server trash token.
 * @param {string} tokenId Trash token returned by `deleteUserThemes`.
 * @param {{ deletedNames?: string[], wasActiveName?: string | null, localExtrasByName?: Record<string, { cssDraft?: object | null, palettePref?: string | null }> }} [context]
 */
export async function restoreDeletedThemes(tokenId, context = {}) {
    return await themeLifecycle.restoreDeletedThemes(tokenId, context);
}

/**
 * Applies a theme by name (and optional source) and updates the UI selector.
 * @param {string} name Theme name.
 * @param {{ source?: 'user' | 'builtin', persist?: boolean, forceRefresh?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export async function applyUserTheme(name, { source = undefined, persist = true, forceRefresh = false } = {}) {
    const cleanName = String(name || '').trim();
    if (!cleanName) return false;
    if (persist) {
        return await switchThemeWithRollback(cleanName, { source, updateSelect: true });
    }
    const applied = await applyTheme(cleanName, { source, forceRefresh });
    if (applied) {
        const active = themeManager.getActiveTheme();
        renderThemeSelectOptions(active?.name || cleanName, active?.source ?? source);
    }
    return applied;
}

/**
 * Saves a user theme document and optionally applies it live.
 * @param {string} name User theme name.
 * @param {Record<string, any> | undefined} themeDoc Theme fields.
 * @param {{ apply?: boolean, saveSettings?: boolean }} [options]
 */
export async function saveUserTheme(name, themeDoc = undefined, { apply = false, saveSettings = true } = {}) {
    const cleanName = String(name || '').trim();
    if (!cleanName) {
        throw new Error('Theme name must be a non-empty string.');
    }
    const saved = await saveTheme(cleanName, themeDoc, { saveSettings: apply ? false : saveSettings, source: 'user' });
    if (!saved) return null;
    if (apply) {
        await applyUserTheme(cleanName, { source: 'user', persist: saveSettings, forceRefresh: true });
    } else {
        renderThemeSelectOptions(power_user.theme, themeManager.getActiveTheme()?.source ?? power_user.theme_source);
    }
    return saved;
}

/**
 * Patches an existing user theme document on the server and reapplies if active.
 * @param {string} name User theme name.
 * @param {Record<string, any>} patch Partial theme properties.
 * @param {{ apply?: boolean }} [options]
 */
export async function patchUserTheme(name, patch, { apply = true } = {}) {
    const cleanName = String(name || '').trim();
    if (!cleanName || !patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new Error('Expected theme name and patch object.');
    }
    const response = await fetch('/api/themes/patch', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ name: cleanName, patch, source: 'user' }),
    });
    let payload = null;
    try {
        payload = await response.json();
    } catch {
        payload = null;
    }
    if (!response.ok) {
        const err = new Error(payload?.error || `Failed to patch theme "${cleanName}" (HTTP ${response.status})`);
        err.status = response.status;
        if (payload?.code) err.code = payload.code;
        throw err;
    }
    const updated = payload?.theme && typeof payload.theme === 'object' ? payload.theme : null;
    if (updated) {
        themeManager.registerSavedTheme(updated);
    }
    const active = themeManager.getActiveTheme();
    const isActiveTarget = Boolean(active && !active.builtin && active.name === cleanName);
    if (apply && isActiveTarget) {
        clearLocalThemeCssDraft(themeManager.getThemeKey(cleanName, 'user'));
        await applyTheme(cleanName, { source: 'user', forceRefresh: true });
    }
    renderThemeSelectOptions(power_user.theme, themeManager.getActiveTheme()?.source ?? power_user.theme_source);
    return updated;
}

/**
 * Rehydrates frontend theme directory, cache, dropdown, and active styling after
 * a server-side VFS theme mutation (write/create/delete/rename/activate).
 *
 * @param {{ action?: string, name?: string, newName?: string, source?: string }} [info]
 */
export async function rehydrateThemeFromServer({ action = 'write', name = '', newName = '', source = undefined } = {}) {
    const normalizedAction = String(action || 'write').trim().toLowerCase();
    const targetName = String(name || '').trim();
    const renamedTo = String(newName || '').trim();

    invalidateThemeResourceReads();
    const dir = await listThemeDirectory();
    themeManager.hydrateFromSettingsData({ theme_directory: dir });

    if (normalizedAction === 'delete' && targetName) {
        themeManager.removeDeletedTheme(targetName, 'user');
    } else if (normalizedAction === 'rename' && targetName) {
        themeManager.removeDeletedTheme(targetName, 'user');
    }

    const activeBefore = themeManager.getActiveTheme();
    const desiredName = String(
        normalizedAction === 'activate' && targetName
            ? targetName
            : (normalizedAction === 'rename' && activeBefore && !activeBefore.builtin && activeBefore.name === targetName && renamedTo
                ? renamedTo
                : (power_user.theme || activeBefore?.name || '')),
    ).trim();
    const desiredSource = normalizedAction === 'activate' && (source === 'user' || source === 'builtin')
        ? source
        : (power_user.theme_source === 'user' || power_user.theme_source === 'builtin'
            ? power_user.theme_source
            : undefined);

    const activeAffected = Boolean(
        normalizedAction === 'activate'
        || !activeBefore
        || (desiredName && desiredName !== activeBefore.name)
        || (desiredSource && desiredSource !== activeBefore.source)
        || (targetName && activeBefore.name === targetName && activeBefore.source === (source || 'user'))
        || (renamedTo && activeBefore.name === renamedTo && !activeBefore.builtin),
    );

    if (activeAffected && desiredName) {
        const key = themeManager.getThemeKey(desiredName, desiredSource);
        if (key) {
            clearLocalThemeCssDraft(key);
        }
        await applyTheme(desiredName, { source: desiredSource, forceRefresh: true });
    }

    const activeAfter = themeManager.getActiveTheme();
    renderThemeSelectOptions(
        activeAfter?.name || power_user.theme,
        activeAfter?.source ?? power_user.theme_source,
    );
}

export async function rehydrateMovingUiFromServer() {
    invalidateResourceReadsByPrefix('/api/moving-ui');
    const freshPresets = await loadNamedDocumentCollection('movingUI');
    if (Array.isArray(freshPresets)) {
        movingUIPresets = freshPresets;
    }
    const select = document.getElementById('movingUIPresets');
    if (select) {
        const $select = $(select);
        $select.find('option:not([value="Default"])').remove();
        for (const movingUIPreset of movingUIPresets) {
            if (!movingUIPreset?.name || movingUIPreset.name === 'Default') continue;
            const option = document.createElement('option');
            option.value = movingUIPreset.name;
            option.innerText = movingUIPreset.name;
            option.selected = movingUIPreset.name == power_user.movingUIPreset;
            $select.append(option);
        }
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (select));
    }
    loadMovingUIState();
}

/**
 * Reapplies visual/UI side effects after `/settings/power_user.json` is mutated
 * via server-side VFS delta.
 *
 * @param {Array<{ path?: string }>} [operations]
 */
export async function rehydratePowerUserFromSettingsDelta(operations = []) {
    const ops = Array.isArray(operations) ? operations : [];
    const touchedThemePointer = ops.some((op) => {
        const p = String(op?.path || '');
        return p === '/power_user' || p === '/power_user/theme' || p === '/power_user/theme_source';
    });
    if (touchedThemePointer && power_user.theme) {
        const source = power_user.theme_source === 'user' || power_user.theme_source === 'builtin'
            ? power_user.theme_source
            : undefined;
        await applyTheme(power_user.theme, { source, forceRefresh: true });
        renderThemeSelectOptions(power_user.theme, themeManager.getActiveTheme()?.source ?? source);
    }
    applyPowerUserSettings();
}

function getActiveThemeKey() {
    return themeManager.getActiveThemeKey() || power_user.theme || '';
}

function syncThemeSourceSetting(name, source) {
    if (name && (source === 'user' || source === 'builtin') && themeManager.hasNameCollision(name)) {
        power_user.theme_source = source;
    } else {
        delete power_user.theme_source;
    }
}

function isPlainThemeOverrideObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeThemeOverridesMap(raw) {
    if (!isPlainThemeOverrideObject(raw)) {
        return {};
    }
    /** @type {Record<string, Record<string, any>>} */
    const normalized = {};
    for (const [key, entry] of Object.entries(raw)) {
        if (typeof key === 'string' && key && isPlainThemeOverrideObject(entry) && Object.keys(entry).length > 0) {
            normalized[key] = entry;
        }
    }
    return normalized;
}

function getThemeOverride(themeKey) {
    if (typeof themeKey !== 'string' || !themeKey) {
        return null;
    }
    const map = power_user.theme_overrides;
    if (!isPlainThemeOverrideObject(map)) {
        return null;
    }
    const entry = map[themeKey];
    return isPlainThemeOverrideObject(entry) ? entry : null;
}

function patchThemeOverride(themeKey, patch) {
    if (typeof themeKey !== 'string' || !themeKey || !isPlainThemeOverrideObject(patch)) {
        return;
    }
    if (!isPlainThemeOverrideObject(power_user.theme_overrides)) {
        power_user.theme_overrides = {};
    }
    const prevEntry = isPlainThemeOverrideObject(power_user.theme_overrides[themeKey])
        ? power_user.theme_overrides[themeKey]
        : null;
    const nextEntry = prevEntry ? { ...prevEntry } : {};
    for (const [key, value] of Object.entries(patch)) {
        if (value === undefined || value === null || (isPlainThemeOverrideObject(value) && Object.keys(value).length === 0)) {
            delete nextEntry[key];
        } else {
            nextEntry[key] = value;
        }
    }
    const nextValue = Object.keys(nextEntry).length > 0 ? nextEntry : null;
    if (JSON.stringify(prevEntry) === JSON.stringify(nextValue)) {
        return;
    }
    if (nextValue) {
        power_user.theme_overrides[themeKey] = nextValue;
    } else {
        delete power_user.theme_overrides[themeKey];
    }
    saveSettingsDebounced();
}

function isThemeSkinEditable() {
    return Boolean(themeManager.getActiveTheme()) && !themeManager.isActiveThemeBuiltin();
}

function syncLayoutOverrideResetButtons() {
    if (typeof document === 'undefined') {
        return;
    }
    const activeTheme = themeManager.getActiveTheme();
    const activeThemeKey = getActiveThemeKey();
    const override = activeThemeKey ? getThemeOverride(activeThemeKey) : null;
    for (const key of THEME_LAYOUT_DEFAULT_KEYS) {
        const btn = document.getElementById(`${key}_reset_btn`);
        if (!btn) {
            continue;
        }
        const hasExplicitOverride = Boolean(
            activeTheme
            && isPlainThemeOverrideObject(override)
            && Object.prototype.hasOwnProperty.call(override, key)
            && isValidThemeLayoutValue(key, Number(override[key]))
            && Number(override[key]) !== resolveThemeLayoutBase(key, activeTheme),
        );
        btn.hidden = !hasExplicitOverride;
    }
}

function resetThemeLayoutOverride(key) {
    const activeThemeKey = getActiveThemeKey();
    if (!activeThemeKey) {
        return;
    }
    patchThemeOverride(activeThemeKey, { [key]: null });
    if (key === 'chat_display') {
        applyChatDisplay();
    } else if (key === 'avatar_style') {
        applyAvatarStyle();
    }
}

function renderCustomCssDraftNotice() {
    if (typeof document === 'undefined') {
        return;
    }
    const notice = document.getElementById('customCSS_draft_notice');
    if (!notice) {
        return;
    }
    const textEl = document.getElementById('customCSS_draft_notice_text');
    const primaryBtn = document.getElementById('customCSS_draft_primary_btn');
    const secondaryBtn = document.getElementById('customCSS_draft_secondary_btn');
    const activeThemeKey = getActiveThemeKey();
    const shouldShow = Boolean(
        pendingThemeDraftState
        && !themeManager.isActiveThemeBuiltin()
        && activeThemeKey
        && pendingThemeDraftState.themeKey === activeThemeKey,
    );
    if (!shouldShow) {
        notice.classList.add('displayNone');
        delete notice.dataset.state;
        lastAutoRevealedDraftKey = '';
        return;
    }
    const revealSignature = `${activeThemeKey}::${pendingThemeDraftState.mode}`;
    notice.dataset.state = pendingThemeDraftState.mode;
    if (pendingThemeDraftState.mode === 'conflict') {
        if (textEl) {
            textEl.textContent = t`This theme was updated on another device, and an older local draft was found.`;
        }
        if (primaryBtn) {
            primaryBtn.textContent = t`Keep remote version`;
        }
        if (secondaryBtn) {
            secondaryBtn.textContent = t`Load local draft`;
        }
    } else {
        if (textEl) {
            textEl.textContent = t`You have unsaved style changes for this theme.`;
        }
        if (primaryBtn) {
            primaryBtn.textContent = t`Save update`;
        }
        if (secondaryBtn) {
            secondaryBtn.textContent = t`Discard draft`;
        }
    }
    notice.classList.remove('displayNone');
    if (lastAutoRevealedDraftKey !== revealSignature) {
        lastAutoRevealedDraftKey = revealSignature;
        revealUserSettingsControl('customCSS_draft_notice', { switchTab: false, scroll: false });
    }
}

function reconcileActiveThemeDraft() {
    pendingThemeDraftState = null;
    lastAutoRevealedDraftKey = '';
    const activeTheme = themeManager.getActiveTheme();
    if (!activeTheme || themeManager.isActiveThemeBuiltin()) {
        renderCustomCssDraftNotice();
        return;
    }
    const themeKey = getActiveThemeKey();
    const serverCss = themeManager.getActiveThemeBaseCss();
    const serverScalars = themeManager.getActiveThemeBaseScalars();
    const savedDraft = readLocalThemeCssDraft(themeKey);
    const result = reconcileThemeDraft({
        savedDraft,
        serverCss,
        serverScalars,
        hashFn: getStringHash,
    });
    if (result.status === 'clear') {
        clearLocalThemeCssDraft(themeKey);
    } else if (result.status === 'draft') {
        themeManager.setThemeDraft({
            css: result.draftCss,
            scalars: result.draftScalars,
        }, { notify: false });
        pendingThemeDraftState = {
            mode: 'draft',
            themeKey,
            draftCss: result.draftCss,
            draftScalars: { ...(result.draftScalars || {}) },
            serverBaseCss: serverCss,
            serverBaseScalars: { ...serverScalars },
            serverBaseHash: result.baseHash || String(getStringHash(serverCss)),
            serverScalarsBaseHash: result.scalarsBaseHash || String(getStringHash(JSON.stringify(serverScalars))),
        };
    } else if (result.status === 'conflict') {
        pendingThemeDraftState = {
            mode: 'conflict',
            themeKey,
            draftCss: result.draftCss,
            draftScalars: { ...(result.draftScalars || {}) },
            serverBaseCss: serverCss,
            serverBaseScalars: { ...serverScalars },
            serverBaseHash: result.baseHash || String(getStringHash(serverCss)),
            serverScalarsBaseHash: result.scalarsBaseHash || String(getStringHash(JSON.stringify(serverScalars))),
        };
    }
    renderCustomCssDraftNotice();
}

function discardActiveThemeDraft() {
    const themeKey = getActiveThemeKey();
    if (themeKey) {
        clearLocalThemeCssDraft(themeKey);
    }
    pendingThemeDraftState = null;
    themeManager.discardThemeDraft();
    applyAllThemeSkinScalarsToDomAndUi();
    syncThemeActionControls();
}

let movingUIPresets = [];
/** @type {ContextSettings[]} */
export let context_presets = [];

const storage_keys = {
    storyStringValidationCache: 'StoryStringValidationCache',
};

const contextControls = [
    // Power user context scoped settings
    { id: 'context_story_string', property: 'story_string', isCheckbox: false, isGlobalSetting: false },
    { id: 'context_example_separator', property: 'example_separator', isCheckbox: false, isGlobalSetting: false },
    { id: 'context_chat_start', property: 'chat_start', isCheckbox: false, isGlobalSetting: false },
    { id: 'context_use_stop_strings', property: 'use_stop_strings', isCheckbox: true, isGlobalSetting: false, defaultValue: false },
    { id: 'context_names_as_stop_strings', property: 'names_as_stop_strings', isCheckbox: true, isGlobalSetting: false, defaultValue: true },
    { id: 'context_story_string_position', property: 'story_string_position', isCheckbox: false, isGlobalSetting: false, defaultValue: extension_prompt_types.IN_PROMPT },
    { id: 'context_story_string_depth', property: 'story_string_depth', isCheckbox: false, isGlobalSetting: false, defaultValue: 1 },
    { id: 'context_story_string_role', property: 'story_string_role', isCheckbox: false, isGlobalSetting: false, defaultValue: extension_prompt_roles.SYSTEM },

    // Existing power user settings
    { id: 'always-force-name2-checkbox', property: 'always_force_name2', isCheckbox: true, isGlobalSetting: true, defaultValue: true },
    { id: 'trim_sentences_checkbox', property: 'trim_sentences', isCheckbox: true, isGlobalSetting: true, defaultValue: false },
    { id: 'single_line', property: 'single_line', isCheckbox: true, isGlobalSetting: true, defaultValue: false },
];

let browser_has_focus = true;
let messageGenerationInProgress = false;
let messageProgressSpeakerHint = '';
const debug_functions = [];

const setHotswapsDebounced = debounce(favsToHotswap);

/**
 * Plays the message sound if enabled in power user settings.
 * Passes through the `force` parameter to override settings.
 * @param {object} [param] Arguments object.
 * @param {boolean} [param.force] Whether to force play the sound.
 * @returns {void}
 */
export function playMessageSound({ force } = {}) {
    if (!power_user.play_message_sound && !force) {
        return;
    }

    const inForeground = browser_has_focus && document.visibilityState === 'visible' && !hasNativeBackgroundMarker(document);
    if (power_user.play_sound_unfocused && inForeground && !force) {
        return;
    }

    const audio = document.getElementById('audio_message_sound');
    if (audio instanceof HTMLAudioElement) {
        audio.volume = 0.8;
        audio.pause();
        audio.currentTime = 0;
        audio.play();
    }
}

function canUseBrowserNotifications() {
    return typeof window !== 'undefined' && typeof window.Notification === 'function';
}

function canUseAndroidBridgeNotifications() {
    return typeof window !== 'undefined'
        && typeof window.LukerAndroid === 'object'
        && window.LukerAndroid !== null
        && typeof window.LukerAndroid.notifyMessageFinished === 'function';
}

function canUseIOSBridgeNotifications() {
    return typeof window !== 'undefined'
        && typeof window.LukerIOS === 'object'
        && window.LukerIOS !== null
        && typeof window.LukerIOS.notifyMessageFinished === 'function';
}

function canUseHarmonyBridgeNotifications() {
    return typeof window !== 'undefined'
        && typeof window.LukerHarmony === 'object'
        && window.LukerHarmony !== null
        && typeof window.LukerHarmony.notifyMessageFinished === 'function';
}

function notifyNativeMessageFinished(title, body) {
    if (canUseIOSBridgeNotifications()) {
        try {
            window.LukerIOS.notifyMessageFinished(title, body);
        } catch (error) {
            console.warn('Failed to show iOS notification via bridge', error);
        }
        return true;
    }
    if (canUseAndroidBridgeNotifications()) {
        try {
            window.LukerAndroid.notifyMessageFinished(title, body);
        } catch (error) {
            console.warn('Failed to show Android notification via bridge', error);
        }
        return true;
    }
    if (canUseHarmonyBridgeNotifications()) {
        try {
            window.LukerHarmony.notifyMessageFinished(title, body);
        } catch (error) {
            console.warn('Failed to show HarmonyOS notification via bridge', error);
        }
        return true;
    }
    if (typeof window !== 'undefined' && typeof window.LukerHarmony === 'object' && window.LukerHarmony !== null) {
        return true;
    }
    return false;
}

function canUseAndroidBridgeProgressNotifications() {
    return typeof window !== 'undefined'
        && typeof window.LukerAndroid === 'object'
        && window.LukerAndroid !== null
        && typeof window.LukerAndroid.notifyMessageProgress === 'function'
        && typeof window.LukerAndroid.clearMessageProgressNotification === 'function';
}

function getEffectiveThemeColor() {
    return getActiveThemePaletteColor() || power_user.blur_tint_color;
}

function syncMetaThemeColor() {
    if (typeof document === 'undefined') {
        return;
    }
    const color = getEffectiveThemeColor();
    if (!color) {
        return;
    }
    const metaThemeColor = document.querySelector('meta[name=theme-color]');
    if (metaThemeColor) {
        metaThemeColor.setAttribute('content', color);
    }
}

function canUseAndroidSystemBarsColorBridge() {
    return typeof window !== 'undefined'
        && typeof window.LukerAndroid === 'object'
        && window.LukerAndroid !== null
        && typeof window.LukerAndroid.setSystemBarsColor === 'function';
}

function canUseIosSystemBarsColorBridge() {
    return typeof window !== 'undefined'
        && typeof window.LukerIOS === 'object'
        && window.LukerIOS !== null
        && typeof window.LukerIOS.setSystemBarsColor === 'function';
}

function canUseHarmonySystemBarsColorBridge() {
    return typeof window !== 'undefined'
        && typeof window.LukerHarmony === 'object'
        && window.LukerHarmony !== null
        && (typeof window.LukerHarmony.setSystemBarsColor === 'function'
            || typeof window.LukerHarmony.setPageBackgroundColor === 'function');
}

function canUseNativeSystemBarsColorBridge() {
    return canUseIosSystemBarsColorBridge()
        || canUseAndroidSystemBarsColorBridge()
        || canUseHarmonySystemBarsColorBridge();
}

function clampUnitChannel(value) {
    // CSS normalized sRGB/alpha channel range is [0, 1]
    return Math.min(1, Math.max(0, value));
}

function parseRgbaCssColor(cssColor) {
    const text = String(cssColor || '').trim();
    const match = text.match(/^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i);
    if (match) {
        return {
            r: Number(match[1]),
            g: Number(match[2]),
            b: Number(match[3]),
            a: match[4] === undefined ? 1 : Number(match[4]),
        };
    }
    const srgbMatch = text.match(/^color\(\s*srgb\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)(?:\s*\/\s*([0-9.eE+-]+%?))?\s*\)$/i);
    if (srgbMatch) {
        const alphaRaw = srgbMatch[4];
        const a = alphaRaw === undefined
            ? 1
            : (alphaRaw.endsWith('%') ? Number(alphaRaw.slice(0, -1)) / 100 : Number(alphaRaw));
        return {
            r: clampUnitChannel(Number(srgbMatch[1])) * 255,
            g: clampUnitChannel(Number(srgbMatch[2])) * 255,
            b: clampUnitChannel(Number(srgbMatch[3])) * 255,
            a: clampUnitChannel(a),
        };
    }
    return null;
}

function isSendFormDockedToBottom() {
    const sendForm = document.querySelector('#send_form');
    if (!sendForm) {
        return false;
    }
    const sendCs = getComputedStyle(sendForm);
    if (sendCs.display === 'none' || sendCs.visibility === 'hidden') {
        return false;
    }
    if ((parseFloat(sendCs.marginBottom) || 0) > 1) {
        return false;
    }
    const formSheld = sendForm.closest('#form_sheld') || sendForm.parentElement;
    if (formSheld) {
        const parentCs = getComputedStyle(formSheld);
        if ((parseFloat(parentCs.paddingBottom) || 0) > 1) {
            return false;
        }
    }
    return true;
}

function resolveCssColorForNative(value) {
    if (!document.body) {
        return String(value || '');
    }
    const probe = document.createElement('span');
    probe.style.color = value;
    probe.style.display = 'none';
    document.body.appendChild(probe);
    const resolved = getComputedStyle(probe).color;
    probe.remove();
    return resolved;
}

function sampleCompositeBarColor(selectors, fallbackCssColor) {
    const layers = [];
    for (const selector of selectors) {
        const el = typeof selector === 'string' ? document.querySelector(selector) : selector;
        if (!el) {
            continue;
        }
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') {
            continue;
        }
        const parsed = parseRgbaCssColor(cs.backgroundColor);
        if (!parsed || parsed.a <= 0) {
            continue;
        }
        layers.push(parsed);
    }
    if (layers.length === 0) {
        if (!fallbackCssColor) {
            return null;
        }
        const resolved = resolveCssColorForNative(fallbackCssColor);
        const parsed = parseRgbaCssColor(resolved);
        return parsed
            ? `rgb(${Math.round(parsed.r)}, ${Math.round(parsed.g)}, ${Math.round(parsed.b)})`
            : (resolved || null);
    }
    let acc = null;
    let startIndex = 0;
    if (layers[0].a < 1 && fallbackCssColor) {
        const resolvedFallback = resolveCssColorForNative(fallbackCssColor);
        const parsedFallback = parseRgbaCssColor(resolvedFallback);
        if (parsedFallback) {
            acc = { r: parsedFallback.r, g: parsedFallback.g, b: parsedFallback.b };
        }
    }
    if (!acc) {
        acc = { r: layers[0].r, g: layers[0].g, b: layers[0].b };
        startIndex = 1;
    }
    for (let i = startIndex; i < layers.length; i++) {
        const layer = layers[i];
        const a = Math.min(1, Math.max(0, layer.a));
        acc = {
            r: layer.r * a + acc.r * (1 - a),
            g: layer.g * a + acc.g * (1 - a),
            b: layer.b * a + acc.b * (1 - a),
        };
    }
    return `rgb(${Math.round(acc.r)}, ${Math.round(acc.g)}, ${Math.round(acc.b)})`;
}

const pendingNativeBarSyncStyleLinks = new WeakSet();
const observedNativeBarSyncStyles = new WeakSet();
let nativeSystemBarsWatcher = null;

function styleElementHasImportRule(style) {
    try {
        const rules = style?.sheet?.cssRules;
        if (rules) {
            const importRuleType = typeof CSSRule !== 'undefined' ? CSSRule.IMPORT_RULE : 3;
            const charsetRuleType = typeof CSSRule !== 'undefined' ? CSSRule.CHARSET_RULE : 2;
            for (const rule of rules) {
                if (rule.type === importRuleType) {
                    return true;
                }
                // CSS requires @import to precede all rules other than @charset and statement @layer.
                if (rule.type !== charsetRuleType
                    && !(typeof globalThis.CSSLayerStatementRule === 'function' && rule instanceof globalThis.CSSLayerStatementRule)) {
                    return false;
                }
            }
            return false;
        }
    } catch {
        // Fall through to text check if CSSOM access is unavailable.
    }
    return /@import\b/i.test(style?.textContent || '');
}

function ensureNativeSystemBarsWatchers() {
    if (nativeSystemBarsWatcher) {
        return nativeSystemBarsWatcher;
    }
    nativeSystemBarsWatcher = createNativeSystemBarsWatchers({
        onSync: () => syncNativeSystemBarsColor(),
    });
    return nativeSystemBarsWatcher;
}

function scheduleNativeSystemBarsSyncAfterPendingStylesheets() {
    if (typeof document === 'undefined') {
        return;
    }
    // WebKit/Blink defer active stylesheet recalculation while a <link rel="stylesheet">
    // or <style> @import rule is still loading, causing getComputedStyle() after
    // style mutations to read pre-update colors. Re-sync once in-flight stylesheets settle.
    const links = document.querySelectorAll('link[rel~="stylesheet" i]');
    for (const link of links) {
        if (link.disabled || link.sheet || pendingNativeBarSyncStyleLinks.has(link)) {
            continue;
        }
        pendingNativeBarSyncStyleLinks.add(link);
        const onSettle = () => {
            pendingNativeBarSyncStyleLinks.delete(link);
            link.removeEventListener('load', onSettle);
            link.removeEventListener('error', onSettle);
            syncNativeSystemBarsColor();
        };
        link.addEventListener('load', onSettle);
        link.addEventListener('error', onSettle);
    }

    // Keep persistent listeners on #custom-style and any @import-bearing <style>:
    // when textContent is updated with @import rules, WebKit emits an initial pre-import
    // load event before applying rules, followed by a post-settle load or error event.
    const styles = document.querySelectorAll('style');
    for (const style of styles) {
        if (style.disabled || observedNativeBarSyncStyles.has(style)) {
            continue;
        }
        if (style.id !== CUSTOM_STYLE_ID && !styleElementHasImportRule(style)) {
            continue;
        }
        observedNativeBarSyncStyles.add(style);
        const onStyleSettle = () => {
            syncNativeSystemBarsColor();
        };
        style.addEventListener('load', onStyleSettle);
        style.addEventListener('error', onStyleSettle);
    }
}

function sampleNativeSystemBarColors() {
    const fallback = getEffectiveThemeColor();
    const baseSelectors = [document.documentElement, document.body, '#bg1'];
    const topVisible = ['#top-bar', '#top-settings-holder'].some((sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        const cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden';
    });
    const topSelectors = topVisible
        ? [...baseSelectors, '#top-bar', '#top-settings-holder']
        : [...baseSelectors, '#sheld', '#chat'];
    const bottomSelectors = isSendFormDockedToBottom()
        ? [...baseSelectors, '#sheld', '#form_sheld', '#send_form']
        : [...baseSelectors, '#sheld', '#form_sheld'];
    const topColor = sampleCompositeBarColor(topSelectors, fallback);
    const bottomColor = sampleCompositeBarColor(bottomSelectors, topColor || fallback) || topColor;
    if (!topColor) {
        return null;
    }
    return { topColor, bottomColor: bottomColor || topColor };
}

export function syncNativeSystemBarsColor() {
    if (!canUseNativeSystemBarsColorBridge()) {
        return;
    }
    ensureNativeSystemBarsWatchers().markSynced();
    scheduleNativeSystemBarsSyncAfterPendingStylesheets();
    const colors = sampleNativeSystemBarColors();
    if (!colors) {
        return;
    }
    const { topColor, bottomColor } = colors;
    if (canUseIosSystemBarsColorBridge()) {
        try {
            window.LukerIOS.setSystemBarsColor(topColor, bottomColor);
        } catch (error) {
            console.warn('Failed to sync iOS system bars color via bridge', error);
        }
    }
    if (canUseAndroidSystemBarsColorBridge()) {
        try {
            window.LukerAndroid.setSystemBarsColor(topColor, bottomColor);
        } catch (error) {
            console.warn('Failed to sync Android system bars color via bridge', error);
        }
    }
    if (canUseHarmonySystemBarsColorBridge()) {
        try {
            if (typeof window.LukerHarmony.setSystemBarsColor === 'function') {
                window.LukerHarmony.setSystemBarsColor(topColor, bottomColor);
            } else if (typeof window.LukerHarmony.setPageBackgroundColor === 'function') {
                window.LukerHarmony.setPageBackgroundColor(topColor);
            }
        } catch (error) {
            console.warn('Failed to sync HarmonyOS system bars color via bridge', error);
        }
    }
}

function syncThemeLuminance() {
    if (typeof document === 'undefined' || !document.documentElement) {
        return;
    }
    document.documentElement.dataset.themeLuminance = classifyThemeLuminance(getEffectiveThemeColor());
}

function syncThemeChromeColors() {
    syncThemeLuminance();
    syncMetaThemeColor();
    syncNativeSystemBarsColor();
}

function syncMobileKeepAliveCheckbox() {
    const platform = getKeepAlivePlatform();
    // Generation-scoped modes reflect the setting, not the live active mode —
    // keep-alive is only held during generations, but the checkbox should stay
    // checked across idle gaps.
    let checked = false;
    if (platform === 'android') {
        checked = !!power_user.luker_mobile_keep_alive_android_enabled;
    } else if (platform === 'harmony') {
        checked = !!power_user.luker_mobile_keep_alive_harmony_enabled;
    } else if (platform === 'ios') {
        checked = !!power_user.luker_mobile_keep_alive_ios_enabled;
    } else if (platform === 'web') {
        checked = !!power_user.luker_mobile_keep_alive_web_audio_enabled
            || !!power_user.luker_mobile_keep_alive_web_pip_enabled
            || getActiveKeepAliveMode() === 'pip';
    }
    $('#luker_mobile_keep_alive').prop('checked', checked);
}

const mobileKeepAliveController = createMobileKeepAliveController({
    getPowerUser: () => power_user,
    getCharacters: () => characters,
    getChat: () => chat,
    getThisChid: () => this_chid,
    getName2: () => name2,
    getThumbnailUrl: (...args) => getThumbnailUrl(...args),
    eventSource: {
        on: (...args) => eventSource.on(...args),
    },
    getEventTypes: () => event_types,
    saveSettingsDebounced: (...args) => saveSettingsDebounced(...args),
    isMobile: (...args) => isMobile(...args),
    shouldSendOnEnter: (...args) => shouldSendOnEnter(...args),
    getActiveKeepAliveMode: (...args) => getActiveKeepAliveMode(...args),
    getKeepAlivePlatform: (...args) => getKeepAlivePlatform(...args),
    hasNativeKeepAliveBridge: (...args) => hasNativeKeepAliveBridge(...args),
    initKeepAlive: (...args) => initKeepAlive(...args),
    isKeepAliveSupported: (...args) => isKeepAliveSupported(...args),
    isPipWindowOpen: (...args) => isPipWindowOpen(...args),
    onKeepAliveStateChanged: (...args) => onKeepAliveStateChanged(...args),
    setKeepAliveMode: (...args) => setKeepAliveMode(...args),
    setPipPrimingEnabled: (...args) => setPipPrimingEnabled(...args),
    getPipViewStatus: (...args) => getPipViewStatus(...args),
    updatePipView: (...args) => updatePipView(...args),
    setAndroidGenerationActive: (...args) => setAndroidGenerationActive(...args),
    updateIOSGenerationStatus: (...args) => updateIOSGenerationStatus(...args),
    hasActiveSource: (...args) => hasActiveSource(...args),
    hasKeepAliveHold: (...args) => hasKeepAliveHold(...args),
    subscribeActivityGuard: (...args) => subscribeActivityGuard(...args),
    syncMobileKeepAliveCheckbox: (...args) => syncMobileKeepAliveCheckbox(...args),
    t: (...args) => t(...args),
});

export const scopedKeepAliveShouldHold = (...args) => mobileKeepAliveController.scopedKeepAliveShouldHold(...args);
const cancelScopedKeepAliveDeactivateTimer = (...args) => mobileKeepAliveController.cancelScopedKeepAliveDeactivateTimer(...args);
export const syncPipReopenBanner = (...args) => mobileKeepAliveController.syncPipReopenBanner(...args);
export const syncMobileKeepAliveUi = (...args) => mobileKeepAliveController.syncMobileKeepAliveUi(...args);

/**
 * The shell that accepts the external link policy, or null when the page runs
 * without one, where the setting has no meaning.
 * @returns {object|null}
 */
function externalLinkPolicyBridge() {
    for (const bridge of [window.LukerDesktop, window.LukerAndroid, window.LukerHarmony, window.LukerIOS]) {
        if (bridge && typeof bridge.setOpenExternalLinksInBrowser === 'function') {
            return bridge;
        }
    }
    return null;
}

function pushExternalLinkPolicy(enabled) {
    const bridge = externalLinkPolicyBridge();
    if (!bridge) {
        return;
    }
    try {
        const pending = bridge.setOpenExternalLinksInBrowser(Boolean(enabled));
        if (pending && typeof pending.catch === 'function') {
            pending.catch((error) => console.error('Failed to sync the external link policy', error));
        }
    } catch (error) {
        console.error('Failed to sync the external link policy', error);
    }
}

function syncExternalLinkPolicyUi() {
    const $row = $('#luker_open_external_links_in_browser').closest('label.checkbox_label');
    if (!externalLinkPolicyBridge()) {
        $row.hide();
        return;
    }
    $row.show();
    $('#luker_open_external_links_in_browser').prop('checked', !!power_user.luker_open_external_links_in_browser);
    pushExternalLinkPolicy(power_user.luker_open_external_links_in_browser);
}

/**
 * PiP must be requested inside the tap that picks it: the popup only resolves
 * after its close animation, which is outside the gesture, so `onPipChosen`
 * runs synchronously in the button's click handler.
 * @param {() => void} onPipChosen
 */
async function chooseWebKeepAliveMode(onPipChosen) {
    const available = getAvailableWebModes();
    if (!available.pip && !available.audio) return null;
    if (available.pip && !available.audio) {
        onPipChosen();
        return 'pip';
    }
    if (!available.pip && available.audio) return 'audio';

    // Both available — let the user pick. Use customButtons so the choice itself is the answer.
    primePipKeepAlive();
    const message = $('<div></div>').append(
        $('<h4></h4>').attr('data-i18n', 'Background keep-alive').text(t`Background keep-alive`),
        $('<p></p>').attr('data-i18n', 'Picture-in-Picture: a small floating window stays on screen. Does not interrupt music.').text(
            t`Picture-in-Picture: a small floating window stays on screen. Does not interrupt music.`,
        ),
        $('<p></p>').attr('data-i18n', 'Audio: automatically keeps AI requests alive only while a message is generating. A media card appears on the lock screen during that time, and other music or video apps will be paused.').text(
            t`Audio: automatically keeps AI requests alive only while a message is generating. A media card appears on the lock screen during that time, and other music or video apps will be paused.`,
        ),
    );
    const result = await callGenericPopup(message, POPUP_TYPE.TEXT, '', {
        okButton: false,
        cancelButton: t`Cancel`,
        customButtons: [
            { text: t`Picture-in-Picture`, result: 2, action: onPipChosen },
            { text: t`Audio`, result: 3 },
        ],
    });
    if (result === 2) return 'pip';
    if (result === 3) return 'audio';
    return null;
}

export { getNotificationEnvironment, isOnboardingCompleted, markOnboardingCompleted };

export function syncMessageNotificationUi() {
    $('#message_complete_notification').prop('checked', !!power_user.message_complete_notification);
    $('#message_complete_notification_detail_mode').val(power_user.message_complete_notification_detail_mode);
    $('#message_complete_notification_detail_mode').prop('disabled', !power_user.message_complete_notification);
    syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('message_complete_notification_detail_mode')));
}

function syncAutoScrollSettingsUi() {
    $('#auto_scroll_chat_to_bottom').prop('checked', power_user.auto_scroll_chat_to_bottom);
    $('#auto_scroll_to_new_message_top')
        .prop('checked', Boolean(power_user.auto_scroll_to_new_message_top))
        .prop('disabled', !power_user.auto_scroll_chat_to_bottom);
}

const settingsPreferenceAppliers = createSettingsPreferenceAppliers({
    getPowerUser: () => power_user,
    normalizeMessageNotificationDetailMode: (value) => normalizeMessageNotificationDetailMode(value),
    syncMessageNotificationUi,
    syncMobileKeepAliveUiControls: () => {
        syncMobileKeepAliveCheckbox();
        syncPipReopenBanner();
        mobileKeepAliveController.syncAndroidGenerationKeepAlive();
    },
    cancelScopedKeepAliveDeactivateTimer: () => cancelScopedKeepAliveDeactivateTimer(),
    setKeepAliveMode: (...args) => setKeepAliveMode(...args),
    setPipPrimingEnabled: (...args) => setPipPrimingEnabled(...args),
    releasePipKeepAlive: (...args) => releasePipKeepAlive(...args),
    saveSettings: (...args) => saveSettings(...args),
    saveSettingsDebounced: (...args) => saveSettingsDebounced(...args),
    notifyWarning: (message) => toastr.warning(message),
    translate: (key) => translate(key),
});

export const applyMessageNotificationPreference = (options) =>
    settingsPreferenceAppliers.applyMessageNotificationPreference(options);

export const applyMobileKeepAliveChoice = (options) =>
    settingsPreferenceAppliers.applyMobileKeepAliveChoice(options);

async function applyMobileKeepAliveFromUser(checked) {
    const platform = getKeepAlivePlatform();
    if (!checked) {
        await applyMobileKeepAliveChoice({
            platform,
            choice: 'off',
            markCompleted: true,
            persistMode: 'debounced',
        });
        return;
    }

    if (platform === 'android') {
        try {
            await applyMobileKeepAliveChoice({
                platform: 'android',
                choice: 'android',
                markCompleted: true,
                persistMode: 'debounced',
            });
        } catch (error) {
            console.warn('[Luker] Failed to enable Android keep-alive', error);
            power_user.luker_mobile_keep_alive_android_enabled = false;
            saveSettingsDebounced();
            syncMobileKeepAliveCheckbox();
        }
        return;
    }

    if (platform === 'harmony' || platform === 'ios') {
        await applyMobileKeepAliveChoice({
            platform,
            choice: platform,
            markCompleted: true,
            persistMode: 'debounced',
        });
        return;
    }

    // Web platform: ask which mode. Audio only takes effect on the next
    // generation — the toggle click itself is the user gesture that
    // would be required, but we don't want to claim audio focus until there's
    // an actual generation to keep alive.
    let pipAttempt = null;
    const desired = await chooseWebKeepAliveMode(() => {
        pipAttempt = setKeepAliveMode('pip');
        // Rejection is handled inside applyMobileKeepAliveChoice once the popup closes.
        pipAttempt.catch(() => { /* noop */ });
    });
    if (!desired) {
        releasePipKeepAlive();
        syncMobileKeepAliveCheckbox();
        return;
    }
    await applyMobileKeepAliveChoice({
        platform: 'web',
        choice: desired,
        pipAttempt,
        markCompleted: true,
        persistMode: 'debounced',
    });
}

function shouldSuppressBackgroundNotification() {
    return browser_has_focus && document.visibilityState === 'visible' && !hasNativeBackgroundMarker(document);
}

function normalizeMessageNotificationDetailMode(value) {
    return Object.values(messageNotificationDetailModes).includes(value)
        ? value
        : messageNotificationDetailModes.CONTENT;
}

function buildMessageNotificationBody(messageText) {
    const detailMode = normalizeMessageNotificationDetailMode(power_user.message_complete_notification_detail_mode);
    if (detailMode === messageNotificationDetailModes.STATUS) {
        return t`Message generation is complete.`;
    }

    const normalized = String(messageText || '').replace(/\s+/g, ' ').trim();
    if (!normalized) {
        return t`A new assistant reply is ready.`;
    }
    return normalized.length > 180 ? `${normalized.slice(0, 177)}...` : normalized;
}

function buildMessageFailureNotificationBody(errorText) {
    const detailMode = normalizeMessageNotificationDetailMode(power_user.message_complete_notification_detail_mode);
    const normalized = String(errorText || '').replace(/\s+/g, ' ').trim();
    if (!normalized || detailMode === messageNotificationDetailModes.STATUS) {
        return t`Message generation failed.`;
    }

    const errorSummary = normalized.length > 180 ? `${normalized.slice(0, 177)}...` : normalized;
    return `${t`Message generation failed.`} ${errorSummary}`.trim();
}

function buildMessageProgressNotificationBody() {
    return t`Message generation is in progress...`;
}

function resolveNotificationSpeakerName(explicitName = '') {
    const direct = String(explicitName || '').trim();
    if (direct) {
        return direct;
    }

    if (!Array.isArray(chat) || chat.length === 0) {
        return '';
    }

    for (let i = chat.length - 1; i >= 0; i--) {
        const message = chat[i];
        if (!message || message.is_user || message.is_system) {
            continue;
        }
        const messageName = String(message.name || '').trim();
        if (messageName) {
            return messageName;
        }
    }

    return '';
}

export async function ensureMessageNotificationPermission() {
    if (canUseIOSBridgeNotifications()) {
        try {
            return await window.LukerIOS.requestNotificationPermission() === true;
        } catch (error) {
            console.warn('Failed to request iOS notification permission', error);
            return false;
        }
    }

    if (canUseAndroidBridgeNotifications() || canUseHarmonyBridgeNotifications()) {
        return true;
    }

    if (typeof window !== 'undefined' && typeof window.LukerHarmony === 'object' && window.LukerHarmony !== null) {
        return false;
    }

    if (!canUseBrowserNotifications()) {
        return false;
    }

    if (Notification.permission === 'granted') {
        return true;
    }

    if (Notification.permission === 'denied') {
        return false;
    }

    try {
        const permission = await Notification.requestPermission();
        return permission === 'granted';
    } catch (error) {
        console.warn('Failed to request notification permission', error);
        return false;
    }
}

let activeMessageProgressNotification = null;

function closeActiveMessageProgressNotification() {
    if (activeMessageProgressNotification) {
        try {
            activeMessageProgressNotification.close();
        } catch (error) {
            console.warn('Failed to close active message progress notification', error);
        }
    }
    activeMessageProgressNotification = null;
}

function clearDisplayedMessageProgressNotification() {
    closeActiveMessageProgressNotification();

    if (canUseAndroidBridgeProgressNotifications()) {
        try {
            window.LukerAndroid.clearMessageProgressNotification();
        } catch (error) {
            console.warn('Failed to clear Android progress notification via bridge', error);
        }
    }
}

function buildMessageProgressPayload() {
    const title = t`Luker`;
    const body = buildMessageProgressNotificationBody();
    const speakerName = resolveNotificationSpeakerName(messageProgressSpeakerHint);
    return {
        title,
        body: speakerName ? `${speakerName}: ${body}` : body,
    };
}

function maybeShowBrowserMessageProgressNotification() {
    if (!messageGenerationInProgress) {
        return;
    }
    if (!power_user.message_complete_notification) {
        return;
    }
    if (canUseAndroidBridgeProgressNotifications()) {
        return;
    }
    if (shouldSuppressBackgroundNotification()) {
        return;
    }

    if (canUseBrowserNotifications() && Notification.permission === 'granted') {
        const { title, body } = buildMessageProgressPayload();
        try {
            closeActiveMessageProgressNotification();
            const notification = new Notification(title, {
                body,
                tag: 'luker-generation-progress',
                renotify: false,
                // Status-only: the completion and failure notifications carry the alert.
                silent: true,
            });
            notification.onclick = () => window.focus();
            activeMessageProgressNotification = notification;
        } catch (error) {
            console.warn('Failed to show browser progress notification', error);
        }
    }
}

export function clearMessageProgressNotification() {
    messageGenerationInProgress = false;
    messageProgressSpeakerHint = '';
    clearDisplayedMessageProgressNotification();
}

export function notifyMessageProgressStart(assistantName = '') {
    messageGenerationInProgress = true;
    messageProgressSpeakerHint = String(assistantName || '').trim();

    if (!power_user.message_complete_notification) {
        return;
    }

    if (canUseAndroidBridgeProgressNotifications()) {
        const { title, body } = buildMessageProgressPayload();
        try {
            window.LukerAndroid.notifyMessageProgress(title, body);
        } catch (error) {
            console.warn('Failed to show Android progress notification via bridge', error);
        }
        return;
    }

    maybeShowBrowserMessageProgressNotification();
}

export function notifyMessageComplete(messageText = '', assistantName = '') {
    clearMessageProgressNotification();

    if (!power_user.message_complete_notification) {
        return;
    }

    const title = t`Luker`;
    const body = buildMessageNotificationBody(messageText);
    const speakerName = resolveNotificationSpeakerName(assistantName);
    const bodyWithSpeaker = speakerName ? `${speakerName}: ${body}` : body;

    if (notifyNativeMessageFinished(title, bodyWithSpeaker)) {
        return;
    }

    if (shouldSuppressBackgroundNotification()) {
        return;
    }

    if (canUseBrowserNotifications() && Notification.permission === 'granted') {
        try {
            const notification = new Notification(title, {
                body: bodyWithSpeaker,
                tag: 'luker-generation-complete',
                renotify: true,
            });
            notification.onclick = () => window.focus();
        } catch (error) {
            console.warn('Failed to show browser notification', error);
        }
    }
}

export function notifyMessageFailure(errorText = '', assistantName = '') {
    clearMessageProgressNotification();

    if (!power_user.message_complete_notification) {
        return;
    }

    const title = t`Luker`;
    const body = buildMessageFailureNotificationBody(errorText);
    const speakerName = resolveNotificationSpeakerName(assistantName);
    const bodyWithSpeaker = speakerName ? `${speakerName}: ${body}` : body;

    if (notifyNativeMessageFinished(title, bodyWithSpeaker)) {
        return;
    }

    if (shouldSuppressBackgroundNotification()) {
        return;
    }

    if (canUseBrowserNotifications() && Notification.permission === 'granted') {
        try {
            const notification = new Notification(title, {
                body: bodyWithSpeaker,
                tag: 'luker-generation-failed',
                renotify: true,
            });
            notification.onclick = () => window.focus();
        } catch (error) {
            console.warn('Failed to show browser notification', error);
        }
    }
}

/**
 * Replaces consecutive newlines with a single newline.
 * @param {string} x String to be processed.
 * @returns {string} Processed string.
 * @example
 * collapseNewlines("\n\n\n"); // "\n"
 */
export function collapseNewlines(x) {
    return x.replaceAll(/\n+/g, '\n');
}

/**
 * Fix formatting problems in markdown.
 * @param {string} text Text to be processed.
 * @param {boolean} forDisplay Whether the text is being processed for display.
 * @returns {string} Processed text.
 * @example
 * "^example * text*\n" // "^example *text*\n"
 *  "^*example * text\n"// "^*example* text\n"
 * "^example *text *\n" // "^example *text*\n"
 * "^* example * text\n" // "^*example* text\n"
 * // take note that the side you move the asterisk depends on where its pairing is
 * // i.e. both of the following strings have the same broken asterisk ' * ',
 * // but you move the first to the left and the second to the right, to match the non-broken asterisk
 * "^example * text*\n" // "^*example * text\n"
 * // and you HAVE to handle the cases where multiple pairs of asterisks exist in the same line
 * "^example * text* * harder problem *\n" // "^example *text* *harder problem*\n"
 */
export function fixMarkdown(text, forDisplay) {
    // Find pairs of formatting characters and capture the text in between them
    const format = /([*_]{1,2})([\s\S]*?)\1/gm;
    let matches = [];
    let match;
    while ((match = format.exec(text)) !== null) {
        matches.push(match);
    }

    // Iterate through the matches and replace adjacent spaces immediately beside formatting characters
    let newText = text;
    for (let i = matches.length - 1; i >= 0; i--) {
        let matchText = matches[i][0];
        let replacementText = matchText.replace(/(\*|_)([\t \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]+)|([\t \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]+)(\*|_)/g, '$1$4');
        newText = newText.slice(0, matches[i].index) + replacementText + newText.slice(matches[i].index + matchText.length);
    }

    // Don't auto-fix asterisks if this is a message clean-up procedure.
    // It botches the continue function. Apply this to display only.
    if (!forDisplay) {
        return newText;
    }

    const splitText = newText.split('\n');

    // Fix asterisks, and quotes that are not paired
    for (let index = 0; index < splitText.length; index++) {
        const line = splitText[index];
        const charsToCheck = ['*', '"'];
        for (const char of charsToCheck) {
            if (line.includes(char) && isOdd(countOccurrences(line, char))) {
                splitText[index] = line.trimEnd() + char;
            }
        }
    }

    newText = splitText.join('\n');

    return newText;
}

function switchHotswap() {
    $('body').toggleClass('no-hotswap', !power_user.hotswap_enabled);
    $('#hotswapEnabled').prop('checked', power_user.hotswap_enabled);
}

function switchTimer() {
    $('body').toggleClass('no-timer', !power_user.timer_enabled);
    $('#messageTimerEnabled').prop('checked', power_user.timer_enabled);
}

function switchTimestamps() {
    $('body').toggleClass('no-timestamps', !power_user.timestamps_enabled);
    $('#messageTimestampsEnabled').prop('checked', power_user.timestamps_enabled);
}

function switchIcons() {
    $('body').toggleClass('no-modelIcons', !power_user.timestamp_model_icon);
    $('#messageModelIconEnabled').prop('checked', power_user.timestamp_model_icon);
}

function switchTokenCount() {
    $('body').toggleClass('no-tokenCount', !power_user.message_token_count_enabled);
    $('#messageTokensEnabled').prop('checked', power_user.message_token_count_enabled);
}

function switchMesIDDisplay() {
    $('body').toggleClass('no-mesIDDisplay', !power_user.mesIDDisplay_enabled);
    $('#mesIDDisplayEnabled').prop('checked', power_user.mesIDDisplay_enabled);
}

function switchHideChatAvatars() {
    $('body').toggleClass('hideChatAvatars', power_user.hideChatAvatars_enabled);
    $('#hideChatAvatarsEnabled').prop('checked', power_user.hideChatAvatars_enabled);
}

function switchMessageActions() {
    $('body').toggleClass('expandMessageActions', power_user.expand_message_actions);
    $('#expandMessageActions').prop('checked', power_user.expand_message_actions);
    $('.extraMesButtons, .extraMesButtonsHint').removeAttr('style');
}

function switchReducedMotion() {
    const osReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (osReduced) {
        power_user.reduced_motion = true;
    }
    jQuery.fx.off = power_user.reduced_motion;
    const overrideDuration = power_user.reduced_motion ? 0 : ANIMATION_DURATION_DEFAULT;
    setAnimationDuration(overrideDuration);
    const descKey = osReduced
        ? 'Controlled by your operating system\'s reduced motion setting'
        : 'Disable animations and transitions';
    const descText = translate(descKey);
    $('#reduced_motion').prop('checked', power_user.reduced_motion);
    $('#reduced_motion').prop('disabled', osReduced);
    $('#reduced_motion').closest('label').attr('title', descText);
    const reducedMotionDesc = document.getElementById('reduced_motion_desc');
    if (reducedMotionDesc) {
        reducedMotionDesc.setAttribute('data-i18n', descKey);
        reducedMotionDesc.textContent = descText;
    }
    $('body').toggleClass('reduced-motion', power_user.reduced_motion);
}

function switchCompactInputArea() {
    $('#send_form').toggleClass('compact', power_user.compact_input_area);
    $('#compact_input_area').prop('checked', power_user.compact_input_area);
    refreshComposerDraftLayout();
}

function syncSendTextareaHeightAfterWrap() {
    if (!CSS.supports('field-sizing', 'content')) {
        autoFitSendTextAreaDebounced();
    }
}

function switchExpandComposerOnLongDraft() {
    const enabled = Boolean(power_user.expand_composer_on_long_draft);
    $('#expand_composer_on_long_draft').prop('checked', enabled);
    applyComposerDraftLayout(enabled, { onWrapChange: syncSendTextareaHeightAfterWrap });
}

function switchSwipeNumAllMessages() {
    $('#show_swipe_num_all_messages').prop('checked', power_user.show_swipe_num_all_messages);
    $('body').toggleClass('swipeAllMessages', !!power_user.show_swipe_num_all_messages);
}

var originalSliderValues = [];

async function switchLabMode({ noReset = false } = {}) {
    /*     if (power_user.enableZenSliders && power_user.enableLabMode) {
            toastr.warning("Can't start Lab Mode while Zen Sliders are active")
            return
            //$("#enableZenSliders").trigger('click')
        }
     */
    await delay(100);
    $('body').toggleClass('enableLabMode', power_user.enableLabMode);
    $('#enableLabMode').prop('checked', power_user.enableLabMode);

    if (power_user.enableLabMode) {
        //save all original slider values into an array
        $('#advanced-ai-config-block input').each(function () {
            let id = $(this).attr('id');
            let min = $(this).attr('min');
            let max = $(this).attr('max');
            let step = $(this).attr('step');
            originalSliderValues.push({ id, min, max, step });
        });
        //console.log(originalSliderValues)
        //remove limits on all inputs and hide sliders
        $('#advanced-ai-config-block input')
            .attr('min', '-99999')
            .attr('max', '99999')
            .attr('step', '0.001');
        $('#labModeWarning').removeClass('displayNone');
        //$("#advanced-ai-config-block input[type='range']").hide()

        $('#amount_gen_counter').attr('min', '1')
            .attr('max', '99999')
            .attr('step', '1');
        $('#amount_gen').attr('min', '1')
            .attr('max', '99999')
            .attr('step', '1');
    } else if (!noReset) {
        //re apply the original sliders values to each input
        originalSliderValues.forEach(function (slider) {
            $('#' + slider.id)
                .attr('min', slider.min)
                .attr('max', slider.max)
                .attr('step', slider.step)
                .trigger('input');
        });
        $('#advanced-ai-config-block input[type=\'range\']').show();
        $('#labModeWarning').addClass('displayNone');

        // To set the correct amount_gen back, we just call the function calculating it correctly
        switchMaxContextSize();
    }
}

async function switchZenSliders() {
    await delay(100);
    $('body').toggleClass('enableZenSliders', power_user.enableZenSliders);
    $('#enableZenSliders').prop('checked', power_user.enableZenSliders);

    if (power_user.enableZenSliders) {
        $('#clickSlidersTips').hide();
        $('#pro-settings-block input[type=\'number\']').hide();
        //hide number inputs that are not 'seed' inputs
        $(`#textgenerationwebui_api-settings :input[type='number']:not([id^='seed']):not([id^='n_']),
            #kobold_api-settings :input[type='number']:not([id^='seed'])`).hide();
        //hide original sliders
        $(`#textgenerationwebui_api-settings input[type='range'],
            #kobold_api-settings input[type='range'],
            #pro-settings-block input[type='range']:not(#max_context)`) //exclude max context because its creation is handled by switchMaxContext()
            .hide()
            .each(function () {
                //make a zen slider for each original slider
                CreateZenSliders($(this));
            });
        //this is for when zensliders is toggled after pageload
        switchMaxContextSize();
    } else {
        $('#clickSlidersTips').show();
        revertOriginalSliders();
    }

    function revertOriginalSliders() {
        $('#pro-settings-block input[type=\'number\']').show();
        $(`#textgenerationwebui_api-settings input[type='number'],
            #kobold_api-settings input[type='number']`).show();
        $(`#textgenerationwebui_api-settings input[type='range'],
            #kobold_api-settings input[type='range'],
            #pro-settings-block input[type='range']`).each(function () {
            $(this).show();
        });
        $('div[id$="_zenslider"]').remove();
    }
}
async function CreateZenSliders(elmnt) {
    var originalSlider = elmnt;
    var sliderID = originalSlider.attr('id');
    var sliderMin = Number(originalSlider.attr('min'));
    var sliderMax = Number(originalSlider.attr('max'));
    var sliderValue = originalSlider.val();
    var sliderRange = sliderMax - sliderMin;
    var numSteps = 20;
    var decimals = 2;
    var offVal, allVal;
    var stepScale;
    var steps;
    if (sliderID == 'amount_gen') {
        decimals = 0;
        steps = [16, 50, 100, 150, 200, 256, 300, 400, 512, 1024];
        sliderMin = 0;
        sliderMax = steps.length - 1;
        stepScale = 1;
        numSteps = 10;
        sliderValue = steps.indexOf(Number(sliderValue));
        if (sliderValue === -1) { sliderValue = 4; } // default to '200' if origSlider has value we can't use
    }
    if (sliderID == 'rep_pen_range_textgenerationwebui') {
        if (power_user.max_context_unlocked) {
            steps = [0, 256, 512, 768, 1024, 2048, 4096, 8192, 16355, 24576, 32768, 49152, 65536, -1];
            numSteps = 13;
            allVal = 13;
        } else {
            steps = [0, 256, 512, 768, 1024, 2048, 4096, 8192, -1];
            numSteps = 8;
            allVal = 8;
        }
        decimals = 0;
        offVal = 0;
        sliderMin = 0;
        sliderMax = steps.length - 1;
        stepScale = 1;
        sliderValue = steps.indexOf(Number(sliderValue));
        if (sliderValue === -1) { sliderValue = allVal; } // default to allValue if origSlider has value we can't use
    }
    //customize decimals
    if (sliderID == 'max_context' ||
        sliderID == 'mirostat_mode_textgenerationwebui' ||
        sliderID == 'mirostat_tau_textgenerationwebui' ||
        sliderID == 'top_k_textgenerationwebui' ||
        sliderID == 'num_beams_textgenerationwebui' ||
        sliderID == 'no_repeat_ngram_size_textgenerationwebui' ||
        sliderID == 'min_length_textgenerationwebui' ||
        sliderID == 'top_k' ||
        sliderID == 'mirostat_mode_kobold' ||
        sliderID == 'rep_pen_range' ||
        sliderID == 'dry_allowed_length_textgenerationwebui' ||
        sliderID == 'rep_pen_decay_textgenerationwebui' ||
        sliderID == 'dry_penalty_last_n_textgenerationwebui' ||
        sliderID == 'max_tokens_second_textgenerationwebui') {
        decimals = 0;
    }
    if (sliderID == 'min_temp_textgenerationwebui' ||
        sliderID == 'max_temp_textgenerationwebui' ||
        sliderID == 'smoothing_curve_textgenerationwebui' ||
        sliderID == 'smoothing_factor_textgenerationwebui' ||
        sliderID == 'dry_multiplier_textgenerationwebui' ||
        sliderID == 'dry_base_textgenerationwebui') {
        decimals = 2;
    }
    if (sliderID == 'eta_cutoff_textgenerationwebui' ||
        sliderID == 'epsilon_cutoff_textgenerationwebui') {
        numSteps = 50;
        decimals = 1;
    }
    if (sliderID == 'nsigma') {
        numSteps = 50;
        decimals = 1;
    }
    //customize steps
    if (sliderID == 'mirostat_mode_textgenerationwebui' ||
        sliderID == 'mirostat_mode_kobold') {
        numSteps = 2;
    }
    if (sliderID == 'encoder_rep_pen_textgenerationwebui') {
        numSteps = 14;
    }
    if (sliderID == 'max_context') {
        numSteps = 15;
    }
    if (sliderID == 'mirostat_tau_textgenerationwebui' ||
        sliderID == 'top_k_textgenerationwebui' ||
        sliderID == 'num_beams_textgenerationwebui' ||
        sliderID == 'no_repeat_ngram_size_textgenerationwebui' ||
        sliderID == 'epsilon_cutoff_textgenerationwebui' ||
        sliderID == 'tfs_textgenerationwebui' ||
        sliderID == 'min_p_textgenerationwebui' ||
        sliderID == 'temp_textgenerationwebui' ||
        sliderID == 'temp') {
        numSteps = 20;
    }
    if (sliderID == 'mirostat_eta_textgenerationwebui' ||
        sliderID == 'penalty_alpha_textgenerationwebui' ||
        sliderID == 'length_penalty_textgenerationwebui' ||
        sliderID == 'min_temp_textgenerationwebui' ||
        sliderID == 'max_temp_textgenerationwebui') {
        numSteps = 50;
    }
    //customize off values
    if (sliderID == 'presence_pen_textgenerationwebui' ||
        sliderID == 'freq_pen_textgenerationwebui' ||
        sliderID == 'mirostat_mode_textgenerationwebui' ||
        sliderID == 'mirostat_mode_kobold' ||
        sliderID == 'mirostat_tau_textgenerationwebui' ||
        sliderID == 'mirostat_tau_kobold' ||
        sliderID == 'mirostat_eta_textgenerationwebui' ||
        sliderID == 'mirostat_eta_kobold' ||
        sliderID == 'min_p_textgenerationwebui' ||
        sliderID == 'min_p' ||
        sliderID == 'no_repeat_ngram_size_textgenerationwebui' ||
        sliderID == 'penalty_alpha_textgenerationwebui' ||
        sliderID == 'length_penalty_textgenerationwebui' ||
        sliderID == 'epsilon_cutoff_textgenerationwebui' ||
        sliderID == 'nsigma' ||
        sliderID == 'rep_pen_range' ||
        sliderID == 'eta_cutoff_textgenerationwebui' ||
        sliderID == 'top_a_textgenerationwebui' ||
        sliderID == 'top_a' ||
        sliderID == 'top_k_textgenerationwebui' ||
        sliderID == 'top_k' ||
        sliderID == 'rep_pen_slope' ||
        sliderID == 'smoothing_factor_textgenerationwebui' ||
        sliderID == 'smoothing_curve_textgenerationwebui' ||
        sliderID == 'skew_textgenerationwebui' ||
        sliderID == 'dry_multiplier_textgenerationwebui' ||
        sliderID == 'min_length_textgenerationwebui') {
        offVal = 0;
    }
    if (sliderID == 'rep_pen_textgenerationwebui' ||
        sliderID == 'rep_pen' ||
        sliderID == 'tfs_textgenerationwebui' ||
        sliderID == 'tfs' ||
        sliderID == 'top_p_textgenerationwebui' ||
        sliderID == 'top_p' ||
        sliderID == 'typical_p_textgenerationwebui' ||
        sliderID == 'typical_p' ||
        sliderID == 'encoder_rep_pen_textgenerationwebui' ||
        sliderID == 'temp_textgenerationwebui' ||
        sliderID == 'temp' ||
        sliderID == 'min_temp_textgenerationwebui' ||
        sliderID == 'max_temp_textgenerationwebui' ||
        sliderID == 'dynatemp_exponent_textgenerationwebui' ||
        sliderID == 'guidance_scale_textgenerationwebui' ||
        sliderID == 'rep_pen_slope_textgenerationwebui' ||
        sliderID == 'guidance_scale') {
        offVal = 1;
    }
    if (sliderID == 'guidance_scale_textgenerationwebui') {
        numSteps = 78;
    }
    if (sliderID == 'top_k_textgenerationwebui') {
        sliderMin = 0;
    }
    //customize amt gen steps
    if (sliderID !== 'amount_gen' && sliderID !== 'rep_pen_range_textgenerationwebui') {
        stepScale = sliderRange / numSteps;
    }
    var newSlider = $('<div>')
        .attr('id', `${sliderID}_zenslider`)
        .css('width', '100%')
        .insertBefore(originalSlider);
    newSlider.slider({
        value: sliderValue,
        step: stepScale,
        min: sliderMin,
        max: sliderMax,
        create: async function () {
            await delay(100);
            var handle = $(this).find('.ui-slider-handle');
            var handleText, stepNumber, leftMargin;

            //handling creation of amt_gen
            if (newSlider.attr('id') == 'amount_gen_zenslider') {
                handleText = steps[sliderValue];
                stepNumber = sliderValue;
                leftMargin = ((stepNumber) / numSteps) * 50 * -1;
                handle.text(handleText)
                    .css('margin-left', `${leftMargin}px`);
                //console.log(`${newSlider.attr('id')} initial value:${handleText}, stepNum:${stepNumber}, numSteps:${numSteps}, left-margin:${leftMargin}`)
            } else if (newSlider.attr('id') == 'rep_pen_range_textgenerationwebui_zenslider') {
                //handling creation of rep_pen_range for ooba
                if ($('#rep_pen_range_textgenerationwebui_zensliders').length !== 0) {
                    $('#rep_pen_range_textgenerationwebui_zensliders').remove();
                }
                handleText = steps[sliderValue];
                stepNumber = sliderValue;
                leftMargin = ((stepNumber) / numSteps) * 50 * -1;
                if (sliderValue === offVal) {
                    handleText = 'Off';
                    handle.css('color', 'rgba(128,128,128,0.5)');
                } else if (sliderValue === allVal) { handleText = 'All'; } else { handle.css('color', ''); }
                handle.text(handleText)
                    .css('margin-left', `${leftMargin}px`);
                //console.log(sliderValue, handleText, offVal, allVal)
                //console.log(`${newSlider.attr('id')} sliderValue = ${sliderValue}, handleText:${handleText}, stepNum:${stepNumber}, numSteps:${numSteps}, left-margin:${leftMargin}`)
                originalSlider.val(steps[sliderValue]);
            } else {
                //create all other sliders
                var numVal = Number(sliderValue).toFixed(decimals);
                offVal = Number(offVal).toFixed(decimals);
                if (numVal === offVal) {
                    handle.text('Off').css('color', 'rgba(128,128,128,0.5)');
                } else {
                    handle.text(numVal).css('color', '');
                }
                stepNumber = ((sliderValue - sliderMin) / stepScale);
                leftMargin = (stepNumber / numSteps) * 50 * -1;
                originalSlider.val(numVal)
                    .data('newSlider', newSlider);
                //console.log(`${newSlider.attr('id')} sliderValue = ${sliderValue}, handleText:${handleText, numVal}, stepNum:${stepNumber}, numSteps:${numSteps}, left-margin:${leftMargin}`)
                var isManualInput = false;
                var valueBeforeManualInput;
                handle.css('margin-left', `${leftMargin}px`)

                    .attr('contenteditable', 'true')
                    //these sliders need listeners for manual inputs
                    .on('click', function () {
                        //this just selects all the text in the handle so user can overwrite easily
                        //needed because JQUery UI uses left/right arrow keys as well as home/end to move the slider..
                        valueBeforeManualInput = newSlider.val();
                        console.log(valueBeforeManualInput);
                        let handleElement = handle.get(0);
                        let range = document.createRange();
                        range.selectNodeContents(handleElement);
                        let selection = window.getSelection();
                        selection.removeAllRanges();
                        selection.addRange(range);
                    })
                    .on('keyup', function (e) {
                        valueBeforeManualInput = numVal;
                        //console.log(valueBeforeManualInput, numVal, handleText);
                        isManualInput = true;
                        //allow enter to trigger slider update
                        if (e.key === 'Enter') {
                            e.preventDefault();
                            handle.trigger('blur');
                        }
                    })
                    //trigger slider changes when user clicks away
                    .on('mouseup blur', function () {
                        let manualInput = parseFloat(parseFloat(handle.text()).toFixed(decimals));
                        if (isManualInput) {
                            //disallow manual inputs outside acceptable range
                            if (manualInput >= sliderMin && manualInput <= sliderMax) {
                                //if value is ok, assign to slider and update handle text and position
                                newSlider.val(manualInput);
                                handleSlideEvent.call(newSlider, null, { value: manualInput }, 'manual');
                                valueBeforeManualInput = manualInput;
                            } else {
                                //if value not ok, warn and reset to last known valid value
                                toastr.warning(`Invalid value. Must be between ${sliderMin} and ${sliderMax}`);
                                console.log(valueBeforeManualInput);
                                newSlider.val(valueBeforeManualInput);
                                handle.text(valueBeforeManualInput);
                                handleSlideEvent.call(newSlider, null, { value: parseFloat(valueBeforeManualInput) }, 'manual');
                            }
                        }
                        isManualInput = false;
                    });
            }
            //zenSlider creation done, hide the original
            originalSlider.hide();
        },
        slide: handleSlideEvent,
    });

    function handleSlideEvent(event, ui, type) {
        var handle = $(this).find('.ui-slider-handle');
        var numVal = parseFloat(Number(ui.value).toFixed(decimals));
        offVal = parseFloat(Number(offVal).toFixed(decimals));
        allVal = parseFloat(Number(allVal).toFixed(decimals));
        console.log(numVal, sliderMin, sliderMax, numVal > sliderMax, numVal < sliderMin);
        if (numVal > sliderMax) { numVal = sliderMax; }
        if (numVal < sliderMin) { numVal = sliderMin; }
        var stepNumber = parseFloat(((ui.value - sliderMin) / stepScale).toFixed(0));
        var handleText = (ui.value);
        var leftMargin = (stepNumber / numSteps) * 50 * -1;
        var perStepPercent = 1 / numSteps; //how far in % each step should be on the slider
        var leftPos = newSlider.width() * (stepNumber * perStepPercent); //how big of a left margin to give the slider for manual inputs
        /*         console.log(`
                numVal: ${numVal},
                sliderMax: ${sliderMax}
                sliderMin: ${sliderMin}
                sliderValRange: ${sliderValRange}
                stepScale: ${stepScale}
                Step: ${stepNumber} of ${numSteps}
                offVal: ${offVal}
                allVal = ${allVal}
                initial value: ${handleText}
                left-margin: ${leftMargin}
                width: ${newSlider.width()}
                percent of max: ${percentOfMax}
                left: ${leftPos}`) */
        if (newSlider.attr('id') == 'amount_gen_zenslider') {
            //special handling for response length slider, pulls text aliases for step values from an array
            handleText = steps[stepNumber];
            handle.text(handleText);
            newSlider.val(stepNumber);
            numVal = steps[stepNumber];
        } else if (newSlider.attr('id') == 'rep_pen_range_textgenerationwebui_zenslider') {
            //special handling for TextCompletion rep pen range slider, pulls text aliases for step values from an array
            handleText = steps[stepNumber];
            handle.text(handleText);
            newSlider.val(stepNumber);
            if (numVal === offVal) { handle.text('Off').css('color', 'rgba(128,128,128,0.5)'); } else if (numVal === allVal) { handle.text('All'); } else { handle.css('color', ''); }
            numVal = steps[stepNumber];
        } else {
            //everything else uses the flat slider value
            //also note: the above sliders are not custom inputtable due to the array aliasing
            //show 'off' if disabled value is set
            if (numVal === offVal) { handle.text('Off').css('color', 'rgba(128,128,128,0.5)'); } else { handle.text(ui.value.toFixed(decimals)).css('color', ''); }
            newSlider.val(handleText);
        }
        //for manually typed-in values we must adjust left position because JQUI doesn't do it for us
        handle.css('left', leftPos);
        //adjust a negative left margin to avoid overflowing right side of slider body
        handle.css('margin-left', `${leftMargin}px`);
        originalSlider.val(numVal);
        originalSlider.trigger('input');
        originalSlider.trigger('change');
    }
}
function switchUiMode() {
    $('body').toggleClass('no-blur', power_user.fast_ui_mode);
    $('#fast_ui_mode').prop('checked', power_user.fast_ui_mode);
    const editable = isThemeSkinEditable();
    const blurDisabled = !editable || Boolean(power_user.fast_ui_mode);
    $('#blur-strength-block').css('opacity', power_user.fast_ui_mode ? '0.2' : (!editable ? '0.58' : '1'));
    $('#blur_strength, #blur_strength_counter').prop('disabled', blurDisabled);
}

function toggleWaifu() {
    $('#waifuMode').trigger('click');
    return '';
}

function switchWaifuMode({ scrollChat = true } = {}) {
    $('body').toggleClass('waifuMode', power_user.waifuMode);
    $('#waifuMode').prop('checked', power_user.waifuMode);
    if (scrollChat) {
        scrollChatToBottom();
    }
}

function switchSpoilerMode() {
    if (power_user.spoiler_free_mode) {
        $('#descriptionWrapper').hide();
        $('#firstMessageWrapper').hide();
        $('#spoiler_free_desc').addClass('flex1');
        $('#creators_note_desc_hidden').show();
    } else {
        $('#descriptionWrapper').show();
        $('#firstMessageWrapper').show();
        $('#spoiler_free_desc').removeClass('flex1');
        $('#creators_note_desc_hidden').hide();
    }
}

function peekSpoilerMode() {
    $('#descriptionWrapper').toggle();
    $('#firstMessageWrapper').toggle();
    $('#spoiler_free_desc').toggleClass('flex1');
    $('#creators_note_desc_hidden').toggle();
}

function switchMovingUI() {
    $('.drawer-content.maximized').each(function () {
        $(this).find('.inline-drawer-maximize').trigger('click');
    });
    $('body').toggleClass('movingUI', power_user.movingUI);
    if (power_user.movingUI === true) {
        initMovingUI();
        if (power_user.movingUIState) {
            loadMovingUIState();
        }
    } else {
        if (Object.keys(power_user.movingUIState).length !== 0) {
            power_user.movingUIState = {};
            resetMovablePanels();
            saveSettingsDebounced();
        }
    }
}

function applyNoShadows({ scrollChat = true } = {}) {
    $('body').toggleClass('noShadows', power_user.noShadows);
    $('#noShadowsmode').prop('checked', power_user.noShadows);
    const editable = isThemeSkinEditable();
    const shadowDisabled = !editable || Boolean(power_user.noShadows);
    $('#shadow-width-block').css('opacity', power_user.noShadows ? '0.2' : (!editable ? '0.58' : '1'));
    $('#shadow_width, #shadow_width_counter').prop('disabled', shadowDisabled);
    if (scrollChat) {
        scrollChatToBottom();
    }
}

function applyAvatarStyle() {
    $('body').toggleClass('big-avatars', power_user.avatar_style === avatar_styles.RECTANGULAR);
    $('body').toggleClass('square-avatars', power_user.avatar_style === avatar_styles.SQUARE);
    $('body').toggleClass('rounded-avatars', power_user.avatar_style === avatar_styles.ROUNDED);
    $('#avatar_style').val(String(power_user.avatar_style));
    syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('avatar_style')));
    syncLayoutOverrideResetButtons();
    emitThemeUpdated();
}

function applyChatDisplay() {
    const displayMode = power_user.chat_display;
    console.debug(`poweruser.chat_display ${displayMode}`);
    $('#chat_display').val(String(displayMode));
    syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('chat_display')));
    syncLayoutOverrideResetButtons();

    switch (displayMode) {
        case 0: {
            console.debug('applying default chat');
            $('body').removeClass('bubblechat');
            $('body').removeClass('documentstyle');
            break;
        }
        case 1: {
            console.debug('applying bubblechat');
            $('body').addClass('bubblechat');
            $('body').removeClass('documentstyle');
            break;
        }
        case 2: {
            console.debug('applying document style');
            $('body').removeClass('bubblechat');
            $('body').addClass('documentstyle');
            break;
        }
    }
    emitThemeUpdated();
}

function applyToastrPosition() {
    if (!toastPositionClasses.includes(power_user.toastr_position)) {
        power_user.toastr_position = defaultToastPosition;
        console.warn(`applyToastrPosition: invalid toastr position, defaulting to ${defaultToastPosition}`);
    }

    toastr.options.positionClass = power_user.toastr_position;
    fixToastrForDialogs();
    $('#toastr_position').val(power_user.toastr_position);
    $(`#toastr_position option[value="${power_user.toastr_position}"]`).prop('selected', true);
    syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('toastr_position')));
}

function shouldForceAndroidFullWidthChatLayout() {
    // The LukerAndroid bridge is authoritative: when we're inside the app shell,
    // collapse sheld to full width so it doesn't render as a narrow desktop column
    // on WebView builds that mis-report viewport size.
    return typeof window !== 'undefined' && typeof window.LukerAndroid === 'object';
}

function getAppliedChatWidthValue() {
    return shouldForceAndroidFullWidthChatLayout() ? 100 : power_user.chat_width;
}

function applyChatWidth(type) {
    const appliedChatWidth = getAppliedChatWidthValue();

    if (type === 'forced') {
        let r = document.documentElement;
        r.style.setProperty('--sheldWidth', `${appliedChatWidth}vw`);
        $('#chat_width_slider').val(power_user.chat_width);
        //document.documentElement.style.setProperty('--sheldWidth', power_user.chat_width);
    } else {
        //this is to prevent the slider from updating page in real time
        $('#chat_width_slider').off('mouseup touchend').on('mouseup touchend', async () => {
            // This is a hack for Firefox to let it render before applying the block width.
            // Otherwise it takes the incorrect slider position with the new value AFTER the resizing.
            await delay(1);
            document.documentElement.style.setProperty('--sheldWidth', `${getAppliedChatWidthValue()}vw`);
            await delay(1);
        });
    }

    $('#chat_width_slider_counter').val(power_user.chat_width);
}

let syncingThemeColorPickersDepth = 0;

function syncColorPickerElementAttr(selector, colorValue) {
    syncingThemeColorPickersDepth += 1;
    try {
        $(selector).attr('color', colorValue);
    } finally {
        syncingThemeColorPickersDepth -= 1;
    }
}

function applyThemeColor(type) {
    if (!type) {
        for (const def of THEME_COLOR_PICKER_DEFS) {
            syncColorPickerElementAttr(def.selector, power_user[def.key]);
            applyThemeColor(def.type);
        }
        return;
    }
    if (type === 'main') {
        document.documentElement.style.setProperty('--SmartThemeBodyColor', power_user.main_text_color);
        const parenMatch = String(power_user.main_text_color || '').match(/\(([^)]+)\)/);
        if (parenMatch) {
            const color = parenMatch[1].split(',');
            document.documentElement.style.setProperty('--SmartThemeCheckboxBgColorR', color[0]);
            document.documentElement.style.setProperty('--SmartThemeCheckboxBgColorG', color[1]);
            document.documentElement.style.setProperty('--SmartThemeCheckboxBgColorB', color[2]);
            document.documentElement.style.setProperty('--SmartThemeCheckboxBgColorA', color[3] ?? '1');
        }
    }
    if (type === 'italics') {
        document.documentElement.style.setProperty('--SmartThemeEmColor', power_user.italics_text_color);
    }
    if (type === 'underline') {
        document.documentElement.style.setProperty('--SmartThemeUnderlineColor', power_user.underline_text_color);
    }
    if (type === 'quote') {
        document.documentElement.style.setProperty('--SmartThemeQuoteColor', power_user.quote_text_color);
    }
    /*     if (type === 'fastUIBG') {
            document.documentElement.style.setProperty('--SmartThemeFastUIBGColor', power_user.fastui_bg_color);
        } */
    if (type === 'blurTint') {
        document.documentElement.style.setProperty('--SmartThemeBlurTintColor', power_user.blur_tint_color);
        syncThemeChromeColors();
    }
    if (type === 'chatTint') {
        document.documentElement.style.setProperty('--SmartThemeChatTintColor', power_user.chat_tint_color);
    }
    if (type === 'userMesBlurTint') {
        document.documentElement.style.setProperty('--SmartThemeUserMesBlurTintColor', power_user.user_mes_blur_tint_color);
    }
    if (type === 'botMesBlurTint') {
        document.documentElement.style.setProperty('--SmartThemeBotMesBlurTintColor', power_user.bot_mes_blur_tint_color);
    }
    if (type === 'shadow') {
        document.documentElement.style.setProperty('--SmartThemeShadowColor', power_user.shadow_color);
    }
    if (type === 'border') {
        document.documentElement.style.setProperty('--SmartThemeBorderColor', power_user.border_color);
    }
    emitThemeUpdated();
}

function applyAllThemeSkinScalarsToDomAndUi() {
    applyThemeColor();
    applyBlurStrength();
    applyShadowWidth();
    applyNoShadows({ scrollChat: false });
}

function syncThemeActionControls() {
    const activeTheme = themeManager.getActiveTheme();
    const builtin = themeManager.isActiveThemeBuiltin();
    const editable = Boolean(activeTheme) && !builtin;
    const isDirty = editable && themeManager.hasUnsavedThemeDraft();

    const readonlyBadge = typeof document !== 'undefined' ? document.getElementById('ui_theme_readonly_badge') : null;
    if (readonlyBadge) {
        readonlyBadge.hidden = !builtin;
    }

    syncThemeRenameButtonState({ editable });

    const updateBtn = typeof document !== 'undefined' ? document.getElementById('ui-preset-update-button') : null;
    if (updateBtn) {
        updateBtn.hidden = !editable;
        updateBtn.classList.remove('disabled');
        updateBtn.dataset.dirty = String(isDirty);
        updateBtn.classList.toggle('luker-theme-update-dirty', isDirty);
        updateBtn.setAttribute('aria-disabled', String(!isDirty));
        const updateTitleKey = isDirty
            ? 'Save style changes to theme file'
            : 'No unsaved theme file changes';
        const translatedTitle = translate(updateTitleKey);
        updateBtn.setAttribute('data-i18n', `[title]${updateTitleKey}`);
        updateBtn.setAttribute('title', translatedTitle);
        updateBtn.setAttribute('aria-label', translatedTitle);
    }

    const deleteBtn = typeof document !== 'undefined' ? document.getElementById('ui-preset-delete-button') : null;
    if (deleteBtn) {
        deleteBtn.hidden = !editable;
        deleteBtn.classList.remove('disabled');
        deleteBtn.setAttribute('aria-disabled', String(!editable));
    }

    const colorPickerBlock = typeof document !== 'undefined' ? document.getElementById('color-picker-block') : null;
    if (colorPickerBlock) {
        colorPickerBlock.dataset.readonly = String(!editable);
        for (const picker of colorPickerBlock.querySelectorAll('toolcool-color-picker')) {
            picker.toggleAttribute('disabled', !editable);
            picker.setAttribute('aria-disabled', String(!editable));
            if (!editable) {
                picker.setAttribute('tabindex', '-1');
                if (/** @type {any} */ (picker).state?.isPopupVisible) {
                    /** @type {any} */ (picker).state.isPopupVisible = false;
                }
            } else {
                picker.removeAttribute('tabindex');
            }
            const shadowBtn = picker.shadowRoot?.querySelector?.('button');
            if (shadowBtn) {
                shadowBtn.disabled = !editable;
                shadowBtn.tabIndex = editable ? 0 : -1;
            }
        }
    }

    const blurDisabled = !editable || Boolean(power_user.fast_ui_mode);
    $('#blur-strength-block').css('opacity', power_user.fast_ui_mode ? '0.2' : (!editable ? '0.58' : '1'));
    $('#blur_strength, #blur_strength_counter').prop('disabled', blurDisabled);

    const shadowDisabled = !editable || Boolean(power_user.noShadows);
    $('#shadow-width-block').css('opacity', power_user.noShadows ? '0.2' : (!editable ? '0.58' : '1'));
    $('#shadow_width, #shadow_width_counter').prop('disabled', shadowDisabled);
    $('#noShadowsmode').prop('disabled', !editable);

    $('#customCSS_builtin_notice').toggleClass('displayNone', !builtin);
    customCssEditorController.setReadOnly(!editable);
    $('#customCSS_maximize').toggleClass('displayNone', !editable);
    renderCustomCssDraftNotice();
}

function applyCustomCSS() {
    // Only an explicit false turns it off, so settings saved before the toggle existed keep their CSS
    const enabled = power_user.custom_css_enabled !== false;
    const cssText = power_user.custom_css;
    const editorCss = themeManager.isActiveThemeBuiltin()
        ? themeManager.getActiveThemeBaseCss()
        : cssText;
    $('#customCSSEnabled').prop('checked', enabled);
    customCssEditorController.setValue(editorCss, { resetHistory: true });
    themeManager.applyCustomStyleTag(enabled ? cssText : '');
    refreshComposerDraftLayout();
    syncThemeActionControls();
    syncNativeSystemBarsColor();
    emitThemeUpdated();
}

/**
 * Turns the Custom CSS on or off without changing its text.
 * @param {boolean} enabled Whether the Custom CSS is applied
 */
function setCustomCssEnabled(enabled) {
    power_user.custom_css_enabled = !!enabled;
    saveSettingsDebounced();
    applyCustomCSS();
}

function applyBlurStrength() {
    const blurStrength = Number(power_user.blur_strength);
    const hasBlur = Number.isFinite(blurStrength) && blurStrength > 0;
    document.documentElement.style.setProperty('--blurStrength', String(power_user.blur_strength));
    document.documentElement.style.setProperty('--SmartThemeBackdropFilter', hasBlur ? 'blur(var(--SmartThemeBlurStrength))' : 'none');
    document.documentElement.style.setProperty('--SmartThemeBackdropFilter2x', hasBlur ? 'blur(calc(var(--SmartThemeBlurStrength) * 2))' : 'none');
    $('#blur_strength_counter').val(power_user.blur_strength);
    $('#blur_strength').val(power_user.blur_strength);
    emitThemeUpdated();
}

function applyShadowWidth() {
    document.documentElement.style.setProperty('--shadowWidth', String(power_user.shadow_width));
    $('#shadow_width_counter').val(power_user.shadow_width);
    $('#shadow_width').val(power_user.shadow_width);
    emitThemeUpdated();
}

function applyFontScale(type) {
    //this is to allow forced setting on page load, theme swap, etc
    if (type === 'forced') {
        document.documentElement.style.setProperty('--fontScale', String(power_user.font_scale));
        refreshComposerDraftLayout();
        refreshTypographySizeReadout();
    } else {
        //this is to prevent the slider from updating page in real time
        $('#font_scale').off('mouseup touchend').on('mouseup touchend', () => {
            document.documentElement.style.setProperty('--fontScale', String(power_user.font_scale));
            refreshComposerDraftLayout();
            refreshTypographySizeReadout();
        });
    }

    $('#font_scale_counter').val(power_user.font_scale);
    $('#font_scale').val(power_user.font_scale);
}

/**
 * Checks if the chat needs to be reloaded to apply media display settings.
 * @returns {boolean} True if the chat needs reload to apply media display settings
 */
function isMediaDisplayReloadNeeded() {
    // A user is not currently in a chat.
    const chatId = getCurrentChatId();
    if (!chatId) {
        return false;
    }

    const firstDisplayedIndex = getFirstDisplayedMessageId();
    const hasUnprocessedMediaMessages = chat.some((message, index) => {
        // Skip messages that are not currently displayed
        if (index < firstDisplayedIndex) {
            return false;
        }
        const hasMediaAttachments = Array.isArray(message?.extra?.media) && message.extra.media.length > 0;
        const lacksMediaDisplay = !message?.extra?.media_display;
        return hasMediaAttachments && lacksMediaDisplay;
    });

    return hasUnprocessedMediaMessages;
}

let applyThemeSeq = 0;

async function applyTheme(name, { source = undefined, forceRefresh = false } = {}) {
    const seq = ++applyThemeSeq;
    const restoreActiveBuiltinStylesheet = async () => {
        if (seq !== applyThemeSeq) return;
        const activeTheme = themeManager.getActiveTheme();
        try {
            await themeManager.mountBuiltinStylesheet(activeTheme?.builtin ? activeTheme.builtin_stylesheet : '');
        } catch (restoreErr) {
            console.error('Failed to restore active built-in theme stylesheet:', restoreErr);
        }
    };
    let theme;
    try {
        if (seq !== applyThemeSeq) {
            return false;
        }
        theme = await themeManager.ensureThemeLoaded(name, { source, forceRefresh });
    } catch (error) {
        await restoreActiveBuiltinStylesheet();
        throw error;
    }
    if (seq !== applyThemeSeq) {
        return false;
    }

    if (!theme) {
        await restoreActiveBuiltinStylesheet();
        return false;
    }

    try {
        await themeManager.mountBuiltinStylesheet(theme.builtin ? theme.builtin_stylesheet : '');
    } catch (error) {
        await restoreActiveBuiltinStylesheet();
        throw error;
    }
    if (seq !== applyThemeSeq) {
        return false;
    }

    themeManager.setActiveTheme(theme);
    syncThemeSourceSetting(theme.name, theme.source);

    reconcileActiveThemeDraft();
    applyAllThemeSkinScalarsToDomAndUi();
    applyChatDisplay();
    applyAvatarStyle();
    applyCustomCSS();
    const themeKey = themeManager.getThemeKey(theme.name, theme.source);
    syncThemePalettes(themeKey, normalizeThemePalettes(theme.palettes), { legacyThemeName: theme.name, notify: false });
    syncThemeAppearance(themeKey);
    syncThemeChromeColors();

    console.log('theme applied: ' + name);
    return true;
}

let movingUIPresetSelectionToken = 0;
let contextPresetSelectionToken = 0;
let allContextPresetsHydratePromise = null;

export async function ensureAllContextPresetsHydrated({ concurrency } = {}) {
    if (!context_presets.some(isSummaryResourceEntry)) {
        return;
    }
    if (!allContextPresetsHydratePromise) {
        allContextPresetsHydratePromise = hydrateSummaryTemplateList(context_presets, {
            readDocument: (name, opts) => readPresetDocument('context', name, opts),
            concurrency,
        }).finally(() => {
            allContextPresetsHydratePromise = null;
        });
    }
    await allContextPresetsHydratePromise;
}

async function applyMovingUIPreset(name) {
    const selectionToken = ++movingUIPresetSelectionToken;
    let movingUIPresetIndex = movingUIPresets.findIndex(x => x.name == name);
    let movingUIPreset = movingUIPresetIndex !== -1 ? movingUIPresets[movingUIPresetIndex] : null;

    if (!movingUIPreset) {
        return;
    }

    if (isSummaryResourceEntry(movingUIPreset)) {
        try {
            const hydrated = await readNamedDocument('movingUI', movingUIPreset.name);
            if (selectionToken !== movingUIPresetSelectionToken) {
                return;
            }
            if (!hydrated) {
                return;
            }
            movingUIPresetIndex = movingUIPresets.findIndex(x => x.name == movingUIPreset.name);
            if (movingUIPresetIndex !== -1) {
                movingUIPresets[movingUIPresetIndex] = hydrated;
            }
            movingUIPreset = hydrated;
        } catch (error) {
            console.error(`Failed to load MovingUI preset "${name}"`, error);
            toastr.error(t`Failed to load preset.`);
            return;
        }
    }

    await resetMovablePanels('quiet');
    if (selectionToken !== movingUIPresetSelectionToken) {
        return;
    }

    power_user.movingUIState = movingUIPreset.movingUIState;


    console.log('MovingUI Preset applied: ' + name);
    loadMovingUIState();
    saveSettingsDebounced();
}

/**
 * Register a function to be executed when the debug menu is opened.
 * @param {string} functionId Unique ID for the function.
 * @param {string} name Name of the function.
 * @param {string} description Description of the function.
 * @param {function} func Function to be executed.
 */
export function registerDebugFunction(functionId, name, description, func) {
    debug_functions.push({ functionId, name, description, func });
}

async function showDebugMenu() {
    const template = await renderTemplateAsync('debug', { functions: debug_functions });
    callGenericPopup(template, POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true });
}

export function applyPowerUserSettings() {
    setFrontendConsoleDebugLoggingEnabled(power_user.frontend_debug_logging, { announce: false });
    // Do NOT push power_user.android_debug_recording down to native here.
    // The native side owns this pref (LukerAndroidDebugConfig) and we
    // read it back to keep the JS setting and checkbox honest — pushing
    // would silently disable recording after a renderer crash that
    // happens before saveSettingsDebounced() flushes the enable action
    // to settings.json.
    const nativeDebugPref = getAndroidDebugRecordingActualState();
    if (nativeDebugPref !== null) {
        power_user.android_debug_recording = nativeDebugPref;
        // loadPowerUserSettings already reflected the stale JS value into
        // the checkbox before us — overwrite it so the UI matches the
        // native truth (and next saveSettingsDebounced writes the truth
        // back to settings.json instead of resurrecting the stale value).
        setDebugMenuToggleState('toggle-android-debug-recording', nativeDebugPref);
    }
    const activeTheme = themeManager.getActiveTheme();
    const activeThemeName = activeTheme?.name || power_user.theme || '';
    const activeThemeKey = getActiveThemeKey();
    void themeManager.mountBuiltinStylesheet(activeTheme?.builtin ? activeTheme.builtin_stylesheet : '');
    reconcileActiveThemeDraft();
    switchUiMode();
    applyFontScale('forced');
    applyAllThemeSkinScalarsToDomAndUi();
    syncExternalLinkPolicyUi();
    applyChatWidth('forced');
    applyChatDisplay();
    applyAvatarStyle();
    applyCustomCSS();
    syncThemePalettes(activeThemeKey, power_user.palettes, { legacyThemeName: activeThemeName, notify: false });
    syncThemeAppearance(activeThemeKey);
    void loadUserFonts().catch((error) => {
        console.error('[Fonts] Failed to load custom font library:', error);
    });
    syncThemeChromeColors();
    switchMovingUI();
    switchHotswap();
    switchTimer();
    switchTimestamps();
    switchIcons();
    switchMesIDDisplay();
    switchHideChatAvatars();
    switchTokenCount();
    switchMessageActions();
    switchSwipeNumAllMessages();
    switchExpandComposerOnLongDraft();
}

export function applyStylePins() {
    try {
        const existingPins = document.querySelector('#chat > .style-pins');
        if (existingPins) {
            existingPins.remove();
        }

        if (!power_user.pin_styles) {
            return;
        }

        const firstDisplayed = getFirstDisplayedMessageId();
        if (firstDisplayed === 0 || !isFinite(firstDisplayed)) {
            return;
        }

        const chatElement = document.getElementById('chat');
        if (!chatElement) {
            return;
        }

        const firstMessage = chat[0];
        if (!firstMessage) {
            return;
        }

        const formattedMessage = messageFormatting(firstMessage.mes, firstMessage.name, firstMessage.is_system, firstMessage.is_user, 0, {}, false);
        const htmlElement = document.createElement('div');
        htmlElement.innerHTML = formattedMessage;

        const styleTags = htmlElement.querySelectorAll('style');
        if (styleTags.length === 0) {
            return;
        }

        const pinsElement = document.createElement('div');
        pinsElement.classList.add('style-pins');
        pinsElement.append(...Array.from(styleTags));
        chatElement.prepend(pinsElement);
    } catch (error) {
        console.error('Error applying style pins:', error);
    }
}

function getExampleMessagesBehavior() {
    if (power_user.strip_examples) {
        return 'strip';
    }

    if (power_user.pin_examples) {
        return 'keep';
    }

    return 'normal';
}

//MARK: loadPowerUser

/**
 * Normalizes a persisted tokenizer value to a selectable tokenizer type.
 * @param {unknown} tokenizer Persisted tokenizer value.
 * @returns {number} Normalized tokenizer type.
 */
function normalizePowerUserTokenizer(tokenizer) {
    const tokenizerType = Number(tokenizer);
    if (tokenizerType === tokenizers.OPENAI) {
        return tokenizers.GPT2;
    }
    if (!Number.isInteger(tokenizerType) || !isSelectableTokenizer(tokenizerType)) {
        return tokenizers.BEST_MATCH;
    }
    return tokenizerType;
}

export async function loadPowerUserSettings(settings, data) {
    accountsEnabledHint = Boolean(data?.enable_accounts);
    const defaultStscript = JSON.parse(JSON.stringify(power_user.stscript));
    initTokenizerSelects();
    // Load from settings.json
    if (settings.power_user !== undefined) {
        // Migrate old preference to a new setting
        if (settings.power_user.click_to_edit === undefined && settings.power_user.chat_display === chat_styles.DOCUMENT) {
            settings.power_user.click_to_edit = true;
        }
        if (Object.hasOwn(settings.power_user, 'auto_sort_tags') && !Object.hasOwn(settings.power_user, 'tag_sort_mode')) {
            settings.power_user.tag_sort_mode = settings.power_user.auto_sort_tags ? tag_sort_mode.ALPHABETICAL : tag_sort_mode.MANUAL;
            delete settings.power_user.auto_sort_tags;
        }
        if (Object.hasOwn(settings.power_user, 'tokenizer')) {
            const tokenizer = normalizePowerUserTokenizer(settings.power_user.tokenizer);
            if (!Object.hasOwn(settings.power_user, 'counting_tokenizer')) {
                settings.power_user.counting_tokenizer = tokenizer;
            }
            if (!Object.hasOwn(settings.power_user, 'encoding_tokenizer')) {
                settings.power_user.encoding_tokenizer = tokenizer;
            }
            delete settings.power_user.tokenizer;
        }
        const powerUserSnapshot = { ...settings.power_user };
        delete powerUserSnapshot.custom_css;
        delete powerUserSnapshot.palettes;
        for (const key of THEME_SKIN_SCALAR_KEYS) {
            delete powerUserSnapshot[key];
        }
        for (const key of THEME_LAYOUT_DEFAULT_KEYS) {
            delete powerUserSnapshot[key];
        }
        Object.assign(power_user, powerUserSnapshot);
    }
    power_user.theme_overrides = normalizeThemeOverridesMap(power_user.theme_overrides);
    power_user.message_complete_notification_detail_mode = normalizeMessageNotificationDetailMode(power_user.message_complete_notification_detail_mode);
    power_user.luker_onboarding_completed = normalizeOnboardingCompleted(power_user.luker_onboarding_completed);
    power_user.impersonate = normalizeImpersonateSettings(power_user.impersonate);

    if (power_user.stscript === undefined) {
        power_user.stscript = defaultStscript;
    } else {
        if (power_user.stscript.autocomplete === undefined) {
            power_user.stscript.autocomplete = defaultStscript.autocomplete;
        } else {
            if (power_user.stscript.autocomplete.state === undefined) {
                power_user.stscript.autocomplete.state = defaultStscript.autocomplete.state;
            }
            if (power_user.stscript.autocomplete.width === undefined) {
                power_user.stscript.autocomplete.width = defaultStscript.autocomplete.width;
            }
            if (power_user.stscript.autocomplete.font === undefined) {
                power_user.stscript.autocomplete.font = defaultStscript.autocomplete.font;
            }
            if (power_user.stscript.autocomplete.style === undefined) {
                power_user.stscript.autocomplete.style = power_user.stscript.autocomplete_style || defaultStscript.autocomplete.style;
            }
            if (power_user.stscript.autocomplete.select === undefined) {
                power_user.stscript.autocomplete.select = defaultStscript.autocomplete.select;
            }
            if (power_user.stscript.autocomplete.showInAllMacroFields === undefined) {
                power_user.stscript.autocomplete.showInAllMacroFields = defaultStscript.autocomplete.showInAllMacroFields;
            }
        }
        if (power_user.stscript.parser === undefined) {
            power_user.stscript.parser = defaultStscript.parser;
        } else if (power_user.stscript.parser.flags === undefined) {
            power_user.stscript.parser.flags = defaultStscript.parser.flags;
        }

        // Cleanup old flags
        delete power_user.stscript.autocomplete_style;
    }

    if (power_user.theme_source !== 'builtin' && power_user.theme_source !== 'user') {
        delete power_user.theme_source;
    }

    themeManager.hydrateFromSettingsData(data);
    let activeTheme = null;
    if (power_user.theme) {
        const requestedSource = power_user.theme_source;
        activeTheme = await themeManager.ensureThemeLoaded(power_user.theme, { source: requestedSource });
        if (!activeTheme && requestedSource && !themeManager.hasTheme(power_user.theme, requestedSource)) {
            const fallbackSource = requestedSource === 'user' ? 'builtin' : 'user';
            if (themeManager.hasTheme(power_user.theme, fallbackSource)) {
                activeTheme = await themeManager.ensureThemeLoaded(power_user.theme, { source: fallbackSource });
            }
        }
    }
    themeManager.setActiveTheme(activeTheme);
    if (activeTheme) {
        const prevThemeSource = power_user.theme_source;
        syncThemeSourceSetting(activeTheme.name, activeTheme.source);
        if (power_user.theme_source !== prevThemeSource) {
            saveSettingsDebounced();
        }
        if (activeTheme.builtin && activeTheme.builtin_stylesheet) {
            await themeManager.mountBuiltinStylesheet(activeTheme.builtin_stylesheet);
        }
    } else if (power_user.theme) {
        const hadThemeSource = Object.hasOwn(power_user, 'theme_source');
        delete power_user.theme_source;
        if (hadThemeSource) {
            saveSettingsDebounced();
        }
        toastr.warning(
            t`Theme "${power_user.theme}" was not found. If you use cross-device sync, check that the "Themes" category is enabled.`,
            t`Theme not found`,
            { preventDuplicates: true },
        );
    }

    if (data.movingUIPresets !== undefined) {
        movingUIPresets = data.movingUIPresets;
    }


    if (data.context !== undefined) {
        context_presets = data.context;
    }

    if (typeof power_user.waifuMode !== 'boolean') {
        power_user.waifuMode = false;
    }

    if (typeof power_user.chat_width !== 'number') {
        power_user.chat_width = 50;
    }

    power_user.counting_tokenizer = normalizePowerUserTokenizer(power_user.counting_tokenizer);
    power_user.encoding_tokenizer = normalizePowerUserTokenizer(power_user.encoding_tokenizer);

    // Clean up old/legacy settings
    if (power_user.import_card_tags !== undefined) {
        power_user.tag_import_setting = power_user.import_card_tags ? tag_import_setting.ASK : tag_import_setting.NONE;
        delete power_user.import_card_tags;
    }

    if (power_user?.instruct?.derived === true) {
        power_user.instruct_derived = true;
        delete power_user.instruct.derived;
    }

    // Reset the saved chat template hash
    power_user.chat_template_hash = '';

    $('#single_line').prop('checked', power_user.single_line);
    $('#relaxed_api_urls').prop('checked', power_user.relaxed_api_urls);
    $('#world_import_dialog').prop('checked', power_user.world_import_dialog);
    $('#enable_auto_select_input').prop('checked', power_user.enable_auto_select_input);
    $('#enable_md_hotkeys').prop('checked', power_user.enable_md_hotkeys);
    $('#trim_spaces').prop('checked', power_user.trim_spaces);
    $('#continue_on_send').prop('checked', power_user.continue_on_send);
    $('#quick_continue').prop('checked', power_user.quick_continue);
    $('#quick_impersonate').prop('checked', power_user.quick_impersonate);
    $('#mes_continue').css('display', power_user.quick_continue ? '' : 'none');
    $('#mes_impersonate').css('display', power_user.quick_impersonate ? '' : 'none');
    syncImpersonateSettingsUi({
        context: globalThis.Luker?.getContext?.() ?? null,
        powerUser: power_user,
    });
    $('#gestures-checkbox').prop('checked', power_user.gestures);
    $('#gestures-checkbox').closest('label.checkbox_label').toggle(isMobile());
    $('#arrow-key-swipes').prop('checked', power_user.arrow_key_swipes);
    $('#arrow-key-swipes').closest('label.checkbox_label').toggle(!isMobile());
    $('#auto_swipe').prop('checked', power_user.auto_swipe);
    $('#auto_swipe_minimum_length').val(power_user.auto_swipe_minimum_length);
    $('#auto_swipe_blacklist').val(power_user.auto_swipe_blacklist.join(', '));
    $('#auto_swipe_blacklist_threshold').val(power_user.auto_swipe_blacklist_threshold);
    $('#custom_stopping_strings').val(power_user.custom_stopping_strings);
    $('#custom_stopping_strings_macro').prop('checked', power_user.custom_stopping_strings_macro);
    $('#fuzzy_search_checkbox').prop('checked', power_user.fuzzy_search);
    $('#persona_show_notifications').prop('checked', power_user.persona_show_notifications);
    $('#persona_allow_multi_connections').prop('checked', power_user.persona_allow_multi_connections);
    $('#persona_auto_lock').prop('checked', power_user.persona_auto_lock);
    $('#encode_tags').prop('checked', power_user.encode_tags);
    $('#experimental_macro_engine').prop('checked', power_user.experimental_macro_engine);
    $('#example_messages_behavior').val(getExampleMessagesBehavior());
    $(`#example_messages_behavior option[value="${getExampleMessagesBehavior()}"]`).prop('selected', true);
    $('#instruct_derived').parent().find('i').toggleClass('toggleEnabled', !!power_user.instruct_derived);
    $('#context_derived').parent().find('i').toggleClass('toggleEnabled', !!power_user.context_derived);
    $('#context_size_derived').prop('checked', !!power_user.context_size_derived);

    setDebugMenuToggleState('toggle-frontend-debug-log', power_user.frontend_debug_logging);
    setDebugMenuToggleState('toggle-android-debug-recording', !!power_user.android_debug_recording);
    if (!isAndroidDebugTrailAvailable()) {
        document.documentElement.classList.add('luker-no-android');
    }
    setDebugMenuToggleState('toggle-self-profiling', power_user.self_profiling_enabled);
    $('#console_log_prompts').prop('checked', power_user.console_log_prompts);
    $('#request_token_probabilities').prop('checked', power_user.request_token_probabilities);
    $('#show_group_chat_queue').prop('checked', power_user.show_group_chat_queue);
    $('#auto_fix_generated_markdown').prop('checked', power_user.auto_fix_generated_markdown);
    syncAutoScrollSettingsUi();
    $('#bogus_folders').prop('checked', power_user.bogus_folders);
    $('#zoomed_avatar_magnification').prop('checked', power_user.zoomed_avatar_magnification);
    $(`#tokenizer option[value="${power_user.counting_tokenizer}"]`).prop('selected', true);
    $(`#encoding_tokenizer option[value="${power_user.encoding_tokenizer}"]`).prop('selected', true);
    $(`#send_on_enter option[value=${power_user.send_on_enter}]`).prop('selected', true);
    $('#confirm_message_delete').prop('checked', power_user.confirm_message_delete !== undefined ? !!power_user.confirm_message_delete : true);
    $('#spoiler_free_mode').prop('checked', power_user.spoiler_free_mode);
    $('#collapse-newlines-checkbox').prop('checked', power_user.collapse_newlines);
    $('#always-force-name2-checkbox').prop('checked', power_user.always_force_name2);
    $('#trim_sentences_checkbox').prop('checked', power_user.trim_sentences);
    $('#disable_group_trimming').prop('checked', power_user.disable_group_trimming);
    $('#markdown_escape_strings').val(power_user.markdown_escape_strings);
    $('#fast_ui_mode').prop('checked', power_user.fast_ui_mode);
    $('#waifuMode').prop('checked', power_user.waifuMode);
    $('#movingUImode').prop('checked', power_user.movingUI);
    $('#noShadowsmode').prop('checked', power_user.noShadows);
    $('#start_reply_with').text(power_user.user_prompt_bias);
    $('#chat-show-reply-prefix-checkbox').prop('checked', power_user.show_user_prompt_bias);
    $('#auto_continue_enabled').prop('checked', power_user.auto_continue.enabled);
    $('#auto_continue_allow_chat_completions').prop('checked', power_user.auto_continue.allow_chat_completions);
    $('#auto_continue_target_length').val(power_user.auto_continue.target_length);
    $('#play_message_sound').prop('checked', power_user.play_message_sound);
    $('#play_sound_unfocused').prop('checked', power_user.play_sound_unfocused);
    syncMessageNotificationUi();
    $('#never_resize_avatars').prop('checked', power_user.never_resize_avatars);
    $('#fast_token_preview').prop('checked', power_user.fast_token_preview);
    $('#show_card_avatar_urls').prop('checked', power_user.show_card_avatar_urls);
    $('#auto_save_msg_edits').prop('checked', power_user.auto_save_msg_edits);
    $('#allow_name1_display').prop('checked', power_user.allow_name1_display);
    $('#allow_name2_display').prop('checked', power_user.allow_name2_display);
    //$("#removeXML").prop("checked", power_user.removeXML);
    $('#hotswapEnabled').prop('checked', power_user.hotswap_enabled);
    $('#immersiveKeepTopBar').prop('checked', power_user.immersive_mode_keep_top_bar);
    syncMobileKeepAliveUi();
    $('#messageTimerEnabled').prop('checked', power_user.timer_enabled);
    $('#messageTimestampsEnabled').prop('checked', power_user.timestamps_enabled);
    $('#messageModelIconEnabled').prop('checked', power_user.timestamp_model_icon);
    $('#mesIDDisplayEnabled').prop('checked', power_user.mesIDDisplay_enabled);
    $('#hideChatAvatarsEnabled').prop('checked', power_user.hideChatAvatars_enabled);
    $('#prefer_character_prompt').prop('checked', power_user.prefer_character_prompt);
    $('#prefer_character_jailbreak').prop('checked', power_user.prefer_character_jailbreak);
    $('#enableZenSliders').prop('checked', power_user.enableZenSliders).trigger('input');
    $('#enableLabMode').prop('checked', power_user.enableLabMode).trigger('input', { fromInit: true });
    setSelfProfilerPreference(!!power_user.self_profiling_enabled);
    void syncSelfProfilerEnabled(!!power_user.self_profiling_enabled);
    $('#avatar_style').val(String(power_user.avatar_style));
    $('#chat_display').val(String(power_user.chat_display));
    $(`#toastr_position option[value=${power_user.toastr_position}]`).prop('selected', true).trigger('change');
    $('#chat_width_slider').val(power_user.chat_width);
    $('#token_padding').val(power_user.token_padding);
    $('#aux_field').val(power_user.aux_field);
    $('#tag_import_setting').val(power_user.tag_import_setting);

    $('#stscript_autocomplete_state').val(power_user.stscript.autocomplete.state).trigger('input');
    $('#stscript_autocomplete_autoHide').prop('checked', power_user.stscript.autocomplete.autoHide ?? false).trigger('input');
    $('#stscript_autocomplete_showInAllMacroFields').prop('checked', power_user.stscript.autocomplete.showInAllMacroFields ?? false).trigger('input');
    $('#stscript_matching').val(power_user.stscript.matching ?? 'fuzzy');
    $('#stscript_autocomplete_style').val(power_user.stscript.autocomplete.style ?? 'theme');
    document.body.setAttribute('data-stscript-style', power_user.stscript.autocomplete.style);
    $('#stscript_autocomplete_select').val(power_user.stscript.autocomplete.select ?? (AUTOCOMPLETE_SELECT_KEY.TAB + AUTOCOMPLETE_SELECT_KEY.ENTER));
    $('#stscript_parser_flag_strict_escaping').prop('checked', power_user.stscript.parser.flags[PARSER_FLAG.STRICT_ESCAPING] ?? false);
    $('#stscript_parser_flag_replace_getvar').prop('checked', power_user.stscript.parser.flags[PARSER_FLAG.REPLACE_GETVAR] ?? false);
    $('#stscript_autocomplete_font_scale').val(power_user.stscript.autocomplete.font.scale ?? defaultStscript.autocomplete.font.scale);
    $('#stscript_autocomplete_font_scale_counter').val(power_user.stscript.autocomplete.font.scale ?? defaultStscript.autocomplete.font.scale);
    document.body.style.setProperty('--ac-font-scale', power_user.stscript.autocomplete.font.scale ?? defaultStscript.autocomplete.font.scale.toString());
    $('#stscript_autocomplete_width_left').val(power_user.stscript.autocomplete.width.left ?? AUTOCOMPLETE_WIDTH.CHAT);
    document.querySelector('#stscript_autocomplete_width_left')?.dispatchEvent(new Event('input', { bubbles: true }));
    $('#stscript_autocomplete_width_right').val(power_user.stscript.autocomplete.width.right ?? AUTOCOMPLETE_WIDTH.CHAT);
    document.querySelector('#stscript_autocomplete_width_right')?.dispatchEvent(new Event('input', { bubbles: true }));

    $('#restore_user_input').prop('checked', power_user.restore_user_input);

    $('#chat_truncation').val(power_user.chat_truncation);
    $('#chat_truncation_counter').val(power_user.chat_truncation);

    $('#streaming_fps').val(power_user.streaming_fps);
    $('#streaming_fps_counter').val(power_user.streaming_fps);

    $('#smooth_streaming').prop('checked', power_user.smooth_streaming);
    $('#smooth_streaming_no_think').prop('checked', power_user.smooth_streaming_no_think);
    $('#smooth_streaming_speed').val(power_user.smooth_streaming_speed);

    $('#stream_fade_in').prop('checked', power_user.stream_fade_in);

    $('#font_scale').val(power_user.font_scale);
    $('#font_scale_counter').val(power_user.font_scale);

    $('#blur_strength').val(power_user.blur_strength);
    $('#blur_strength_counter').val(power_user.blur_strength);

    $('#shadow_width').val(power_user.shadow_width);
    $('#shadow_width_counter').val(power_user.shadow_width);

    for (const def of THEME_COLOR_PICKER_DEFS) {
        syncColorPickerElementAttr(def.selector, power_user[def.key]);
    }
    $('#reduced_motion').prop('checked', power_user.reduced_motion);
    $('#auto-connect-checkbox').prop('checked', power_user.auto_connect);
    $('#auto-load-chat-checkbox').prop('checked', power_user.auto_load_chat);
    $('#forbid_external_media').prop('checked', power_user.forbid_external_media);
    $('#message_media_lazy_load').prop('checked', power_user.message_media_lazy_load);
    $('#pin_styles').prop('checked', power_user.pin_styles);
    $('#click_to_edit').prop('checked', power_user.click_to_edit);
    $('#media_display').val(power_user.media_display);
    $('#image_overswipe').val(power_user.image_overswipe);

    renderThemeSelectOptions(power_user.theme, activeTheme?.source ?? power_user.theme_source);

    for (const movingUIPreset of movingUIPresets) {
        const option = document.createElement('option');
        option.value = movingUIPreset.name;
        option.innerText = movingUIPreset.name;
        option.selected = movingUIPreset.name == power_user.movingUIPreset;
        $('#movingUIPresets').append(option);
    }
    syncLukerSelectsIn(document.getElementById('user-settings-block'));


    $(`#character_sort_order option[data-order="${power_user.sort_order}"][data-field="${power_user.sort_field}"]`).prop('selected', true);
    switchReducedMotion();
    switchCompactInputArea();
    switchExpandComposerOnLongDraft();
    reloadMarkdownProcessor();
    await loadInstructMode(data);
    await loadContextSettings();
    await loadSystemPrompts(data);
    await loadReasoningTemplates(data);
    loadMaxContextUnlocked();
    switchWaifuMode({ scrollChat: false });
    switchSpoilerMode();
    loadMovingUIState();
    loadCharListState();
    toggleMDHotkeyIconDisplay();
    applyToastrPosition();

    if (power_user.immersive_mode_last_state) {
        const alreadyOn = document.body.classList.contains('luker-immersive-mode');
        if (!alreadyOn) {
            void setImmersiveMode(true, { useFullscreen: false, persist: false });
        }
    }
}

function toggleMDHotkeyIconDisplay() {
    if (power_user.enable_md_hotkeys) {
        $('.mdhotkey_location').each(function () {
            $(this).parent().append('<i class="fa-brands fa-markdown mdhotkey_icon"></i>');
        });
    } else {
        $('.mdhotkey_icon').remove();
    }
}

function loadCharListState() {
    document.body.classList.toggle('charListGrid', power_user.charListGrid);
}

export function loadMovingUIState() {
    if (!isMobile()
        && power_user.movingUIState
        && power_user.movingUI === true) {
        console.debug('loading movingUI state');
        for (var elmntName of Object.keys(power_user.movingUIState)) {
            var elmntState = power_user.movingUIState[elmntName];
            try {
                var elmnt = $('#' + $.escapeSelector(elmntName));
                if (elmnt.length) {
                    console.debug(`loading state for ${elmntName}`);
                    elmnt.css(elmntState);
                } else {
                    console.debug(`skipping ${elmntName} because it doesn't exist in the DOM`);
                }
            } catch (err) {
                console.debug(`error occurred while processing ${elmntName}: ${err}`);
            }
        }
    } else {
        console.debug('skipping movingUI state load');
        return;
    }
}

function loadMaxContextUnlocked() {
    $('#max_context_unlocked').prop('checked', power_user.max_context_unlocked);
    $('#max_context_unlocked').on('change', function () {
        power_user.max_context_unlocked = !!$(this).prop('checked');
        switchMaxContextSize();
        saveSettingsDebounced();
    });
    switchMaxContextSize();
}

function switchMaxContextSize() {
    const elements = [
        $('#max_context'),
        $('#max_context_counter'),
        $('#rep_pen_range'),
        $('#rep_pen_range_counter'),
        $('#rep_pen_range_textgenerationwebui'),
        $('#rep_pen_range_counter_textgenerationwebui'),
        $('#dry_penalty_last_n_textgenerationwebui'),
        $('#dry_penalty_last_n_counter_textgenerationwebui'),
        $('#rep_pen_decay_textgenerationwebui'),
        $('#rep_pen_decay_counter_textgenerationwebui'),
    ];
    const maxValue = power_user.max_context_unlocked ? MAX_CONTEXT_UNLOCKED : MAX_CONTEXT_DEFAULT;
    const minValue = power_user.max_context_unlocked ? maxContextMin : maxContextMin;
    const steps = power_user.max_context_unlocked ? unlockedMaxContextStep : maxContextStep;
    $('#rep_pen_range_textgenerationwebui_zenslider').remove(); //unsure why, but this is necessary.
    $('#dry_penalty_last_n_textgenerationwebui_zenslider').remove();
    $('#rep_pen_decay_textgenerationwebui_zenslider').remove();
    for (const element of elements) {
        const id = element.attr('id');
        element.attr('max', maxValue);

        if (typeof id === 'string' && id?.indexOf('max_context') !== -1) {
            element.attr('min', minValue);
            element.attr('step', steps); //only change setps for max context, because rep pen range needs step of 1 due to important values of -1 and 0
        }
        const value = Number(element.val());

        if (value >= maxValue) {
            element.val(maxValue).trigger('input');
        }
    }

    const maxAmountGen = power_user.max_context_unlocked ? MAX_RESPONSE_UNLOCKED : MAX_RESPONSE_DEFAULT;
    $('#amount_gen').attr('max', maxAmountGen);
    $('#amount_gen_counter').attr('max', maxAmountGen);

    if (Number($('#amount_gen').val()) >= maxAmountGen) {
        $('#amount_gen').val(maxAmountGen).trigger('input');
    }

    if (power_user.enableZenSliders) {
        $('#max_context_zenslider').remove();
        CreateZenSliders($('#max_context'));
        $('#rep_pen_range_textgenerationwebui_zenslider').remove();
        CreateZenSliders($('#rep_pen_range_textgenerationwebui'));
        $('#dry_penalty_last_n_textgenerationwebui_zenslider').remove();
        CreateZenSliders($('#dry_penalty_last_n_textgenerationwebui'));
        $('#rep_pen_decay_textgenerationwebui_zenslider').remove();
        CreateZenSliders($('#rep_pen_decay_textgenerationwebui'));
    }
}

// Fetch a compiled object of all preset settings
export function getContextSettings() {
    let compiledSettings = {};

    contextControls.forEach((control) => {
        let value = control.isGlobalSetting ? power_user[control.property] : power_user.context[control.property];

        // Force to a boolean if the setting is a checkbox
        if (control.isCheckbox) {
            value = !!value;
        }

        compiledSettings[control.property] = value;
    });

    return compiledSettings;
}

// TODO: Maybe add a refresh button to reset settings to preset
// TODO: Add "global state" if a preset doesn't set the power_user checkboxes
async function loadContextSettings() {
    /**
     * Auto-fix missing fields in the story string
     * @param {ContextSettings} contextSettings Context settings instance
     */
    function autoFixStoryString(contextSettings) {
        // Already migrated, no need to fix
        if (!contextSettings || Object.hasOwn(contextSettings, 'story_string_position')) {
            return;
        }

        let storyString = contextSettings.story_string || '';

        /**
         * @param {string} field Missing field name
         * @param {'start'|'end'} position Position of auto-fix
         */
        function autoFixMissingField(field, position) {
            if (storyString.includes(`{{${field}}}`)) {
                return;
            }

            console.warn(`[Story String Validation] Story String is missing a field: ${field}. Adding it at the ${position}.`);
            const fieldTemplate = `{{#if ${field}}}{{${field}}}\n{{/if}}`;
            const firstCurlyPosition = storyString.includes('{{') ? storyString.indexOf('{{') : 0;
            const lastCurlyPosition = storyString.includes('}}') ? storyString.lastIndexOf('}}') + '}}'.length : storyString.length;
            const lastTrimPosition = storyString.includes('{{trim}}') ? storyString.lastIndexOf('{{trim}}') : storyString.length;
            const endPosition = Math.min(lastTrimPosition, lastCurlyPosition);
            storyString = position === 'start'
                ? storyString.substring(0, firstCurlyPosition) + fieldTemplate + storyString.substring(firstCurlyPosition)
                : storyString.substring(0, endPosition) + fieldTemplate + storyString.substring(endPosition);
        }

        autoFixMissingField('anchorBefore', 'start');
        autoFixMissingField('anchorAfter', 'end');

        contextSettings.story_string = storyString;
    }

    // Migrate story string to add missing fields
    autoFixStoryString(power_user.context);

    contextControls.forEach(control => {
        const $element = $(`#${control.id}`);

        if (control.isGlobalSetting) {
            return;
        }

        if (control.defaultValue !== undefined && power_user.context[control.property] === undefined) {
            power_user.context[control.property] = control.defaultValue;
        }

        if (control.isCheckbox) {
            $element.prop('checked', power_user.context[control.property]);
        } else {
            $element.val(power_user.context[control.property]);
        }
        console.debug(`Setting ${$element.prop('id')} to ${power_user.context[control.property]}`);

        // If the setting already exists, no need to duplicate it
        // TODO: Maybe check the power_user object for the setting instead of a flag?
        $element.on('input', async function () {
            let value = control.isCheckbox ? !!$(this).prop('checked') : $(this).val();
            if (typeof control.defaultValue === 'number') {
                value = Number(value);
            }
            if (control.isGlobalSetting) {
                power_user[control.property] = value;
            } else {
                power_user.context[control.property] = value;
            }
            console.debug(`Setting ${$element.prop('id')} to ${value}`);
            if (!CSS.supports('field-sizing', 'content') && $(this).is('textarea')) {
                await resetScrollHeight($(this));
            }
            saveSettingsDebounced();
        });

        if (control.id === 'context_story_string_position') {
            $('#context_story_string_inject_settings').toggle(Number(power_user.context[control.property]) === extension_prompt_types.IN_CHAT);
        }
    });

    context_presets.forEach((preset) => {
        const name = preset.name;
        const option = document.createElement('option');
        option.value = name;
        option.innerText = name;
        option.selected = name === power_user.context.preset;
        $('#context_presets').append(option);
    });

    $('#context_presets').on('change', function () {
        const selectionToken = ++contextPresetSelectionToken;
        const name = String($(this).find(':selected').text());
        return trackPresetApplication('context', (async () => {
            let preset = context_presets.find(x => x.name === name);

            if (!preset) {
                return;
            }

            if (isSummaryResourceEntry(preset)) {
                try {
                    const fetched = await readPresetDocument('context', name);
                    if (selectionToken !== contextPresetSelectionToken) {
                        return;
                    }
                    if (!fetched || typeof fetched !== 'object' || Array.isArray(fetched)) {
                        throw new Error(`Context template "${name}" payload is not a JSON object`);
                    }
                    const stamped = typeof fetched.name === 'string' && fetched.name
                        ? fetched
                        : { ...fetched, name };
                    const idx = context_presets.findIndex(x => x.name === name);
                    if (idx !== -1) {
                        context_presets[idx] = stamped;
                    }
                    preset = stamped;
                } catch (error) {
                    console.error(`Failed to load context template "${name}"`, error);
                    toastr.error(t`Failed to load template.`);
                    return;
                }
            }

            // Migrate story string to add missing fields
            autoFixStoryString(preset);

            power_user.context.preset = name;

            contextControls.forEach(control => {
                const presetValue = preset[control.property] ?? control.defaultValue;

                if (presetValue !== undefined) {
                    if (control.isGlobalSetting) {
                        power_user[control.property] = presetValue;
                    } else {
                        power_user.context[control.property] = presetValue;
                    }

                    const $element = $(`#${control.id}`);

                    if (control.isCheckbox) {
                        $element
                            .prop('checked', control.isGlobalSetting ? power_user[control.property] : power_user.context[control.property])
                            .trigger('input');
                    } else {
                        $element.val(control.isGlobalSetting ? power_user[control.property] : power_user.context[control.property]);
                        $element.trigger('input');
                    }
                }
            });

            if (power_user.instruct.bind_to_context) {
                // Select matching instruct preset
                for (const instruct_preset of instruct_presets) {
                    // If instruct preset matches the context template
                    if (instruct_preset.name === name) {
                        selectInstructPreset(instruct_preset.name, { isAuto: true });
                        break;
                    }
                }
            }

            updateBindModelTemplatesState();

            saveSettingsDebounced();
        })());
    });
}


/**
 * Common function to perform fuzzy search with optional caching
 * @template T
 * @param {string} type - Type of search from fuzzySearchCategories
 * @param {T[]} data - Data array to search in
 * @param {Array<{name: string, weight: number, getFn?: (obj: T) => string}>} keys - Fuse.js keys configuration
 * @param {string} searchValue - The search term
 * @param {Object.<string, { resultMap: Map<string, any> }>} [fuzzySearchCaches=null] - Optional fuzzy search caches
 * @returns {import('fuse.js').FuseResult<T>[]} Results as items with their score
 */
export function performFuzzySearch(type, data, keys, searchValue, fuzzySearchCaches = null) {
    // Check cache if provided
    if (fuzzySearchCaches) {
        const cache = fuzzySearchCaches[type];
        if (cache?.resultMap.has(searchValue)) {
            return cache.resultMap.get(searchValue);
        }
    }

    const fuse = new Fuse(data, {
        keys: keys,
        includeScore: true,
        ignoreLocation: true,
        useExtendedSearch: true,
        threshold: 0.2,
    });

    const results = fuse.search(searchValue);

    // Store in cache if provided
    if (fuzzySearchCaches) {
        fuzzySearchCaches[type].resultMap.set(searchValue, results);
    }
    return results;
}

/**
 * Fuzzy search characters by a search term
 * @param {string} searchValue - The search term
 * @param {Object.<string, { resultMap: Map<string, any> }>} [fuzzySearchCaches=null] - Optional fuzzy search caches
 * @returns {import('fuse.js').FuseResult<any>[]} Results as items with their score
 */
export function fuzzySearchCharacters(searchValue, fuzzySearchCaches = null) {
    const keys = [
        { name: 'data.name', weight: 20 },
        { name: '#tags', weight: 10, getFn: (character) => getTagsList(character.avatar).map(x => x.name).join('||') },
        { name: 'data.description', weight: 3 },
        { name: 'data.mes_example', weight: 3 },
        { name: 'data.scenario', weight: 2 },
        { name: 'data.personality', weight: 2 },
        { name: 'data.first_mes', weight: 2 },
        { name: 'data.creator_notes', weight: 2 },
        { name: 'data.creator', weight: 1 },
        { name: 'data.tags', weight: 1 },
        { name: 'data.alternate_greetings', weight: 1 },
    ];

    return performFuzzySearch(fuzzySearchCategories.characters, characters, keys, searchValue, fuzzySearchCaches);
}

/**
 * Fuzzy search world info entries by a search term
 * @param {*[]} data - WI items data array
 * @param {string} searchValue - The search term
 * @param {Object.<string, { resultMap: Map<string, any> }>} [fuzzySearchCaches=null] - Optional fuzzy search caches
 * @returns {import('fuse.js').FuseResult<any>[]} Results as items with their score
 */
export function fuzzySearchWorldInfo(data, searchValue, fuzzySearchCaches = null) {
    const keys = [
        { name: 'key', weight: 20 },
        { name: 'group', weight: 15 },
        { name: 'comment', weight: 10 },
        { name: 'keysecondary', weight: 10 },
        { name: 'content', weight: 3 },
        { name: 'uid', weight: 1 },
        { name: 'automationId', weight: 1 },
    ];

    return performFuzzySearch(fuzzySearchCategories.worldInfo, data, keys, searchValue, fuzzySearchCaches);
}

/**
 * Fuzzy search persona entries by a search term
 * @param {*[]} data - persona data array
 * @param {string} searchValue - The search term
 * @param {Object.<string, { resultMap: Map<string, any> }>} [fuzzySearchCaches=null] - Optional fuzzy search caches
 * @returns {import('fuse.js').FuseResult<any>[]} Results as items with their score
 */
export function fuzzySearchPersonas(data, searchValue, fuzzySearchCaches = null) {
    const activeCharacter = getActiveCharacterForPersonas({
        characters,
        thisChid: this_chid,
        selectedGroup: selected_group,
    });
    const dedicatedByAvatar = new Map(
        getCharacterDedicatedPersonas(activeCharacter).map((entry) => [entry.avatar, entry]),
    );
    const mappedData = data.map(x => {
        const dedicated = dedicatedByAvatar.get(x);
        return {
            key: x,
            name: dedicated ? dedicated.name : (power_user.personas[x] ?? ''),
            description: dedicated ? dedicated.description : (power_user.persona_descriptions[x]?.description ?? ''),
        };
    });

    const keys = [
        { name: 'name', weight: 20 },
        { name: 'description', weight: 3 },
    ];

    return performFuzzySearch(fuzzySearchCategories.personas, mappedData, keys, searchValue, fuzzySearchCaches);
}

/**
 * Fuzzy search tags by a search term
 * @param {string} searchValue - The search term
 * @param {Object.<string, { resultMap: Map<string, any> }>} [fuzzySearchCaches=null] - Optional fuzzy search caches
 * @returns {import('fuse.js').FuseResult<any>[]} Results as items with their score
 */
export function fuzzySearchTags(searchValue, fuzzySearchCaches = null) {
    const keys = [
        { name: 'name', weight: 1 },
    ];

    return performFuzzySearch(fuzzySearchCategories.tags, tags, keys, searchValue, fuzzySearchCaches);
}

/**
 * Fuzzy search groups by a search term
 * @param {string} searchValue - The search term
 * @param {Object.<string, { resultMap: Map<string, any> }>} [fuzzySearchCaches=null] - Optional fuzzy search caches
 * @returns {import('fuse.js').FuseResult<any>[]} Results as items with their score
 */
export function fuzzySearchGroups(searchValue, fuzzySearchCaches = null) {
    const keys = [
        { name: 'name', weight: 20 },
        { name: 'members', weight: 15 },
        { name: '#tags', weight: 10, getFn: (group) => getTagsList(group.id).map(x => x.name).join('||') },
        { name: 'id', weight: 1 },
    ];

    return performFuzzySearch(fuzzySearchCategories.groups, groups, keys, searchValue, fuzzySearchCaches);
}

let storyStringSentinelSeq = 0;

/**
 * Renders a story string template with the given parameters.
 * @param {object} params Template parameters.
 * @param {object} [options] Additional options.
 * @param {string} [options.customStoryString] Custom story string template.
 * @param {InstructSettings} [options.customInstructSettings] Custom instruct settings.
 * @param {ContextSettings} [options.customContextSettings] Custom context settings.
 * @returns {string} The rendered story string.
 */
export function renderStoryString(params, { customStoryString = null, customInstructSettings = null, customContextSettings = null } = {}) {
    try {
        const instructSettings = structuredClone(customInstructSettings ?? power_user.instruct);
        const contextSettings = structuredClone(customContextSettings ?? power_user.context);
        const storyString = customStoryString ?? contextSettings.story_string;
        const storyStringPosition = contextSettings.story_string_position ?? extension_prompt_types.IN_PROMPT;

        // Validate and log possible warnings/errors
        validateStoryString(storyString, params);

        // Mask pre-substituted param values with collision-free sentinels before
        // Handlebars renders the template so the subsequent substituteParams pass
        // only evaluates macros authored in `story_string` itself, never re-running
        // macros inside already-evaluated fields (WI, card fields, anchors, etc.).
        const seq = ++storyStringSentinelSeq;
        const maskedParams = {};
        /** @type {Array<[string, string]>} */
        const sentinelPairs = [];
        let paramIdx = 0;
        for (const [key, value] of Object.entries(params ?? {})) {
            if (typeof value === 'string' && value.length > 0) {
                const sentinel = `\u0000SS_PARAM_${seq}_${paramIdx++}\u0000`;
                maskedParams[key] = sentinel;
                sentinelPairs.push([sentinel, value]);
            } else {
                maskedParams[key] = value;
            }
        }

        // compile the story string template into a function, with no HTML escaping
        const compiledTemplate = Handlebars.compile(storyString, { noEscape: true });

        // render the story string template with masked params (preserves truthy/falsy for {{#if}})
        let output = compiledTemplate(maskedParams);

        // Defer template-level {{trim}} until after param restoration so surrounding
        // newlines at field boundaries are trimmed identically to direct substitution.
        const trimSentinel = `\u0000SS_TRIM_${seq}\u0000`;
        const hasTemplateTrim = /\{\{trim\}\}/i.test(output);
        if (hasTemplateTrim) {
            output = output.replace(/(?<!\\)((?:\\\\)*)\{\{trim\}\}/gi, (_, slashes) => `${'\\'.repeat(slashes.length / 2)}${trimSentinel}`);
        }

        // substitute {{macro}} params that are not defined in the story string
        output = substituteParams(output, { name1Override: params?.user, name2Override: params?.char });

        for (const [sentinel, originalValue] of sentinelPairs) {
            if (output.includes(sentinel)) {
                output = output.split(sentinel).join(originalValue);
            }
        }
        if (hasTemplateTrim && output.includes(trimSentinel)) {
            output = output.replace(new RegExp(`(?:\\r?\\n)*${trimSentinel}(?:\\r?\\n)*`, 'g'), '');
        }

        // remove leading newlines
        output = output.replace(/^\n+/, '');

        // add a newline to the end of the story string if it doesn't have one
        if (output.length > 0 && !output.endsWith('\n') && storyStringPosition !== extension_prompt_types.IN_CHAT) {
            if (!instructSettings.enabled || (instructSettings.wrap && !instructSettings.story_string_suffix)) {
                output += '\n';
            }
        }

        return output;
    } catch (e) {
        toastr.error(t`Check the story string template for validity`, 'Error rendering story string');
        console.error('Error rendering story string', e);
        throw e; // rethrow the error
    }
}

/**
 * Validate the story string for possible warnings or issues
 *
 * @param {string} storyString - The story string
 * @param {Object} params - The story string parameters
 */
function validateStoryString(storyString, params) {
    /** @type {{hashCache: {[hash: string]: {fieldsWarned: {[key: string]: boolean}}}}} */
    const cache = JSON.parse(accountStorage.getItem(storage_keys.storyStringValidationCache)) ?? { hashCache: {} };

    const hash = getStringHash(storyString);

    // Initialize the cache for the current hash if it doesn't exist
    if (!cache.hashCache[hash]) {
        cache.hashCache[hash] = { fieldsWarned: {} };
    }

    const currentCache = cache.hashCache[hash];
    const fieldsToWarn = [];

    function validateMissingField(field, fallbackLegacyField = null) {
        const contains = storyString.includes(`{{${field}}}`) || (!!fallbackLegacyField && storyString.includes(`{{${fallbackLegacyField}}}`));
        if (!contains && params[field]) {
            const wasLogged = currentCache.fieldsWarned[field];
            if (!wasLogged) {
                fieldsToWarn.push(field);
                currentCache.fieldsWarned[field] = true;
            }
            console.warn(`The story string does not contain {{${field}}}, but it would contain content:\n`, params[field]);
        }
    }

    validateMissingField('description');
    validateMissingField('personality');
    validateMissingField('persona');
    validateMissingField('scenario');
    // validateMissingField('system');
    validateMissingField('wiBefore', 'loreBefore');
    validateMissingField('wiAfter', 'loreAfter');

    if (fieldsToWarn.length > 0) {
        const fieldsList = fieldsToWarn.map(field => `{{${field}}}`).join(', ');
        toastr.warning(`The story string does not contain the following fields, but they would contain content: ${fieldsList}`, 'Story String Validation');
    }

    accountStorage.setItem(storage_keys.storyStringValidationCache, JSON.stringify(cache));
}


const sortFunc = (a, b) => power_user.sort_order == 'asc' ? compareFunc(a, b) : compareFunc(b, a);
const compareFunc = (first, second) => {
    const a = first[power_user.sort_field];
    const b = second[power_user.sort_field];

    if (power_user.sort_field === 'create_date') {
        return sortMoments(timestampToMoment(b), timestampToMoment(a));
    }

    switch (power_user.sort_rule) {
        case 'boolean':
            if (a === true || a === 'true') return 1;  // Prioritize 'true' or true
            if (b === true || b === 'true') return -1; // Prioritize 'true' or true
            if (a && !b) return -1;        // Move truthy values to the end
            if (!a && b) return 1;         // Move falsy values to the beginning
            if (a === b) return 0;         // Sort equal values normally
            return a < b ? -1 : 1;         // Sort non-boolean values normally
        default:
            return typeof a == 'string'
                ? a.localeCompare(b)
                : a - b;
    }
};

/**
 * Sorts an array of entities based on the current sort settings
 * @param {any[]} entities An array of objects with an `item` property
 * @param {boolean} forceSearch Whether to force search sorting
 * @param {import('./filters.js').FilterHelper} [filterHelper=null] Filter helper to use
 */
export function sortEntitiesList(entities, forceSearch, filterHelper = null) {
    filterHelper = filterHelper ?? entitiesFilter;
    if (power_user.sort_field == undefined || entities.length === 0) {
        return;
    }

    const isSearch = forceSearch || $('#character_sort_order option[data-field="search"]').is(':selected');

    if (!isSearch && power_user.sort_order === 'random') {
        shuffle(entities);
        return;
    }

    entities.sort((a, b) => {
        // Sort tags/folders will always be at the top. Their original sorting will be kept, to respect manual tag sorting.
        if (a.type === 'tag' || b.type === 'tag') {
            // The one that is a tag will be at the top
            return (a.type === 'tag' ? -1 : 1) - (b.type === 'tag' ? -1 : 1);
        }

        // If we have search sorting, we take scores and use those
        if (isSearch) {
            const aScore = filterHelper.getScore(FILTER_TYPES.SEARCH, `${a.type}.${a.id}`);
            const bScore = filterHelper.getScore(FILTER_TYPES.SEARCH, `${b.type}.${b.id}`);
            return (aScore - bScore);
        }

        return sortFunc(a.item, b.item);
    });
}

function renderThemeSelectOptions(
    selectedName = power_user.theme,
    selectedSource = themeManager.getActiveTheme()?.source ?? power_user.theme_source,
) {
    const $select = $('#themes');
    if (!$select.length) {
        return;
    }
    $select.empty();
    const selectedValue = selectedName ? themeManager.getThemeKey(selectedName, selectedSource) : '';
    for (const theme of themeManager.listThemeEntries()) {
        const option = document.createElement('option');
        const colliding = themeManager.hasNameCollision(theme.name);
        const optionValue = themeManager.getThemeKey(theme.name, theme.source);
        option.value = optionValue;
        option.dataset.themeName = theme.name;
        option.dataset.themeSource = theme.source;
        option.textContent = colliding
            ? `${theme.name} (${theme.source === 'builtin' ? t`Built-in` : t`User`})`
            : theme.name;
        option.selected = optionValue === selectedValue;
        $select.append(option);
    }
    if (selectedValue) {
        $select.val(selectedValue);
    } else {
        $select.val('');
    }
    syncLukerSelect($select.get(0));
    refreshOpenLukerSelect($select.get(0));
    syncThemeActionControls();
}

async function persistThemeDocToServer(name, theme) {
    const cleanTheme = stripInternalThemeFieldsClient(theme);
    cleanTheme.name = name;
    const response = await fetch('/api/themes/save', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(cleanTheme),
    });

    if (!response.ok) {
        if (response.status === 403) {
            toastr.warning(t`Built-in themes are read-only. Create an editable copy to save changes.`);
            throw new Error('Built-in themes are read-only.');
        }
        toastr.error(t`Check the server connection and reload the page to prevent data loss.`, t`Theme could not be saved`);
        console.error('Theme could not be saved', response);
        throw new Error('Theme could not be saved');
    }

    return themeManager.registerSavedTheme(cleanTheme) ?? cleanTheme;
}

/**
 * Updates the current UI theme file.
 */
async function updateTheme() {
    if (themeManager.isActiveThemeBuiltin()) {
        toastr.info(t`Built-in themes are read-only. Create an editable copy to save changes.`);
        return;
    }
    const activeName = themeManager.getActiveTheme()?.name;
    if (!activeName) {
        toastr.info(t`No theme selected.`);
        return;
    }
    if (!themeManager.hasUnsavedThemeDraft()) {
        toastr.info(t`Theme file is already up to date. Layout and personal settings save automatically.`);
        return;
    }
    const saved = await saveTheme(activeName, undefined, { source: 'user' });
    if (saved) {
        toastr.success(t`Theme saved.`);
    }
}

function notifyThemeRestoreError(error) {
    if (error?.status === 409 || error?.code === 'restore_collision') {
        const conflictName = String(error?.conflicts?.[0]?.target || error?.conflicts?.[0]?.name || '');
        toastr.error(
            conflictName
                ? t`Cannot undo deletion because ${conflictName} already exists.`
                : t`Cannot undo deletion because a target with the same name already exists.`,
        );
    } else if (error?.status === 404 || error?.code === 'trash_not_found') {
        toastr.error(t`Undo window expired or deleted data is no longer available.`);
    } else if (error?.status === 503 || error?.code === 'storage_read_only') {
        toastr.error(t`Storage is currently read-only.`);
    } else {
        toastr.error(t`Failed to restore theme.`);
    }
}

async function renameThemeInteractive(targetName = undefined) {
    let themeName;
    if (typeof targetName === 'string' && targetName) {
        if (!themeManager.hasUserTheme(targetName)) {
            if (themeManager.hasBuiltinTheme(targetName)) {
                toastr.info(t`Built-in themes are read-only. Create an editable copy to save changes.`);
            }
            return false;
        }
        themeName = targetName;
    } else {
        if (themeManager.isActiveThemeBuiltin()) {
            toastr.info(t`Built-in themes are read-only. Create an editable copy to save changes.`);
            return false;
        }
        themeName = themeManager.getActiveTheme()?.name;
        if (!themeName) {
            toastr.info(t`No theme selected.`);
            return false;
        }
    }

    const entered = await callGenericPopup(t`Enter a theme preset name:`, POPUP_TYPE.INPUT, themeName);
    if (!entered) {
        return false;
    }
    const nextName = await getSanitizedFilename(String(entered));
    if (!nextName || nextName === themeName) {
        return false;
    }
    if (themeManager.hasBuiltinTheme(nextName)) {
        toastr.warning(t`Built-in theme names are reserved. Please choose another name.`);
        return false;
    }
    if (themeManager.hasUserTheme(nextName)) {
        toastr.error(t`Theme with that name already exists`);
        return false;
    }

    try {
        const result = await themeLifecycle.renameUserTheme(themeName, nextName);
        if (result.renamed) {
            toastr.success(t`Renamed: ${themeName} -> ${result.newName}`);
        }
        return Boolean(result.renamed);
    } catch (error) {
        console.error('Failed to rename theme:', error);
        if (error?.status === 503 || error?.code === 'storage_read_only') {
            toastr.error(t`Storage is currently read-only.`);
        } else if (error?.status === 409 || error?.code === 'conflict') {
            toastr.error(t`Theme with that name already exists`);
        } else if (error?.status === 403 || error?.code === 'builtin_theme_readonly') {
            toastr.warning(t`Built-in theme names are reserved. Please choose another name.`);
        } else {
            const errMsg = String(error?.message || error);
            toastr.error(t`Rename failed: ${errMsg}`);
        }
        return false;
    }
}

function isInvalidThemeDeleteItem(item) {
    return item?.code === 'invalid_resource' || item?.error?.code === 'invalid_resource';
}

async function confirmPermanentDeleteThemes(invalidNames) {
    return Boolean(await Popup.show.confirm(
        t`Permanently delete unreadable files?`,
        `${t`The following themes contain unreadable data and cannot be moved to trash. Permanently delete them? This cannot be undone.`}<br><br>${buildBulkDeleteConfirmBody(invalidNames)}`,
    ));
}

async function deleteThemeInteractive(targetName = undefined) {
    let themeName;
    if (typeof targetName === 'string' && targetName) {
        if (!themeManager.hasUserTheme(targetName)) {
            if (themeManager.hasBuiltinTheme(targetName)) {
                toastr.info(t`Built-in themes cannot be deleted.`);
            }
            return false;
        }
        themeName = targetName;
    } else {
        if (themeManager.isActiveThemeBuiltin()) {
            toastr.info(t`Built-in themes cannot be deleted.`);
            return false;
        }
        themeName = themeManager.getActiveTheme()?.name;
        if (!themeName) {
            toastr.info(t`No theme selected.`);
            return false;
        }
    }

    const template = $(await renderTemplateAsync('themeDelete', { themeName }));
    const confirm = await callGenericPopup(template, POPUP_TYPE.CONFIRM);

    if (!confirm) {
        return false;
    }

    let batch;
    let shouldOfferPermanentDelete = false;
    try {
        batch = await themeLifecycle.deleteUserThemes([themeName], { undoable: true });
        shouldOfferPermanentDelete = Array.isArray(batch?.failed) && batch.failed.some(isInvalidThemeDeleteItem);
    } catch (error) {
        if (error?.status === 422 && error?.code === 'invalid_resource') {
            shouldOfferPermanentDelete = true;
        } else {
            console.error('Failed to delete theme:', error);
            if (error?.status === 503 || error?.code === 'storage_read_only') {
                toastr.error(t`Storage is currently read-only.`);
            } else {
                toastr.error(t`Failed to delete theme. Check the console for more information.`);
            }
            return false;
        }
    }

    if (shouldOfferPermanentDelete) {
        const confirmedPermanent = await confirmPermanentDeleteThemes([themeName]);
        if (!confirmedPermanent) {
            return false;
        }
        try {
            batch = await themeLifecycle.deleteUserThemes([themeName], { undoable: false });
        } catch (error) {
            console.error('Failed to permanently delete theme:', error);
            if (error?.status === 503 || error?.code === 'storage_read_only') {
                toastr.error(t`Storage is currently read-only.`);
            } else {
                toastr.error(t`Failed to delete theme. Check the console for more information.`);
            }
            return false;
        }
    }

    if (batch.fallbackError) {
        toastr.error(String(batch.fallbackError?.message || batch.fallbackError), t`Failed to apply theme.`);
    }

    if (!batch.removed.length) {
        toastr.error(t`Failed to delete theme. Check the console for more information.`);
        return false;
    }

    if (batch.undoToken) {
        showUndoToast({
            message: t`Theme deleted.`,
            onUndo: async () => {
                try {
                    await themeLifecycle.restoreDeletedThemes(batch.undoToken, {
                        deletedNames: batch.removed,
                        wasActiveName: batch.wasActiveName,
                        localExtrasByName: batch.localExtrasByName,
                    });
                } catch (error) {
                    console.error('Failed to restore deleted theme:', error);
                    notifyThemeRestoreError(error);
                }
            },
            onCommit: async () => {
                await commitThemeTrashWithErrorReport(themeLifecycle, batch.undoToken, {
                    readOnlyMessage: t`Storage is currently read-only.`,
                });
            },
        });
    } else if (!batch.fallbackError) {
        toastr.success(t`Theme deleted.`);
    }

    return true;
}

async function deleteThemesInteractive(names) {
    const resolvedNames = Array.from(new Set(
        (Array.isArray(names) ? names : [])
            .filter((name) => typeof name === 'string' && themeManager.hasUserTheme(name)),
    ));
    if (!resolvedNames.length) {
        return false;
    }

    const confirmed = await Popup.show.confirm(
        t`Delete the selected themes?`,
        `${buildBulkDeleteConfirmBody(resolvedNames)}<br><br>${t`This action is irreversible!`}`,
    );
    if (!confirmed) {
        return false;
    }

    let batch;
    let retriedWholeBatchAsPermanent = false;
    try {
        batch = await themeLifecycle.deleteUserThemes(resolvedNames, { undoable: true });
    } catch (error) {
        if (error?.status === 422 && error?.code === 'invalid_resource') {
            const confirmedPermanent = await confirmPermanentDeleteThemes(resolvedNames);
            if (!confirmedPermanent) {
                return false;
            }
            retriedWholeBatchAsPermanent = true;
            try {
                batch = await themeLifecycle.deleteUserThemes(resolvedNames, { undoable: false });
            } catch (retryError) {
                console.error('Failed to permanently delete themes:', retryError);
                if (retryError?.status === 503 || retryError?.code === 'storage_read_only') {
                    toastr.error(t`Storage is currently read-only.`);
                } else {
                    toastr.error(t`Failed to delete theme. Check the console for more information.`);
                }
                return false;
            }
        } else {
            console.error('Failed to delete themes:', error);
            if (error?.status === 503 || error?.code === 'storage_read_only') {
                toastr.error(t`Storage is currently read-only.`);
            } else {
                toastr.error(t`Failed to delete theme. Check the console for more information.`);
            }
            return false;
        }
    }

    const undoableRemoved = !retriedWholeBatchAsPermanent && batch.undoToken ? [...batch.removed] : [];
    let totalRemoved = [...batch.removed];
    let fallbackError = batch.fallbackError;
    const invalidFailed = retriedWholeBatchAsPermanent
        ? []
        : (batch.failed || []).filter(isInvalidThemeDeleteItem);
    let remainingFailed = retriedWholeBatchAsPermanent
        ? [...(batch.failed || [])]
        : (batch.failed || []).filter((item) => !isInvalidThemeDeleteItem(item));

    if (invalidFailed.length) {
        const invalidNames = invalidFailed.map((item) => item.name).filter(Boolean);
        const confirmedPermanent = await confirmPermanentDeleteThemes(invalidNames);
        if (confirmedPermanent) {
            try {
                const permBatch = await themeLifecycle.deleteUserThemes(invalidNames, { undoable: false });
                totalRemoved = [...new Set([...totalRemoved, ...(permBatch.removed || [])])];
                if (!fallbackError && permBatch.fallbackError) {
                    fallbackError = permBatch.fallbackError;
                }
                if (Array.isArray(permBatch.failed) && permBatch.failed.length) {
                    remainingFailed = [...remainingFailed, ...permBatch.failed];
                }
            } catch (retryError) {
                console.error('Failed to permanently delete unreadable themes:', retryError);
                if (retryError?.status === 503 || retryError?.code === 'storage_read_only') {
                    toastr.error(t`Storage is currently read-only.`);
                } else {
                    toastr.error(t`Failed to delete theme. Check the console for more information.`);
                }
                remainingFailed = [...remainingFailed, ...invalidFailed];
            }
        } else {
            remainingFailed = [...remainingFailed, ...invalidFailed];
        }
    }

    if (remainingFailed.length) {
        toastr.warning(remainingFailed.map((item) => item.name).join(', '), t`Some themes could not be deleted`);
    }

    if (fallbackError) {
        toastr.error(String(fallbackError?.message || fallbackError), t`Failed to apply theme.`);
    }

    if (!totalRemoved.length) {
        if (!remainingFailed.length) {
            toastr.error(t`Failed to delete theme. Check the console for more information.`);
        }
        return false;
    }

    const successMessage = totalRemoved.length === 1 ? t`Theme deleted.` : t`Themes deleted`;
    if (batch.undoToken && undoableRemoved.length) {
        showUndoToast({
            message: successMessage,
            onUndo: async () => {
                try {
                    await themeLifecycle.restoreDeletedThemes(batch.undoToken, {
                        deletedNames: undoableRemoved,
                        wasActiveName: batch.wasActiveName,
                        localExtrasByName: batch.localExtrasByName,
                    });
                } catch (error) {
                    console.error('Failed to restore deleted themes:', error);
                    notifyThemeRestoreError(error);
                }
            },
            onCommit: async () => {
                await commitThemeTrashWithErrorReport(themeLifecycle, batch.undoToken, {
                    readOnlyMessage: t`Storage is currently read-only.`,
                });
            },
        });
    } else if (!fallbackError) {
        toastr.success(successMessage);
    }

    return true;
}

function buildBakedLayoutFields(sourceTheme, override) {
    /** @type {Record<string, number>} */
    const baked = {};
    for (const key of THEME_LAYOUT_DEFAULT_KEYS) {
        let resolved = resolveThemeLayoutBase(key, sourceTheme);
        if (isPlainThemeOverrideObject(override) && Object.prototype.hasOwnProperty.call(override, key)) {
            const raw = override[key];
            const num = (raw !== undefined && raw !== null && typeof raw !== 'boolean' && raw !== '')
                ? Number(raw)
                : NaN;
            if (isValidThemeLayoutValue(key, num)) {
                resolved = num;
            }
        }
        baked[key] = resolved;
    }
    return baked;
}

async function exportUserThemesAsZip(names) {
    const resolvedNames = Array.from(new Set(
        (Array.isArray(names) ? names : [])
            .filter((name) => typeof name === 'string' && themeManager.hasUserTheme(name)),
    ));
    if (!resolvedNames.length) {
        return;
    }

    const activeTheme = themeManager.getActiveTheme();
    const files = [];
    const missing = [];

    for (const name of resolvedNames) {
        const sourceTheme = await themeManager.ensureThemeLoaded(name, { source: 'user' });
        if (!sourceTheme) {
            missing.push(name);
            continue;
        }
        const isActiveUser = Boolean(activeTheme && activeTheme.source === 'user' && activeTheme.name === name);
        const overrideKey = themeManager.getThemeKey(name, 'user');
        const inactiveBaseFields = buildBakedLayoutFields(sourceTheme, getThemeOverride(overrideKey));
        const exportedDoc = await themeManager.buildIndependentThemeSnapshot({
            name,
            baseFields: isActiveUser ? getThemeObject(name) : inactiveBaseFields,
            sourceTheme,
        });
        exportedDoc.name = name;
        files.push({
            name: `${name}.json`,
            content: JSON.stringify(exportedDoc, null, 4),
        });
    }

    if (missing.length) {
        throw new Error(`Theme data not found: ${missing.join(', ')}`);
    }

    await downloadTextFilesAsZip(files, 'themes.zip');
}

async function deleteTheme() {
    return await deleteThemeInteractive();
}

/**
 * Derives a completely independent, self-contained copy of a theme (works for
 * both built-in and external/user themes) and switches to the derived theme.
 */
async function deriveTheme({
    sourceName = power_user.theme,
    source = themeManager.getActiveTheme()?.source ?? power_user.theme_source,
    promptForName = true,
    focusCustomCss = false,
    suffix = 'Copy',
} = {}) {
    const resolvedSourceName = typeof sourceName === 'string' ? sourceName : '';
    const sourceTheme = resolvedSourceName
        ? await themeManager.ensureThemeLoaded(resolvedSourceName, { source })
        : null;
    const defaultName = themeManager.suggestDerivedThemeName(resolvedSourceName || 'Theme', suffix);

    let targetName = defaultName;
    if (promptForName) {
        const entered = await callGenericPopup(t`Enter a theme preset name:`, POPUP_TYPE.INPUT, defaultName);
        if (!entered) {
            return null;
        }
        targetName = await getSanitizedFilename(String(entered));
        if (!targetName) {
            return null;
        }
    } else {
        targetName = await getSanitizedFilename(defaultName);
    }

    if (themeManager.hasBuiltinTheme(targetName)) {
        toastr.warning(t`Built-in theme names are reserved. Please choose another name.`);
        return null;
    }

    const sourceOverrideKey = themeManager.getThemeKey(resolvedSourceName, sourceTheme?.source ?? source);
    const sourceOverride = getThemeOverride(sourceOverrideKey);
    const activeNow = themeManager.getActiveTheme();
    const isDerivingActive = Boolean(
        activeNow
        && activeNow.name === resolvedSourceName
        && (!sourceTheme || activeNow.source === sourceTheme.source),
    );
    const baseFields = isDerivingActive
        ? getThemeObject(targetName)
        : buildBakedLayoutFields(sourceTheme, sourceOverride);
    const standaloneTheme = await themeManager.buildIndependentThemeSnapshot({
        name: targetName,
        baseFields,
        sourceTheme,
    });

    await persistThemeDocToServer(targetName, standaloneTheme);
    const hadPrevTargetOverride = isPlainThemeOverrideObject(power_user.theme_overrides)
        && Object.prototype.hasOwnProperty.call(power_user.theme_overrides, targetName);
    const prevTargetOverride = hadPrevTargetOverride
        ? JSON.parse(JSON.stringify(power_user.theme_overrides[targetName]))
        : undefined;
    let inheritedOverride = null;
    if (sourceOverride) {
        const clonedOverride = JSON.parse(JSON.stringify(sourceOverride));
        for (const key of THEME_LAYOUT_DEFAULT_KEYS) {
            delete clonedOverride[key];
        }
        if (Object.keys(clonedOverride).length > 0) {
            inheritedOverride = clonedOverride;
        }
    }
    if (inheritedOverride) {
        if (!isPlainThemeOverrideObject(power_user.theme_overrides)) {
            power_user.theme_overrides = {};
        }
        power_user.theme_overrides[targetName] = inheritedOverride;
    } else if (hadPrevTargetOverride) {
        delete power_user.theme_overrides[targetName];
    }
    power_user.theme = targetName;
    syncThemeSourceSetting(targetName, 'user');
    renderThemeSelectOptions(targetName, 'user');
    const applied = await applyTheme(targetName, { source: 'user' });
    if (applied) {
        saveSettingsDebounced();
    } else if ((sourceOverride || hadPrevTargetOverride) && isPlainThemeOverrideObject(power_user.theme_overrides)) {
        if (hadPrevTargetOverride) {
            power_user.theme_overrides[targetName] = prevTargetOverride;
        } else {
            delete power_user.theme_overrides[targetName];
        }
    }

    if (focusCustomCss) {
        await customCssEditorController.focus();
    }

    toastr.success(t`Created editable copy "${targetName}".`);
    return standaloneTheme;
}

/**
 * Exports the current theme to a standalone file without writing to disk.
 */
async function exportTheme() {
    const activeTheme = themeManager.getActiveTheme();
    const currentName = activeTheme?.name || power_user.theme;
    if (!currentName) {
        toastr.info(t`No theme selected.`);
        return;
    }
    const currentSource = activeTheme?.source ?? power_user.theme_source;
    const sourceTheme = await themeManager.ensureThemeLoaded(currentName, { source: currentSource });
    const themeFile = await themeManager.buildIndependentThemeSnapshot({
        name: currentName,
        baseFields: getThemeObject(currentName),
        sourceTheme,
    });
    if (!themeFile) {
        return;
    }
    const fileName = `${themeFile.name}.json`;
    download(JSON.stringify(themeFile, null, 4), fileName, 'application/json');
}

/**
 * Imports a theme from a file.
 * @param {File} file File to import.
 * @returns {Promise<void>} A promise that resolves when the theme is imported.
 */
async function importTheme(file) {
    if (!file) {
        return;
    }

    const fileText = await getFileText(file);
    const parsed = JSON.parse(fileText);

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Theme must be a JSON object');
    }
    if (typeof parsed.name !== 'string' || !parsed.name.trim()) {
        throw new Error('Missing name');
    }

    let targetName = await getSanitizedFilename(parsed.name.trim());
    if (!targetName) {
        throw new Error('Missing name');
    }

    const collidesBuiltin = themeManager.hasBuiltinTheme(targetName);
    const collidesExisting = themeManager.hasTheme(targetName);
    if (collidesBuiltin || collidesExisting) {
        const suggestedName = themeManager.suggestDerivedThemeName(targetName, 'Imported');
        const promptText = collidesBuiltin
            ? t`Theme name "${targetName}" is reserved by a built-in theme. Enter a new name to import it as a copy:`
            : t`A theme named "${targetName}" already exists. Enter a new name to import it as a copy:`;
        const entered = await callGenericPopup(promptText, POPUP_TYPE.INPUT, suggestedName);
        if (!entered) {
            return;
        }
        targetName = await getSanitizedFilename(String(entered).trim());
        if (!targetName) {
            return;
        }
        if (themeManager.hasBuiltinTheme(targetName)) {
            throw new Error(t`Built-in theme names are reserved. Please choose another name.`);
        }
        if (themeManager.hasTheme(targetName)) {
            throw new Error(t`Theme with that name already exists`);
        }
    }

    if (typeof parsed.custom_css === 'string' && parsed.custom_css.includes('@import')) {
        const template = $(await renderTemplateAsync('themeImportWarning'));
        const confirm = await callGenericPopup(template, POPUP_TYPE.CONFIRM);
        if (!confirm) {
            throw new Error('Theme contains @import lines');
        }
    }

    const newTheme = getNewTheme(parsed, targetName);
    await persistThemeDocToServer(targetName, newTheme);
    renderThemeSelectOptions(power_user.theme, themeManager.getActiveTheme()?.source ?? power_user.theme_source);
    toastr.success(targetName, t`Theme imported`);
}

/**
 * Saves the current theme to the server.
 * @param {string|undefined} name Theme name. If undefined, derives/prompts for a new name.
 * @param {object|undefined} theme Theme object. If undefined, the current theme will be saved.
 * @param {object} [options]
 * @param {boolean} [options.saveSettings=true] Whether to persist settings.json after saving.
 * @param {'user'|'builtin'} [options.source='user'] Target theme source bucket.
 * @returns {Promise<object|null>} A promise that resolves when the theme is saved.
 */
async function saveTheme(name = undefined, theme = undefined, { saveSettings = true, source = 'user' } = {}) {
    if (typeof name !== 'string') {
        return await deriveTheme({ promptForName: true, suffix: 'Copy' });
    }

    if (source === 'builtin' || (themeManager.hasBuiltinTheme(name) && !themeManager.hasUserTheme(name))) {
        toastr.warning(t`Built-in themes are read-only. Create an editable copy to save changes.`);
        return null;
    }

    if (typeof theme !== 'object' || theme === null) {
        const active = themeManager.getActiveTheme();
        const isUpdatingActiveUser = Boolean(active && !active.builtin && active.name === name);
        const baseDoc = isUpdatingActiveUser
            ? stripInternalThemeFieldsClient(active)
            : {};
        for (const retiredKey of RETIRED_THEME_PREFERENCE_KEYS) {
            delete baseDoc[retiredKey];
        }
        const currentFields = getThemeObject(name);
        if (isUpdatingActiveUser) {
            for (const key of THEME_LAYOUT_DEFAULT_KEYS) {
                if (Object.prototype.hasOwnProperty.call(baseDoc, key)) {
                    currentFields[key] = resolveThemeLayoutBase(key, baseDoc);
                } else {
                    delete currentFields[key];
                }
            }
        }
        theme = { ...baseDoc, ...currentFields };
        if (theme.palettes === undefined) {
            delete theme.palettes;
        }
    }

    const saved = await persistThemeDocToServer(name, theme);
    const savedKey = themeManager.getThemeKey(name, 'user');
    clearLocalThemeCssDraft(savedKey);
    if (pendingThemeDraftState?.themeKey === savedKey) {
        pendingThemeDraftState = null;
    }
    power_user.theme = name;
    syncThemeSourceSetting(name, 'user');
    renderThemeSelectOptions(name, 'user');
    renderCustomCssDraftNotice();
    if (saveSettings) {
        saveSettingsDebounced();
    }

    return saved;
}

/**
 * Gets a snapshot of the current theme document fields (Tier 1 skin scalars,
 * layout defaults/effective values, Custom CSS, and declarative palettes).
 * @param {string} name Name of the theme
 */
export function getThemeObject(name) {
    return {
        name,
        blur_strength: power_user.blur_strength,
        main_text_color: power_user.main_text_color,
        italics_text_color: power_user.italics_text_color,
        underline_text_color: power_user.underline_text_color,
        quote_text_color: power_user.quote_text_color,
        blur_tint_color: power_user.blur_tint_color,
        chat_tint_color: power_user.chat_tint_color,
        user_mes_blur_tint_color: power_user.user_mes_blur_tint_color,
        bot_mes_blur_tint_color: power_user.bot_mes_blur_tint_color,
        shadow_color: power_user.shadow_color,
        shadow_width: power_user.shadow_width,
        border_color: power_user.border_color,
        avatar_style: power_user.avatar_style,
        chat_display: power_user.chat_display,
        noShadows: power_user.noShadows,
        custom_css: power_user.custom_css,
        palettes: normalizeThemePalettes(power_user.palettes) ?? undefined,
    };
}

/**
 * Sanitizes an imported theme sparsely without leaking active theme fields.
 * @param {object} parsed Parsed object to get the theme from.
 * @param {string} [resolvedName] Optional sanitized target theme name.
 * @returns {Theme} Sanitized sparse theme object.
 */
function getNewTheme(parsed, resolvedName = undefined) {
    return /** @type {Theme} */ (sanitizeImportedTheme(parsed, resolvedName));
}

async function saveMovingUI() {
    const popupResult = await callGenericPopup('Enter a name for the MovingUI Preset:', POPUP_TYPE.INPUT);

    if (!popupResult) {
        return;
    }

    const name = await getSanitizedFilename(String(popupResult));

    const movingUIPreset = {
        name,
        movingUIState: power_user.movingUIState,
    };
    console.log(movingUIPreset);

    const response = await fetch('/api/moving-ui/save', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(movingUIPreset),
    });

    if (response.ok) {
        invalidateResourceReadsByPrefix('/api/moving-ui');
        const movingUIPresetIndex = movingUIPresets.findIndex(x => x.name == name);

        if (movingUIPresetIndex == -1) {
            movingUIPresets.push(movingUIPreset);
            const option = document.createElement('option');
            option.selected = true;
            option.value = name;
            option.innerText = name;
            $('#movingUIPresets').append(option);
        } else {
            movingUIPresets[movingUIPresetIndex] = movingUIPreset;
            $(`#movingUIPresets option[value="${name}"]`).prop('selected', true);
        }
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('movingUIPresets')));

        power_user.movingUIPreset = name;
        saveSettingsDebounced();
    } else {
        toastr.error(t`Failed to save MovingUI state.`);
        console.error('MovingUI could not be saved', response);
    }
}

/**
 * Resets the movable styles of the given element to their unset values.
 * @param {string} id Element ID
 */
export function resetMovableStyles(id) {
    const panelStyles = ['top', 'left', 'right', 'bottom', 'height', 'width', 'margin'];

    const panel = document.getElementById(id);

    if (panel) {
        panelStyles.forEach((style) => {
            panel.style[style] = '';
        });
    }
}

async function resetMovablePanels(type) {
    const panelIds = [
        'sheld',
        'left-nav-panel',
        'right-nav-panel',
        'WorldInfo',
        'floatingPrompt',
        'expression-holder',
        'groupMemberListPopout',
        'gallery',
        'logprobsViewer',
        'cfgConfig',
    ];

    /**
     * @type {HTMLElement[]} Generic panels that don't have a known ID
     */
    const draggedElements = Array.from(document.querySelectorAll('[data-dragged]'));
    const allDraggable = panelIds.map(id => document.getElementById(id)).concat(draggedElements).filter(onlyUnique);

    const panelStyles = ['top', 'left', 'right', 'bottom', 'height', 'width', 'margin'];
    allDraggable.forEach((panel) => {
        if (panel) {
            $(panel).addClass('resizing');
            panelStyles.forEach((style) => {
                panel.style[style] = '';
            });
        }
    });

    /**
     * @type {HTMLElement[]} Zoomed avatars that are currently being resized
     */
    const zoomedAvatars = Array.from(document.querySelectorAll('.zoomed_avatar'));
    if (zoomedAvatars.length > 0) {
        zoomedAvatars.forEach((avatar) => {
            avatar.classList.add('resizing');
            panelStyles.forEach((style) => {
                avatar.style[style] = '';
            });
        });
    }

    $('[data-dragged="true"]').removeAttr('data-dragged');
    await delay(50);

    power_user.movingUIState = {};

    //if user manually resets panels, deselect the current preset
    if (type !== 'quiet' && type !== 'resize') {
        power_user.movingUIPreset = 'Default';
        $('#movingUIPresets option[value="Default"]').prop('selected', true);
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('movingUIPresets')));
    }

    saveSettingsDebounced();
    await eventSource.emit(event_types.MOVABLE_PANELS_RESET);

    void saveSettingsDebounced.whenSettled().then((outcome) => {
        if (outcome && outcome.ok === false) {
            return;
        }
        $('.resizing').removeClass('resizing');
        //if happening as part of preset application, do it quietly.
        if (type === 'quiet') {
            return;
            //if happening due to resize, tell user.
        } else if (type === 'resize') {
            toastr.warning(t`Panel positions reset due to zoom/resize`);
            //if happening due to manual button press
        } else {
            toastr.success(t`Panel positions reset`);
        }
    });
}

/**
 * Finds the ID of the tag with the given name.
 * @param {string} name
 * @returns {string} The ID of the tag with the given name.
 */
function findTagIdByName(name) {
    const matchTypes = [
        (a, b) => a === b,
        (a, b) => a.startsWith(b),
        (a, b) => a.includes(b),
    ];

    // Only get tags that contain at least one record in the tag_map
    const liveTagIds = new Set(Object.values(tag_map).flat());
    const liveTags = tags.filter(x => liveTagIds.has(x.id));

    const exactNameMatchIndex = liveTags.map(x => x.name.toLowerCase()).indexOf(name.toLowerCase());

    if (exactNameMatchIndex !== -1) {
        return liveTags[exactNameMatchIndex].id;
    }

    for (const matchType of matchTypes) {
        const index = liveTags.findIndex(x => matchType(x.name.toLowerCase(), name.toLowerCase()));
        if (index !== -1) {
            return liveTags[index].id;
        }
    }
}

export async function doRandomChat(_, tagName) {
    return await selectRandomCharacter({
        tagName,
        characters,
        tagMap: tag_map,
        findTagIdByName,
        selectCharacterById,
        setActiveCharacter,
        setActiveGroup,
    });
}

/**
 * Loads the chat until the given message ID is displayed.
 * @param {number} mesId
 * @returns JQuery<HTMLElement>
 */
async function loadUntilMesId(mesId) {
    let target;

    while (getFirstDisplayedMessageId() > mesId && getFirstDisplayedMessageId() !== 0) {
        await showMoreMessages();
        await delay(1);
        target = $('#chat').find(`.mes[mesid="${mesId}"]`);

        if (target.length) {
            break;
        }
    }

    if (!target.length) {
        toastr.error(`Could not find message with ID: ${mesId}`);
        return target;
    }

    return target;
}

async function doMesCut(args, text) {
    console.debug(`was asked to cut message id #${text}`);
    const range = stringToRange(text, 0, chat.length - 1);
    const deleteToolCalls = args?.toolcalls === undefined || isTrueBoolean(args.toolcalls);

    //reject invalid args or no args
    if (!range) {
        toastr.warning(t`Must provide a Message ID or a range to cut.`);
        return;
    }

    const messagesToCut = chat.slice(range.start, range.end + 1);
    let cutText = '';

    for (const message of messagesToCut) {
        const mesIDToCut = chat.indexOf(message);
        if (mesIDToCut === -1) {
            continue;
        }

        cutText += (message?.mes || '') + '\n';
        let mesToCut = $('#chat').find(`.mes[mesid=${mesIDToCut}]`);

        if (!mesToCut.length) {
            mesToCut = await loadUntilMesId(mesIDToCut);

            if (!mesToCut || !mesToCut.length) {
                return;
            }
        }

        setEditedMessageId(mesIDToCut);
        await deleteMessage(mesIDToCut, null, false, deleteToolCalls);
    }

    await saveChatConditional();

    return cutText;
}

async function doDelMode(args, text) {
    //reject invalid args
    if (text && isNaN(text)) {
        toastr.warning(t`Must enter a number or nothing.`);
        return '';
    }

    // Just enter the delete mode.
    if (!text) {
        const deleteToolCalls = args?.toolcalls === undefined || isTrueBoolean(args.toolcalls);
        $('#option_delete_mes').trigger('click', { fromSlashCommand: true, deleteToolCalls });
        return '';
    }

    const count = Number(text);

    // Nothing to delete.
    if (count < 1) {
        return '';
    }

    if (count > chat.length) {
        toastr.warning(`Cannot delete more than ${chat.length} messages.`);
        return '';
    }

    const range = `${chat.length - count}-${chat.length - 1}`;
    return doMesCut(args, range);
}

function doResetPanels() {
    $('#movingUIreset').trigger('click');
    return '';
}

async function setAvgBG(args) {
    const nameOverride = args?.name ? String(args.name).trim() : '';
    const bgOverride = args?.bg ? String(args.bg).trim() : '';
    const force = isTrueBoolean(args?.force?.toString());

    let bgUrl;

    if (bgOverride) {
        // Use the specified background file
        const isCustom = isCustomBackgroundUrl(bgOverride);
        bgUrl = isCustom ? bgOverride : getBackgroundPath(bgOverride);
    } else {
        // Use the currently active background
        bgUrl = $('#bg1')
            .css('background-image')
            .replace(/^url\(['"]?/, '')
            .replace(/['"]?\)$/, '');
    }

    if (!bgUrl || bgUrl === 'none') {
        toastr.warning(t`No background image set.`);
        return '';
    }

    // Build theme name from background filename or use override
    const bgName = deriveBackgroundName(bgUrl);
    const themeName = nameOverride || `bgcol - ${bgName}`;

    if (themeManager.hasBuiltinTheme(themeName)) {
        toastr.warning(t`Built-in theme names are reserved. Please choose another name.`);
        return '';
    }

    // Check if a theme with the same name already exists
    if (themeManager.hasTheme(themeName) && !force) {
        toastr.warning(t`Pass "force=true" to overwrite.`, `A theme named "${themeName}" already exists.`);
        return '';
    }

    const bgimg = new Image();
    bgimg.crossOrigin = 'anonymous';
    bgimg.src = bgUrl;

    await new Promise((resolve, reject) => {
        bgimg.onload = resolve;
        bgimg.onerror = () => reject(new Error('Failed to load background image'));
    });

    // Extract dominant vivid color using Oklch-weighted sampling
    const dominantRgb = extractDominantColor(bgimg);

    // Generate a full theme palette from the dominant color
    const palette = generateThemePalette(dominantRgb);

    // Create an independent theme snapshot from current settings (preserving
    // built-in stylesheets such as Lens), then override extracted palette colors.
    const activeName = power_user.theme;
    const activeSource = themeManager.getActiveTheme()?.source ?? power_user.theme_source;
    const sourceTheme = activeName ? await themeManager.ensureThemeLoaded(activeName, { source: activeSource }) : null;
    const baseFields = getThemeObject(themeName);
    Object.assign(baseFields, palette);
    const theme = await themeManager.buildIndependentThemeSnapshot({
        name: themeName,
        baseFields,
        sourceTheme,
    });

    // Save as a new theme
    const saved = await saveTheme(themeName, theme, { saveSettings: false, source: 'user' });
    if (!saved) {
        return '';
    }
    power_user.theme = themeName;
    syncThemeSourceSetting(themeName, 'user');
    renderThemeSelectOptions(themeName, 'user');
    const applied = await applyTheme(themeName, { source: 'user' });
    if (applied) {
        saveSettingsDebounced();
        toastr.success(`Theme "${themeName}" generated and applied.`);
    }
    return '';
}

async function switchThemeWithRollback(themeName, { source = undefined, updateSelect = false } = {}) {
    const committedTheme = themeManager.getActiveTheme()?.name || power_user.theme;
    const committedSource = themeManager.getActiveTheme()?.source ?? power_user.theme_source;
    power_user.theme = themeName;
    syncThemeSourceSetting(themeName, source);
    const applyPromise = applyTheme(themeName, { source });
    const mySeq = applyThemeSeq;
    try {
        const applied = await applyPromise;
        if (mySeq !== applyThemeSeq) {
            return false;
        }
        if (applied) {
            const active = themeManager.getActiveTheme();
            const appliedName = active?.name || themeName;
            const appliedSource = active?.source ?? source;
            const selectValue = themeManager.getThemeKey(appliedName, appliedSource);
            power_user.theme = appliedName;
            syncThemeSourceSetting(appliedName, appliedSource);
            if (updateSelect || $('#themes').val() !== selectValue) {
                $('#themes').val(selectValue);
                syncLukerSelect(document.getElementById('themes'));
            }
            saveSettingsDebounced();
            return true;
        }
        const rollbackTheme = themeManager.getActiveTheme()?.name || committedTheme;
        const rollbackSource = themeManager.getActiveTheme()?.source ?? committedSource;
        power_user.theme = rollbackTheme;
        syncThemeSourceSetting(rollbackTheme, rollbackSource);
        $('#themes').val(themeManager.getThemeKey(rollbackTheme, rollbackSource));
        syncLukerSelect(document.getElementById('themes'));
        return false;
    } catch (err) {
        console.error('Failed to apply theme:', err);
        toastr.error(String(err?.message || err), t`Failed to apply theme.`);
        if (mySeq === applyThemeSeq) {
            const rollbackTheme = themeManager.getActiveTheme()?.name || committedTheme;
            const rollbackSource = themeManager.getActiveTheme()?.source ?? committedSource;
            power_user.theme = rollbackTheme;
            syncThemeSourceSetting(rollbackTheme, rollbackSource);
            $('#themes').val(themeManager.getThemeKey(rollbackTheme, rollbackSource));
            syncLukerSelect(document.getElementById('themes'));
        }
        return false;
    }
}

async function setThemeCallback(_, themeName) {
    if (!themeName) {
        // allow reporting of the theme name if called without args
        // for use in ST Scripts via pipe
        return power_user.theme;
    }

    // @ts-ignore
    const fuse = new Fuse(themeManager.listThemeEntries(), {
        keys: [
            { name: 'name', weight: 1 },
        ],
    });

    const results = fuse.search(themeName);
    console.debug('Theme fuzzy search results for ' + themeName, results);
    const theme = results[0]?.item;

    if (!theme) {
        toastr.warning(`Could not find theme with name: ${themeName}`);
        return '';
    }

    await switchThemeWithRollback(theme.name, { source: theme.source, updateSelect: true });
    return '';
}

async function setmovingUIPreset(_, text) {
    // @ts-ignore
    const fuse = new Fuse(movingUIPresets, {
        keys: [
            { name: 'name', weight: 1 },
        ],
    });

    const results = fuse.search(text);
    console.debug('movingUI preset fuzzy search results for ' + text, results);
    const preset = results[0]?.item;

    if (!preset) {
        toastr.warning(`Could not find preset with name: ${text}`);
        return;
    }

    power_user.movingUIPreset = preset.name;
    applyMovingUIPreset(preset.name);
    $('#movingUIPresets').val(preset.name);
    syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('movingUIPresets')));
    saveSettingsDebounced();
    return '';
}

const EPHEMERAL_STOPPING_STRINGS = [];

/**
 * Adds a stopping string to the list of stopping strings that are only used for the next generation.
 * @param {string} value The stopping string to add
 */
export function addEphemeralStoppingString(value) {
    if (!EPHEMERAL_STOPPING_STRINGS.includes(value)) {
        console.debug('Adding ephemeral stopping string:', value);
        EPHEMERAL_STOPPING_STRINGS.push(value);
    }
}

export function flushEphemeralStoppingStrings() {
    if (EPHEMERAL_STOPPING_STRINGS.length === 0) {
        return;
    }

    console.debug('Flushing ephemeral stopping strings:', EPHEMERAL_STOPPING_STRINGS);
    EPHEMERAL_STOPPING_STRINGS.splice(0, EPHEMERAL_STOPPING_STRINGS.length);
}

/**
 * Checks if the generated text should be filtered based on the auto-swipe settings.
 * @param {string} text The text to check
 * @returns {boolean} If the generated text should be filtered
 */
export function generatedTextFiltered(text) {
    /**
     * Checks if the given text contains any of the blacklisted words.
     * @param {string} text The text to check
     * @param {string[]} blacklist The list of blacklisted words
     * @param {number} threshold The number of blacklisted words that need to be present to trigger the check
     * @returns {boolean} Whether the text contains blacklisted words
     */
    function containsBlacklistedWords(text, blacklist, threshold) {
        const regex = new RegExp(`\\b(${blacklist.join('|')})\\b`, 'gi');
        const matches = text.match(regex) || [];
        return matches.length >= threshold;
    }

    // Make sure a generated text is non-empty
    // Otherwise we might get in a loop with a broken API
    text = text.trim();
    if (text.length > 0) {
        if (power_user.auto_swipe_minimum_length) {
            if (text.length < power_user.auto_swipe_minimum_length) {
                console.log('Generated text size too small');
                return true;
            }
        }
        if (power_user.auto_swipe_blacklist.length && power_user.auto_swipe_blacklist_threshold) {
            if (containsBlacklistedWords(text, power_user.auto_swipe_blacklist, power_user.auto_swipe_blacklist_threshold)) {
                console.log('Generated text has blacklisted words');
                return true;
            }
        }
    }

    return false;
}

/**
 * Gets the custom stopping strings from the power user settings.
 * @param {number | undefined} limit Number of strings to return. If 0 or undefined, returns all strings.
 * @returns {string[]} An array of custom stopping strings
 */
export function getCustomStoppingStrings(limit = undefined) {
    function getPermanent() {
        try {
            // If there's no custom stopping strings, return an empty array
            if (!power_user.custom_stopping_strings) {
                return [];
            }

            // Parse the JSON string
            let strings = JSON.parse(power_user.custom_stopping_strings);

            // Make sure it's an array
            if (!Array.isArray(strings)) {
                return [];
            }

            // Make sure all the elements are strings and non-empty.
            strings = strings.filter(s => typeof s === 'string' && s.length > 0);

            // Substitute params if necessary
            if (power_user.custom_stopping_strings_macro) {
                strings = strings.map(x => substituteParams(x));
            }

            return strings;
        } catch (error) {
            // If there's an error, return an empty array
            console.warn('Error parsing custom stopping strings:', error);
            return [];
        }
    }

    const permanent = getPermanent();
    const ephemeral = EPHEMERAL_STOPPING_STRINGS;
    const strings = [...permanent, ...ephemeral];

    // Apply the limit. If limit is 0, return all strings.
    if (limit > 0) {
        return strings.slice(0, limit);
    }

    return strings;
}

export function forceCharacterEditorTokenize() {
    $('[data-token-counter]').each(function () {
        $(document.getElementById($(this).data('token-counter'))).data('last-value-hash', '');
    });
    $('#rm_ch_create_block').trigger('input');
    $('#character_popup').trigger('input');
}

jQuery(() => {
    initThemePalettes({
        translate,
        readSavedMode: (themeKey) => getThemeOverride(themeKey)?.palette ?? null,
        writeSavedMode: (themeKey, mode) => patchThemeOverride(themeKey, { palette: mode ?? null }),
        onPaletteChange: () => {
            refreshComposerDraftLayout();
            syncThemeChromeColors();
        },
    });
    initFontLibrary({ getRequestHeaders });
    initThemeAppearance({
        translate,
        getOverride: getThemeOverride,
        patchOverride: patchThemeOverride,
        openFontManager: () => {
            void openFontManagerPopup();
        },
        onUiFontChange: () => {
            refreshComposerDraftLayout();
        },
    });

    const adjustAutocompleteDebounced = debounce(() => {
        $('.ui-autocomplete-input').each(function () {
            const isOpen = $(this).autocomplete('widget')[0].style.display !== 'none';
            if (isOpen) {
                $(this).autocomplete('search');
            }
        });
    });

    const reportZoomLevelDebounced = debounce(() => {
        const zoomLevel = parseFloat(Number(window.devicePixelRatio).toFixed(2)) || 1;
        const winWidth = window.innerWidth;
        const winHeight = window.innerHeight;
        const originalWidth = winWidth * zoomLevel;
        const originalHeight = winHeight * zoomLevel;
        console.debug(`Window resize: ${coreTruthWinWidth}x${coreTruthWinHeight} -> ${window.innerWidth}x${window.innerHeight}`);
        console.debug(`Zoom: ${zoomLevel}, X:${winWidth}, Y:${winHeight}, original: ${originalWidth}x${originalHeight} `);
        return zoomLevel;
    });

    var coreTruthWinWidth = window.innerWidth;
    var coreTruthWinHeight = window.innerHeight;
    let previousMobileViewportWidth = window.innerWidth;

    $(window).on('resize', async () => {
        if (isMobile()) {
            const currentViewportWidth = window.innerWidth;
            const didWidthChange = didMobileLayoutWidthChange(previousMobileViewportWidth, currentViewportWidth);
            previousMobileViewportWidth = currentViewportWidth;

            if (didWidthChange) {
                applyChatWidth('forced');
            }

            if (!didWidthChange && isWorldInfoEditorInputFocused()) {
                return;
            }
        }

        adjustAutocompleteDebounced();
        setHotswapsDebounced();

        if (isMobile()) {
            return;
        }

        reportZoomLevelDebounced();

        //attempt to scale movingUI elements naturally across window resizing/zooms
        //this will still break if the zoom level causes mobile styles to come into play.
        const scaleY = parseFloat(Number(window.innerHeight / coreTruthWinHeight).toFixed(4));
        const scaleX = parseFloat(Number(window.innerWidth / coreTruthWinWidth).toFixed(4));

        let didScaleMovingUI = false;
        if (Object.keys(power_user.movingUIState).length > 0) {
            for (var elmntName of Object.keys(power_user.movingUIState)) {
                var elmntState = power_user.movingUIState[elmntName];
                var oldHeight = elmntState.height;
                var oldWidth = elmntState.width;
                var oldLeft = elmntState.left;
                var oldTop = elmntState.top;
                var oldBottom = elmntState.bottom;
                var oldRight = elmntState.right;
                var newHeight, newWidth, newTop, newBottom, newLeft, newRight;

                newHeight = Number(oldHeight * scaleY).toFixed(0);
                newWidth = Number(oldWidth * scaleX).toFixed(0);
                newLeft = Number(oldLeft * scaleX).toFixed(0);
                newTop = Number(oldTop * scaleY).toFixed(0);
                newBottom = Number(oldBottom * scaleY).toFixed(0);
                newRight = Number(oldRight * scaleX).toFixed(0);
                try {
                    var elmnt = $('#' + $.escapeSelector(elmntName));
                    if (elmnt.length) {
                        console.log(`scaling ${elmntName} by ${scaleX}x${scaleY} to ${newWidth}x${newHeight}`);
                        elmnt.css('height', newHeight);
                        elmnt.css('width', newWidth);
                        elmnt.css('inset', `${newTop}px ${newRight}px ${newBottom}px ${newLeft}px`);
                        power_user.movingUIState[elmntName].height = newHeight;
                        power_user.movingUIState[elmntName].width = newWidth;
                        power_user.movingUIState[elmntName].top = newTop;
                        power_user.movingUIState[elmntName].bottom = newBottom;
                        power_user.movingUIState[elmntName].left = newLeft;
                        power_user.movingUIState[elmntName].right = newRight;
                        didScaleMovingUI = true;
                    } else {
                        console.log(`skipping ${elmntName} because it doesn't exist in the DOM`);
                    }
                } catch (err) {
                    console.log(`error occurred while processing ${elmntName}: ${err}`);
                }
            }
        } else {
            console.debug('aborting MUI reset', Object.keys(power_user.movingUIState).length);
        }
        if (didScaleMovingUI) {
            saveSettingsDebounced();
        }
        coreTruthWinWidth = window.innerWidth;
        coreTruthWinHeight = window.innerHeight;
    });

    // Settings that go to settings.json
    $('#collapse-newlines-checkbox').on('change', function () {
        power_user.collapse_newlines = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    // include newline is the child of trim sentences
    // if include newline is checked, trim sentences must be checked
    // if trim sentences is unchecked, include newline must be unchecked
    $('#trim_sentences_checkbox').on('change', function () {
        power_user.trim_sentences = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#single_line').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.single_line = value;
        saveSettingsDebounced();
    });

    $('#context_derived').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.context_derived = value;
        saveSettingsDebounced();
    });

    $('#context_derived').on('change', function () {
        $('#context_derived').parent().find('i').toggleClass('toggleEnabled', !!power_user.context_derived);
    });

    $('#instruct_derived').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.instruct_derived = value;
        saveSettingsDebounced();
    });

    $('#instruct_derived').on('change', function () {
        $('#instruct_derived').parent().find('i').toggleClass('toggleEnabled', !!power_user.instruct_derived);
    });

    $('#context_size_derived').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.context_size_derived = value;
        saveSettingsDebounced();
    });

    $('#context_size_derived').on('change', function () {
        $('#context_size_derived').prop('checked', !!power_user.context_size_derived);
    });

    $('#context_story_string_position').on('input', function () {
        const value = Number($(this).val());
        $('#context_story_string_inject_settings').toggle(value === extension_prompt_types.IN_CHAT);
    });

    $('#bind_model_templates').on('input', function () {
        if (bindModelTemplates(power_user, online_status)) {
            saveSettingsDebounced();
        }
    });

    $('#bind_model_templates').on('change', updateBindModelTemplatesState);

    $('#always-force-name2-checkbox').on('change', function () {
        power_user.always_force_name2 = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#markdown_escape_strings').on('input', function () {
        power_user.markdown_escape_strings = String($(this).val());
        saveSettingsDebounced();
        reloadMarkdownProcessor();
    });

    $('#start_reply_with').on('input', function () {
        power_user.user_prompt_bias = String($(this).val());
        saveSettingsDebounced();
    });

    $('#chat-show-reply-prefix-checkbox').on('change', function () {
        power_user.show_user_prompt_bias = !!$(this).prop('checked');
        reloadCurrentChat();
        saveSettingsDebounced();
    });

    $('#auto_continue_enabled').on('change', function () {
        power_user.auto_continue.enabled = $(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#auto_continue_allow_chat_completions').on('change', function () {
        power_user.auto_continue.allow_chat_completions = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#auto_continue_target_length').on('input', function () {
        power_user.auto_continue.target_length = Number($(this).val());
        saveSettingsDebounced();
    });

    $('#example_messages_behavior').on('change', function () {
        const selectedOption = String($(this).find(':selected').val());
        console.log('Setting example messages behavior to', selectedOption);

        switch (selectedOption) {
            case 'normal':
                power_user.pin_examples = false;
                power_user.strip_examples = false;
                break;
            case 'keep':
                power_user.pin_examples = true;
                power_user.strip_examples = false;
                break;
            case 'strip':
                power_user.pin_examples = false;
                power_user.strip_examples = true;
                break;
        }

        console.debug('power_user.pin_examples', power_user.pin_examples);
        console.debug('power_user.strip_examples', power_user.strip_examples);

        saveSettingsDebounced();
    });

    $('#fast_ui_mode').on('change', function () {
        power_user.fast_ui_mode = $(this).prop('checked');
        switchUiMode();
        saveSettingsDebounced();
    });

    $('#waifuMode').on('change', () => {
        power_user.waifuMode = !!$('#waifuMode').prop('checked');
        switchWaifuMode();
        saveSettingsDebounced();
    });

    customCssEditorController.syncHostAttrs();
    registerCustomCssVisibleCallback(() => customCssEditorController.onDrawerOpened());

    $('#customCSS_maximize').on('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openCustomCssMaximizeModal();
    });

    $('#ui_preset_derive_button').on('click', () => {
        void deriveTheme({ promptForName: false, focusCustomCss: true, suffix: 'Custom' }).catch((err) => {
            console.error('Failed to derive theme:', err);
            toastr.error(String(err?.message || err), t`Failed to apply theme.`);
        });
    });

    $('#customCSS_draft_primary_btn').on('click', () => {
        if (!pendingThemeDraftState) {
            return;
        }
        if (pendingThemeDraftState.mode === 'conflict') {
            clearLocalThemeCssDraft(pendingThemeDraftState.themeKey);
            pendingThemeDraftState = null;
            syncThemeActionControls();
            return;
        }
        void updateTheme().catch((err) => {
            console.error('Failed to update theme:', err);
            toastr.error(String(err?.message || err), t`Theme could not be saved`);
        });
    });

    $('#customCSS_draft_secondary_btn').on('click', () => {
        if (!pendingThemeDraftState) {
            return;
        }
        if (pendingThemeDraftState.mode === 'conflict') {
            const {
                themeKey,
                draftCss,
                draftScalars,
                serverBaseCss,
                serverBaseScalars,
                serverBaseHash,
                serverScalarsBaseHash,
            } = pendingThemeDraftState;
            themeManager.setThemeDraft({ css: draftCss, scalars: draftScalars }, { notify: false });
            writeLocalThemeDraft(themeKey, {
                baseCss: serverBaseCss,
                draftCss,
                baseScalars: serverBaseScalars,
                draftScalars,
            });
            pendingThemeDraftState = {
                mode: 'draft',
                themeKey,
                draftCss,
                draftScalars: { ...(draftScalars || {}) },
                serverBaseCss,
                serverBaseScalars: { ...(serverBaseScalars || {}) },
                serverBaseHash,
                serverScalarsBaseHash,
            };
            applyAllThemeSkinScalarsToDomAndUi();
            applyCustomCSS();
            syncThemeActionControls();
            return;
        }
        discardActiveThemeDraft();
    });

    $('#customCSSEnabled').on('input', function () {
        setCustomCssEnabled(!!$(this).prop('checked'));
    });

    $('#movingUImode').on('change', function () {
        power_user.movingUI = $(this).prop('checked');
        switchMovingUI();
        saveSettingsDebounced();
    });

    $('#noShadowsmode').on('change', function () {
        if (!isThemeSkinEditable()) {
            $(this).prop('checked', power_user.noShadows);
            return;
        }
        power_user.noShadows = !!$(this).prop('checked');
        applyNoShadows();
    });

    $('#movingUIreset').on('click', resetMovablePanels);

    $('#avatar_style').on('change', function () {
        const value = Number($(this).find(':selected').val());
        power_user.avatar_style = value;
        applyAvatarStyle();
    });

    $('#avatar_style_reset_btn').on('click', (e) => {
        e.preventDefault();
        resetThemeLayoutOverride('avatar_style');
    });

    $('#chat_display').on('change', function () {
        const value = Number($(this).find(':selected').val());
        power_user.chat_display = value;
        applyChatDisplay();
    });

    $('#chat_display_reset_btn').on('click', (e) => {
        e.preventDefault();
        resetThemeLayoutOverride('chat_display');
    });

    $('#toastr_position').on('change', function () {
        const value = $(this).find(':selected').val();
        power_user.toastr_position = String(value);
        applyToastrPosition();
        saveSettingsDebounced();
    });

    $('#chat_width_slider').on('input', function (e, data) {
        const applyMode = data?.forced ? 'forced' : 'normal';
        power_user.chat_width = Number($(this).val());
        applyChatWidth(applyMode);
        saveSettingsDebounced();
        setHotswapsDebounced();
    });

    $('#chat_truncation').on('input', function () {
        power_user.chat_truncation = Number($('#chat_truncation').val());
        $('#chat_truncation_counter').val(power_user.chat_truncation);
        saveSettingsDebounced();
    });

    $('#streaming_fps').on('input', function () {
        power_user.streaming_fps = Number($('#streaming_fps').val());
        $('#streaming_fps_counter').val(power_user.streaming_fps);
        saveSettingsDebounced();
    });

    $('#smooth_streaming').on('input', function () {
        power_user.smooth_streaming = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#smooth_streaming_no_think').on('input', function () {
        power_user.smooth_streaming_no_think = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#smooth_streaming_speed').on('input', function () {
        power_user.smooth_streaming_speed = Number($('#smooth_streaming_speed').val());
        saveSettingsDebounced();
    });

    $('#stream_fade_in').on('input', function () {
        power_user.stream_fade_in = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('input[name="font_scale"]').on('input', async function (e, data) {
        const applyMode = data?.forced ? 'forced' : 'normal';
        power_user.font_scale = Number($(this).val());
        $('#font_scale_counter').val(power_user.font_scale);
        applyFontScale(applyMode);
        saveSettingsDebounced();
    });

    const colorPickerBlockEl = document.getElementById('color-picker-block');
    if (colorPickerBlockEl) {
        const blockReadonlyPickerInteraction = (event) => {
            if (!isThemeSkinEditable()) {
                event.preventDefault();
                event.stopPropagation();
            }
        };
        colorPickerBlockEl.addEventListener('click', blockReadonlyPickerInteraction, true);
        colorPickerBlockEl.addEventListener('pointerdown', blockReadonlyPickerInteraction, true);
        colorPickerBlockEl.addEventListener('keydown', blockReadonlyPickerInteraction, true);
    }

    $('input[name="blur_strength"]').on('input', async function () {
        if (!isThemeSkinEditable()) {
            $('#blur_strength, #blur_strength_counter').val(power_user.blur_strength);
            return;
        }
        power_user.blur_strength = Number($(this).val());
        $('#blur_strength_counter').val(power_user.blur_strength);
        applyBlurStrength();
    });

    $('input[name="shadow_width"]').on('input', async function () {
        if (!isThemeSkinEditable()) {
            $('#shadow_width, #shadow_width_counter').val(power_user.shadow_width);
            return;
        }
        power_user.shadow_width = Number($(this).val());
        $('#shadow_width_counter').val(power_user.shadow_width);
        applyShadowWidth();
    });

    for (const def of THEME_COLOR_PICKER_DEFS) {
        $(def.selector).on('change', (/** @type {ColorPickerEvent} */ evt) => {
            if (syncingThemeColorPickersDepth > 0) {
                return;
            }
            if (!isThemeSkinEditable()) {
                syncColorPickerElementAttr(def.selector, power_user[def.key]);
                return;
            }
            power_user[def.key] = evt.detail.rgba;
            applyThemeColor(def.type);
        });
    }

    $('#themes').on('change', async function () {
        const $selected = $(this).find(':selected');
        const themeSelected = String($selected.attr('data-theme-name') || $selected.val() || '');
        const rawSource = $selected.attr('data-theme-source');
        const source = (rawSource === 'user' || rawSource === 'builtin') ? rawSource : undefined;
        await switchThemeWithRollback(themeSelected, { source });
    });

    const themesSelectEl = document.getElementById('themes');
    if (themesSelectEl instanceof HTMLSelectElement) {
        enhanceLukerSelect(themesSelectEl, {
            searchPlaceholder: t`Search...`,
            translate,
            actions: {
                deleteButtonTitle: t`Delete a theme`,
                canDelete: ({ element }) => {
                    const name = element?.dataset?.themeName || '';
                    const source = element?.dataset?.themeSource || '';
                    return source === 'user' && Boolean(name) && themeManager.hasUserTheme(name);
                },
                onDelete: async ({ element }) => {
                    const name = element?.dataset?.themeName || '';
                    if (!name) {
                        return;
                    }
                    await deleteThemeInteractive(name);
                },
                onBulkDelete: async (items) => {
                    const names = Array.from(new Set(
                        items
                            .filter((item) => item.element?.dataset?.themeSource === 'user')
                            .map((item) => item.element?.dataset?.themeName || '')
                            .filter(Boolean),
                    ));
                    if (!names.length) {
                        return;
                    }
                    await deleteThemesInteractive(names);
                },
                bulkDeleteButtonTitle: t`Delete a theme`,
                onBulkExport: async (items) => {
                    const names = Array.from(new Set(
                        items
                            .filter((item) => item.element?.dataset?.themeSource === 'user')
                            .map((item) => item.element?.dataset?.themeName || '')
                            .filter(Boolean),
                    ));
                    if (!names.length) {
                        return;
                    }
                    try {
                        await exportUserThemesAsZip(names);
                    } catch (error) {
                        console.error('Failed to export themes', error);
                        toastr.error(String(error?.message || error), t`Failed to export themes`);
                    }
                },
                bulkExportButtonTitle: t`Export`,
                selectAllTitle: t`Select all`,
                selectedLabel: t`Selected`,
            },
        });
    }

    $('#movingUIPresets').on('change', async function () {
        console.log('saw MUI preset change');
        const movingUIPresetSelected = String($(this).find(':selected').val());
        power_user.movingUIPreset = movingUIPresetSelected;
        await applyMovingUIPreset(movingUIPresetSelected);
        saveSettingsDebounced();
    });

    mountThemeRenameButton({
        title: t`Rename`,
        onRename: () => {
            void renameThemeInteractive().catch((err) => {
                console.error('Failed to rename theme:', err);
                const errMsg = String(err?.message || err);
                toastr.error(t`Rename failed: ${errMsg}`);
            });
        },
    });
    syncThemeActionControls();
    $('#ui-preset-save-button').on('click', () => {
        void deriveTheme({ promptForName: true, suffix: 'Copy' }).catch((err) => {
            console.error('Failed to derive theme:', err);
            toastr.error(String(err?.message || err), t`Failed to apply theme.`);
        });
    });
    $('#ui-preset-update-button').on('click', () => {
        void updateTheme().catch((err) => {
            console.error('Failed to update theme:', err);
            toastr.error(String(err?.message || err), t`Theme could not be saved`);
        });
    });
    $('#ui-preset-delete-button').on('click', () => {
        void deleteTheme().catch((err) => {
            console.error('Failed to delete theme:', err);
            toastr.error(String(err?.message || err), t`Failed to delete theme. Check the console for more information.`);
        });
    });
    $('#movingui-preset-save-button').on('click', saveMovingUI);

    $('#never_resize_avatars').on('input', function () {
        power_user.never_resize_avatars = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#fast_token_preview').on('input', function () {
        power_user.fast_token_preview = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#show_card_avatar_urls').on('input', function () {
        power_user.show_card_avatar_urls = !!$(this).prop('checked');
        printCharactersDebounced();
        saveSettingsDebounced();
    });

    $('#play_message_sound').on('input', function () {
        power_user.play_message_sound = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#play_sound_unfocused').on('input', function () {
        power_user.play_sound_unfocused = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#message_complete_notification').on('input', async function () {
        const enabled = !!$(this).prop('checked');
        if (!enabled) {
            clearDisplayedMessageProgressNotification();
        }
        await applyMessageNotificationPreference({
            enabled,
            markCompleted: true,
            persistMode: 'debounced',
        });
        if (enabled) {
            await ensureMessageNotificationPermission();
            const deviceStorage = accountLocalStorage(null);
            if (canUseIOSBridgeNotifications()) {
                deviceStorage.setItem(NOTIFICATION_PERMISSION_STORAGE_KEY, 'handled');
            } else if (deviceStorage.getItem(NOTIFICATION_PERMISSION_STORAGE_KEY) === 'dismissed') {
                deviceStorage.removeItem(NOTIFICATION_PERMISSION_STORAGE_KEY);
            }
        }
    });

    $('#message_complete_notification_detail_mode').on('input', function () {
        power_user.message_complete_notification_detail_mode = normalizeMessageNotificationDetailMode(String($(this).val()));
        saveSettingsDebounced();
    });

    $('#auto_save_msg_edits').on('input', function () {
        power_user.auto_save_msg_edits = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#character_sort_order').on('change', function () {
        const field = String($(this).find(':selected').data('field'));
        // Save sort order, but do not save search sorting, as this is a temporary sorting option
        if (field !== 'search') {
            power_user.sort_field = field;
            power_user.sort_order = $(this).find(':selected').data('order');
            power_user.sort_rule = $(this).find(':selected').data('rule');
        }
        printCharactersDebounced();
        saveSettingsDebounced();
    });

    $('#gestures-checkbox').on('change', function () {
        power_user.gestures = !!$('#gestures-checkbox').prop('checked');
        saveSettingsDebounced();
    });

    $('#arrow-key-swipes').on('change', function () {
        power_user.arrow_key_swipes = !!$('#arrow-key-swipes').prop('checked');
        saveSettingsDebounced();
    });

    $('#auto_swipe').on('input', function () {
        power_user.auto_swipe = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#auto_swipe_blacklist').on('input', function () {
        power_user.auto_swipe_blacklist = String($(this).val())
            .split(',')
            .map(str => str.trim())
            .filter(str => str);
        console.log('power_user.auto_swipe_blacklist', power_user.auto_swipe_blacklist);
        saveSettingsDebounced();
    });

    $('#auto_swipe_minimum_length').on('input', function () {
        const number = Number($(this).val());
        if (!isNaN(number)) {
            power_user.auto_swipe_minimum_length = number;
            saveSettingsDebounced();
        }
    });

    $('#auto_swipe_blacklist_threshold').on('input', function () {
        const number = Number($(this).val());
        if (!isNaN(number)) {
            power_user.auto_swipe_blacklist_threshold = number;
            saveSettingsDebounced();
        }
    });

    $('#auto_fix_generated_markdown').on('input', function () {
        power_user.auto_fix_generated_markdown = !!$(this).prop('checked');
        reloadCurrentChat();
        saveSettingsDebounced();
    });

    registerDebugMenuAction('toggle-frontend-debug-log', () => {
        power_user.frontend_debug_logging = !power_user.frontend_debug_logging;
        setDebugMenuToggleState('toggle-frontend-debug-log', power_user.frontend_debug_logging);
        setFrontendConsoleDebugLoggingEnabled(power_user.frontend_debug_logging, { announce: true });
        saveSettingsDebounced();
    });

    registerDebugMenuAction('toggle-android-debug-recording', () => {
        power_user.android_debug_recording = !power_user.android_debug_recording;
        setDebugMenuToggleState('toggle-android-debug-recording', power_user.android_debug_recording);
        const needsRestart = setAndroidDebugRecordingEnabled(power_user.android_debug_recording);
        if (needsRestart) {
            toastr.warning(
                t`The current WebView won't be inspected until you fully restart the app. Turning it on now only covers renderers created after this point.`,
                t`Debug recording enabled`,
                { timeOut: 10000, extendedTimeOut: 5000 },
            );
        }
        saveSettingsDebounced();
    });

    registerDebugMenuAction('toggle-self-profiling', async () => {
        power_user.self_profiling_enabled = !power_user.self_profiling_enabled;
        setDebugMenuToggleState('toggle-self-profiling', power_user.self_profiling_enabled);
        setSelfProfilerPreference(power_user.self_profiling_enabled);
        await syncSelfProfilerEnabled(power_user.self_profiling_enabled);
        saveSettingsDebounced();

        if (!power_user.self_profiling_enabled || !settingsReady) {
            return;
        }

        const shouldReload = await callGenericPopup(
            t`To activate JS Self-Profiling at the earliest page lifecycle stage, reload this page now?`,
            POPUP_TYPE.CONFIRM,
            '',
            {
                okButton: t`Reload now`,
                cancelButton: t`Later`,
            },
        );

        if (shouldReload) {
            window.location.reload();
        }
    });

    registerDebugMenuAction('download-perf-report', async () => {
        try {
            await downloadCurrentSelfProfileReport();
            toastr.success(t`Performance profile downloaded.`, t`JS Self-Profiling`);
        } catch (error) {
            console.warn('Failed to download self profile report', error);
            toastr.error(t`Unable to download profile report. Ensure profiling is enabled and browser supports Profiler API.`, t`JS Self-Profiling`);
        }
    });

    $('#console_log_prompts').on('input', function () {
        power_user.console_log_prompts = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#request_token_probabilities').on('input', function () {
        power_user.request_token_probabilities = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#show_group_chat_queue').on('input', function () {
        power_user.show_group_chat_queue = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#auto_scroll_chat_to_bottom').on('input', function () {
        power_user.auto_scroll_chat_to_bottom = !!$(this).prop('checked');
        syncAutoScrollSettingsUi();
        saveSettingsDebounced();
    });

    $('#auto_scroll_to_new_message_top').on('input', function () {
        power_user.auto_scroll_to_new_message_top = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#tokenizer').on('change', function () {
        const value = $(this).find(':selected').val();
        power_user.counting_tokenizer = Number(value);
        saveSettingsDebounced();

        // Trigger character editor re-tokenize
        forceCharacterEditorTokenize();
    });

    $('#encoding_tokenizer').on('change', function () {
        const value = $(this).find(':selected').val();
        power_user.encoding_tokenizer = Number(value);
        BIAS_CACHE.clear();
        saveSettingsDebounced();
    });

    $('#send_on_enter').on('change', function () {
        const value = $(this).find(':selected').val();
        power_user.send_on_enter = Number(value);
        saveSettingsDebounced();
    });

    $('#confirm_message_delete').on('input', function () {
        power_user.confirm_message_delete = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    initAppEndpointControls();

    $('#reload_chat').on('click', async function () {
        const currentChatId = getCurrentChatId();
        if (currentChatId !== undefined && currentChatId !== null) {
            if (!(await saveSettings()).ok) return;
            const saved = await saveChatConditional();
            if (saved === false) return;
            await reloadCurrentChat();
        }
    });

    $('#allow_name1_display').on('input', function () {
        power_user.allow_name1_display = !!$(this).prop('checked');
        reloadCurrentChat();
        saveSettingsDebounced();
    });

    $('#allow_name2_display').on('input', function () {
        power_user.allow_name2_display = !!$(this).prop('checked');
        reloadCurrentChat();
        saveSettingsDebounced();
    });

    $('#token_padding').on('input', function () {
        power_user.token_padding = Number($(this).val());
        saveSettingsDebounced();
    });

    $('#messageTimerEnabled').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.timer_enabled = value;
        switchTimer();
        saveSettingsDebounced();
    });

    $('#messageTimestampsEnabled').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.timestamps_enabled = value;
        switchTimestamps();
        saveSettingsDebounced();
    });

    $('#messageModelIconEnabled').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.timestamp_model_icon = value;
        switchIcons();
        saveSettingsDebounced();
    });

    $('#messageTokensEnabled').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.message_token_count_enabled = value;
        switchTokenCount();
        saveSettingsDebounced();
    });

    $('#expandMessageActions').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.expand_message_actions = value;
        switchMessageActions();
        saveSettingsDebounced();
    });

    $('#enableZenSliders').on('input', function () {
        const value = !!$(this).prop('checked');
        if (power_user.enableLabMode === true && value === true) {
            //disallow zenSliders while Lab Mode is active
            toastr.warning(t`Disable Mad Lab Mode before enabling Zen Sliders`);
            $(this).prop('checked', false).trigger('input');
            return;
        }
        power_user.enableZenSliders = value;
        switchZenSliders();
        saveSettingsDebounced();
    });

    $('#enableLabMode').on('input', function (event, { fromInit = false } = {}) {
        const value = !!$(this).prop('checked');
        if (power_user.enableZenSliders === true && value === true) {
            //disallow Lab Mode if ZenSliders are active
            toastr.warning(t`Disable Zen Sliders before enabling Mad Lab Mode`);
            $(this).prop('checked', false).trigger('input');
            return;
        }

        power_user.enableLabMode = value;
        switchLabMode({ noReset: fromInit });
        saveSettingsDebounced();
    });

    $('#mesIDDisplayEnabled').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.mesIDDisplay_enabled = value;
        switchMesIDDisplay();
        saveSettingsDebounced();
    });

    $('#hideChatAvatarsEnabled').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.hideChatAvatars_enabled = value;
        switchHideChatAvatars();
        saveSettingsDebounced();
    });

    $('#hotswapEnabled').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.hotswap_enabled = value;
        switchHotswap();
        saveSettingsDebounced();
    });

    $('#immersiveKeepTopBar').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.immersive_mode_keep_top_bar = value;
        if (document.body.classList.contains('luker-immersive-mode')) {
            document.body.classList.toggle('luker-immersive-keep-top-bar', value);
        }
        saveSettingsDebounced();
    });

    $('#expand_composer_on_long_draft').on('input', function () {
        power_user.expand_composer_on_long_draft = !!$(this).prop('checked');
        switchExpandComposerOnLongDraft();
        saveSettingsDebounced();
    });

    $('#luker_mobile_keep_alive').on('change', function () {
        const desired = !!$(this).prop('checked');
        applyMobileKeepAliveFromUser(desired);
    });

    $('#luker_open_external_links_in_browser').on('change', function () {
        const value = !!$(this).prop('checked');
        power_user.luker_open_external_links_in_browser = value;
        saveSettingsDebounced();
        pushExternalLinkPolicy(value);
    });

    $('#prefer_character_prompt').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.prefer_character_prompt = value;
        saveSettingsDebounced();
    });

    $('#prefer_character_jailbreak').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.prefer_character_jailbreak = value;
        saveSettingsDebounced();
    });

    $('#continue_on_send').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.continue_on_send = value;
        saveSettingsDebounced();
    });

    $('#quick_continue').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.quick_continue = value;
        $('#mes_continue').css('display', value ? '' : 'none');
        saveSettingsDebounced();
    });

    initImpersonateSettingsUi({
        getContextFn: () => globalThis.Luker?.getContext?.() ?? null,
        powerUser: power_user,
        saveSettingsDebounced,
        eventSource,
        eventTypes: event_types,
    });

    $('#trim_spaces').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.trim_spaces = value;
        saveSettingsDebounced();
    });

    $('#relaxed_api_urls').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.relaxed_api_urls = value;
        saveSettingsDebounced();
    });

    $('#world_import_dialog').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.world_import_dialog = value;
        saveSettingsDebounced();
    });

    $('#enable_auto_select_input').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.enable_auto_select_input = value;
        saveSettingsDebounced();
    });

    $('#enable_md_hotkeys').on('input', function () {
        const value = !!$(this).prop('checked');
        power_user.enable_md_hotkeys = value;
        toggleMDHotkeyIconDisplay();
        saveSettingsDebounced();
    });

    $('#spoiler_free_mode').on('input', function () {
        power_user.spoiler_free_mode = !!$(this).prop('checked');
        switchSpoilerMode();
        saveSettingsDebounced();
    });

    $('#spoiler_free_desc_button').on('click', function (e) {
        e.stopPropagation();
        peekSpoilerMode();
        $(this).toggleClass('fa-eye fa-eye-slash');
    });

    $('#custom_stopping_strings').on('input', function () {
        power_user.custom_stopping_strings = String($(this).val()).trim();
        saveSettingsDebounced();
    });

    $('#custom_stopping_strings_macro').on('change', function () {
        power_user.custom_stopping_strings_macro = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#fuzzy_search_checkbox').on('input', function () {
        power_user.fuzzy_search = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#persona_show_notifications').on('input', function () {
        power_user.persona_show_notifications = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#persona_allow_multi_connections').on('input', function () {
        power_user.persona_allow_multi_connections = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#persona_auto_lock').on('input', function () {
        power_user.persona_auto_lock = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#encode_tags').on('input', async function () {
        power_user.encode_tags = !!$(this).prop('checked');
        await reloadCurrentChat();
        saveSettingsDebounced();
    });

    $('#experimental_macro_engine').on('input', function () {
        power_user.experimental_macro_engine = !!$(this).prop('checked');
        saveSettingsDebounced();

        // Check if the app is ready before showing the toast
        if (!settingsReady) {
            return;
        }

        eventSource.once(event_types.SETTINGS_UPDATED, function () {
            toastr.warning(
                t`Click here to reload.`,
                t`Toggling the Experimental Macro Engine requires a reload.`,
                {
                    onclick: () => window.location.reload(),
                    timeOut: 10000,
                    preventDuplicates: true,
                },
            );
        });
    });

    $('#disable_group_trimming').on('input', function () {
        power_user.disable_group_trimming = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#debug_menu').on('click', function () {
        showDebugMenu();
    });

    $('#bogus_folders').on('input', function () {
        power_user.bogus_folders = !!$(this).prop('checked');
        printCharactersDebounced();
        saveSettingsDebounced();
    });

    $('#zoomed_avatar_magnification').on('input', function () {
        power_user.zoomed_avatar_magnification = !!$(this).prop('checked');
        printCharactersDebounced();
        saveSettingsDebounced();
    });

    $('#aux_field').on('change', function () {
        const value = $(this).find(':selected').val();
        power_user.aux_field = String(value);
        printCharactersDebounced();
        saveSettingsDebounced();
    });

    $('#tag_import_setting').on('change', function () {
        const value = $(this).find(':selected').val();
        power_user.tag_import_setting = Number(value);
        saveSettingsDebounced();
    });

    $('#stscript_autocomplete_state').on('input', function () {
        power_user.stscript.autocomplete.state = Number($(this).val());
        saveSettingsDebounced();
    });

    $('#stscript_autocomplete_autoHide').on('input', function () {
        power_user.stscript.autocomplete.autoHide = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#stscript_autocomplete_showInAllMacroFields').on('input', function () {
        power_user.stscript.autocomplete.showInAllMacroFields = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#stscript_matching').on('change', function () {
        const value = $(this).find(':selected').val();
        power_user.stscript.matching = String(value);
        saveSettingsDebounced();
    });

    $('#stscript_autocomplete_style').on('change', function () {
        const value = $(this).find(':selected').val();
        power_user.stscript.autocomplete.style = String(value);
        document.body.setAttribute('data-stscript-style', power_user.stscript.autocomplete.style);
        saveSettingsDebounced();
    });

    $('#stscript_autocomplete_select').on('change', function () {
        const value = $(this).find(':selected').val();
        power_user.stscript.autocomplete.select = parseInt(String(value));
        saveSettingsDebounced();
    });

    $('#stscript_autocomplete_font_scale').on('input', function () {
        const value = $(this).val();
        $('#stscript_autocomplete_font_scale_counter').val(value);
        power_user.stscript.autocomplete.font.scale = Number(value);
        document.body.style.setProperty('--ac-font-scale', value.toString());
        window.dispatchEvent(new Event('resize', { bubbles: true }));
        saveSettingsDebounced();
    });
    $('#stscript_autocomplete_font_scale_counter').on('input', function () {
        const value = $(this).val();
        $('#stscript_autocomplete_font_scale').val(value);
        power_user.stscript.autocomplete.font.scale = Number(value);
        document.body.style.setProperty('--ac-font-scale', value.toString());
        window.dispatchEvent(new Event('resize', { bubbles: true }));
        saveSettingsDebounced();
    });

    $('#stscript_autocomplete_width_left').on('input', function () {
        const value = $(this).val();
        power_user.stscript.autocomplete.width.left = Number(value);
        /**@type {HTMLElement}*/(this.closest('.doubleRangeInputContainer')).style.setProperty('--value', value.toString());
        window.dispatchEvent(new Event('resize', { bubbles: true }));
        saveSettingsDebounced();
    });

    $('#stscript_autocomplete_width_right').on('input', function () {
        const value = $(this).val();
        power_user.stscript.autocomplete.width.right = Number(value);
        /**@type {HTMLElement}*/(this.closest('.doubleRangeInputContainer')).style.setProperty('--value', value.toString());
        window.dispatchEvent(new Event('resize', { bubbles: true }));
        saveSettingsDebounced();
    });

    $('#stscript_parser_flag_strict_escaping').on('click', function () {
        const value = $(this).prop('checked');
        power_user.stscript.parser.flags[PARSER_FLAG.STRICT_ESCAPING] = value;
        saveSettingsDebounced();
    });

    $('#stscript_parser_flag_replace_getvar').on('click', function () {
        const value = $(this).prop('checked');
        power_user.stscript.parser.flags[PARSER_FLAG.REPLACE_GETVAR] = value;
        saveSettingsDebounced();
    });

    $('#restore_user_input').on('input', function () {
        power_user.restore_user_input = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#reduced_motion').on('input', function () {
        power_user.reduced_motion = !!$(this).prop('checked');
        switchReducedMotion();
        saveSettingsDebounced();
    });

    $('#compact_input_area').on('input', function () {
        power_user.compact_input_area = !!$(this).prop('checked');
        switchCompactInputArea();
        saveSettingsDebounced();
    });

    $('#show_swipe_num_all_messages').on('input', function () {
        power_user.show_swipe_num_all_messages = !!$(this).prop('checked');
        switchSwipeNumAllMessages();
        saveSettingsDebounced();
    });

    $('#auto-connect-checkbox').on('input', function () {
        power_user.auto_connect = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#auto-load-chat-checkbox').on('input', function () {
        power_user.auto_load_chat = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#forbid_external_media').on('input', function () {
        power_user.forbid_external_media = !!$(this).prop('checked');
        saveSettingsDebounced();
        reloadCurrentChat();
    });

    $('#message_media_lazy_load').on('input', async function () {
        power_user.message_media_lazy_load = !!$(this).prop('checked');
        saveSettingsDebounced();
        await reloadCurrentChat();
    });

    $('#pin_styles').on('input', function () {
        power_user.pin_styles = !!$(this).prop('checked');
        saveSettingsDebounced();
        applyStylePins();
    });

    $('#click_to_edit').on('input', function () {
        power_user.click_to_edit = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#ui_preset_import_button').on('click', function () {
        $('#ui_preset_import_file').trigger('click');
    });

    $('#ui_preset_import_file').on('change', async function () {
        const inputElement = this instanceof HTMLInputElement && this;

        try {
            const file = inputElement?.files?.[0];
            await importTheme(file);
        } catch (error) {
            console.error('Error importing UI theme', error);
            toastr.error(String(error), 'Failed to import UI theme');
        } finally {
            if (inputElement) {
                inputElement.value = null;
            }
        }
    });

    $('#ui_preset_export_button').on('click', async function () {
        await exportTheme();
    });

    $('#media_display').on('input', async function () {
        power_user.media_display = $(this).val().toString();
        saveSettingsDebounced();
        if (isMediaDisplayReloadNeeded()) {
            await reloadCurrentChat();
        }
    });

    $('#image_overswipe').on('input', function () {
        power_user.image_overswipe = $(this).val().toString();
        saveSettingsDebounced();
    });

    $(document).on('click', '#debug_table [data-debug-function]', function () {
        const functionId = $(this).data('debug-function');
        const functionRecord = debug_functions.find(f => f.functionId === functionId);

        if (functionRecord) {
            functionRecord.func();
        } else {
            console.warn(`Debug function ${functionId} not found`);
        }
    });

    $(window).on('focus', function () {
        browser_has_focus = true;
        closeActiveMessageProgressNotification();
    });

    $(window).on('blur', function () {
        browser_has_focus = false;
        maybeShowBrowserMessageProgressNotification();
    });

    $(document).on('visibilitychange', function () {
        if (document.visibilityState === 'visible' && !hasNativeBackgroundMarker(document)) {
            closeActiveMessageProgressNotification();
            return;
        }
        maybeShowBrowserMessageProgressNotification();
    });

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'custom-css',
        callback: (_, value) => {
            const state = String(value ?? '').trim().toLowerCase();
            if (state === 'toggle') {
                setCustomCssEnabled(power_user.custom_css_enabled === false);
            } else if (isTrueBoolean(state)) {
                setCustomCssEnabled(true);
            } else if (isFalseBoolean(state)) {
                setCustomCssEnabled(false);
            }
            return String(power_user.custom_css_enabled !== false);
        },
        returns: 'whether the Custom CSS is applied: true or false',
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'the state to set. Without it, only the current state is returned',
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: commonEnumProviders.boolean('onOffToggle'),
            }),
        ],
        helpString: `
            <div>
                Turns the Custom CSS of the User Settings on or off, or returns whether it is applied. The CSS text itself is kept.
            </div>
            <div>
                <strong>Examples:</strong>
                <ul>
                    <li><pre><code class="language-stscript">/custom-css off</code></pre></li>
                    <li><pre><code class="language-stscript">/custom-css toggle</code></pre></li>
                    <li><pre><code class="language-stscript">/custom-css | /echo</code></pre></li>
                </ul>
            </div>
        `,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'vn',
        callback: toggleWaifu,
        helpString: 'Swaps Visual Novel Mode On/Off',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'newchat',
        /** @type {(args: { delete: string?}, string) => Promise<''>} */
        callback: async (args, _) => {
            await doNewChat({ deleteCurrentChat: isTrueBoolean(args.delete) });
            return '';
        },
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'delete',
                description: 'delete the current chat',
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
                enumList: commonEnumProviders.boolean('trueFalse')(),
            }),
        ],
        helpString: 'Start a new chat with the current character',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'random',
        callback: doRandomChat,
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'optional tag name',
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: () => tags.filter(tag => Object.values(tag_map).some(x => x.includes(tag.id))).map(tag => new SlashCommandEnumValue(tag.name, null, enumTypes.enum, enumIcons.tag)),
            }),
        ],
        helpString: 'Start a new chat with a random character. If an argument is provided, only considers characters that have the specified tag.',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'del',
        callback: doDelMode,
        aliases: ['delete', 'delmode'],
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'toolcalls',
                description: 'also delete associated tool-call messages',
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'true',
                enumList: commonEnumProviders.boolean('trueFalse')(),
            }),
        ],
        unnamedArgumentList: [
            new SlashCommandArgument(
                'optional number', [ARGUMENT_TYPE.NUMBER], false,
            ),
        ],
        helpString: 'Enter message deletion mode, and auto-deletes last N messages if numeric argument is provided.',
        returns: 'The text of the deleted messages.',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'cut',
        callback: doMesCut,
        returns: 'the text of cut messages separated by a newline',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'toolcalls',
                description: 'also delete associated tool-call messages',
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'true',
                enumList: commonEnumProviders.boolean('trueFalse')(),
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'number or range',
                typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.RANGE],
                isRequired: true,
                acceptsMultiple: true,
                enumProvider: commonEnumProviders.messages(),
            }),
        ],
        helpString: `
            <div>
                Cuts the specified message or continuous chunk from the chat.
            </div>
            <div>
                Ranges are inclusive!
            </div>
            <div>
                <strong>Example:</strong>
                <ul>
                    <li>
                        <pre><code>/cut 0-10</code></pre>
                    </li>
                </ul>
            </div>
        `,
        aliases: [],
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'resetpanels',
        callback: doResetPanels,
        helpString: 'resets UI panels to original state',
        aliases: ['resetui'],
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'bgcol',
        callback: setAvgBG,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'force',
                description: 'force generation even if a theme with the same name already exists',
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
                enumList: commonEnumProviders.boolean('trueFalse')(),
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'name',
                description: 'override the generated theme name',
                typeList: [ARGUMENT_TYPE.STRING],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'bg',
                description: 'background image filename to use instead of the current one',
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: commonEnumProviders.backgrounds,
            }),
        ],
        helpString: 'Generates a new theme based on a dominant color of the specified background image. Saves as "bgcol - background name".',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'theme',
        callback: setThemeCallback,
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'theme name',
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: () => themeManager.listThemeNames().map(name => new SlashCommandEnumValue(name)),
            }),
        ],
        helpString: `
        <div>
            Sets a UI theme by name.
        </div>
        <div>
            If no theme name is is provided, this will return the currently active theme.
        </div>
        <div>
            <strong>Example:</strong>
            <ul>
                <li>
                    <pre><code>/theme Cappuccino</code></pre>
                </li>
                <li>
                    <pre><code>/theme</code></pre>
                </li>
            </ul>
        </div>
    `,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'css-var',
        /** @param {{to: string, varname: string }} args @param {string} value @returns {string} */
        callback: (args, value) => {
            // Map enum to target selector
            const targetSelector = {
                chat: '#chat',
                background: '#bg1',
                gallery: '#gallery',
                zoomedAvatar: 'div.zoomed_avatar',
            }[args.to || 'chat'];

            if (!targetSelector) {
                toastr.error(`Invalid target: ${args.to}`);
                return;
            }

            if (!args.varname) {
                toastr.error(t`CSS variable name is required`);
                return;
            }
            if (!args.varname.startsWith('--')) {
                toastr.error(t`CSS variable names must start with "--"`);
                return;
            }

            const elements = document.querySelectorAll(targetSelector);
            if (elements.length === 0) {
                toastr.error(`No elements found for ${args.to ?? 'chat'} with selector "${targetSelector}"`);
                return;
            }

            elements.forEach(element => {
                element.style.setProperty(args.varname, value);
            });

            console.info(`Set CSS variable "${args.varname}" to "${value}" on "${targetSelector}"`);
        },
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'varname',
                description: 'CSS variable name (starting with double dashes)',
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: true,
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'to',
                description: 'The target element to which the CSS variable will be applied',
                typeList: [ARGUMENT_TYPE.STRING],
                enumList: [
                    new SlashCommandEnumValue('chat', null, enumTypes.enum, enumIcons.message),
                    new SlashCommandEnumValue('background', null, enumTypes.enum, enumIcons.image),
                    new SlashCommandEnumValue('zoomedAvatar', null, enumTypes.enum, enumIcons.character),
                    new SlashCommandEnumValue('gallery', null, enumTypes.enum, enumIcons.image),
                ],
                defaultValue: 'chat',
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'CSS variable value',
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: true,
            }),
        ],
        helpString: `
            <div>
                Sets a CSS variable to a specified value on a target element.
                <br />
                Only setting of variable names is supported. They have to be prefixed with double dashes ("--exampleVar").
                Setting actual CSS properties is not supported. Custom CSS in the theme settings can be used for that.
                <br /><br />
                <b>This value will be gone after a page reload!</b>
            </div>
            <div>
                <strong>Example:</strong>
                <ul>
                    <li>
                        <pre><code>/css-var varname="--SmartThemeBodyColor" #ff0000</code></pre>
                        Sets the text color of the chat to red
                    </li>
                    <li>
                        <pre><code>/css-var to=zoomedAvatar varname="--SmartThemeBlurStrength" 0</code></pre>
                        Remove the blur from the zoomed avatar
                    </li>
                </ul>
            </div>
        `,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'movingui',
        callback: setmovingUIPreset,
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'name',
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: true,
                enumProvider: () => movingUIPresets.map(preset => new SlashCommandEnumValue(preset.name)),
            }),
        ],
        helpString: 'activates a movingUI preset by name',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'stop-strings',
        aliases: ['stopping-strings', 'custom-stopping-strings', 'custom-stop-strings'],
        helpString: `
            <div>
                Sets a list of custom stopping strings. Gets the list if no value is provided.
                Use a "force" argument to force set an empty value.
            </div>
            <div>
                <strong>Examples:</strong>
            </div>
            <ul>
                <li>Force set an empty value: <pre><code class="language-stscript">/stop-strings force="true" {{noop}}</code></pre></li>
                <li>Value must be a JSON-serialized array: <pre><code class="language-stscript">/stop-strings ["goodbye", "farewell"]</code></pre></li>
                <li>Pipe characters must be escaped with a backslash: <pre><code class="language-stscript">/stop-strings ["left\\|right"]</code></pre></li>
            </ul>
        `,
        returns: ARGUMENT_TYPE.LIST,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'force',
                description: 'force set a value if empty',
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
                enumList: commonEnumProviders.boolean('trueFalse')(),
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'list of strings',
                typeList: [ARGUMENT_TYPE.LIST],
                acceptsMultiple: false,
                isRequired: false,
            }),
        ],
        callback: (args, value) => {
            const force = isTrueBoolean(String(args?.force ?? false));
            value = String(value ?? '').trim();

            // Skip processing if no value and not forced
            if (!force && !value) {
                return power_user.custom_stopping_strings;
            }

            // Use empty array for forced empty value
            if (force && !value) {
                value = JSON.stringify([]);
            }

            const parsedValue = ((x) => { try { return JSON.parse(x.toString()); } catch { return null; } })(value);
            if (!parsedValue || !Array.isArray(parsedValue)) {
                throw new Error('Invalid list format. The value must be a JSON-serialized array of strings.');
            }
            parsedValue.forEach((item, index) => {
                parsedValue[index] = String(item);
            });
            power_user.custom_stopping_strings = JSON.stringify(parsedValue);
            $('#custom_stopping_strings').val(power_user.custom_stopping_strings);
            saveSettingsDebounced();

            return power_user.custom_stopping_strings;
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'start-reply-with',
        helpString: `
            <div>
                Sets a "Start Reply With". Gets the current value if no value is provided.
                Use a "force" argument to force set an empty value.
            </div>
            <div>
                <strong>Examples:</strong>
            </div>
            <ul>
                <li>Set the field value: <pre><code class="language-stscript">/start-reply-with Sure!</code></pre></li>
                <li>Force set an empty value: <pre><code class="language-stscript">/start-reply-with force="true" {{noop}}</code></pre></li>
            </ul>
        `,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'force',
                description: 'force set a value if empty',
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
                enumList: commonEnumProviders.boolean('trueFalse')(),
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'value',
                typeList: [ARGUMENT_TYPE.STRING],
                acceptsMultiple: false,
                isRequired: false,
            }),
        ],
        callback: (args, value) => {
            const force = isTrueBoolean(String(args?.force ?? false));

            // Skip processing if no value and not forced
            if (!force && !value) {
                return power_user.user_prompt_bias;
            }

            power_user.user_prompt_bias = String(value ?? '');
            $('#start_reply_with').val(power_user.user_prompt_bias);
            saveSettingsDebounced();

            return power_user.user_prompt_bias;
        },
    }));
});
