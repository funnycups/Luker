/**
 * @jest-environment jsdom
 */
import fs from 'node:fs';
import { describe, expect, it } from '@jest/globals';

const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

const PRESERVED_HEADER_IDS = [
    'UI-language-block',
    'ui_language_select',
    'version_display',
    'luker_update_controls',
    'luker_update_ring',
    'luker_check_update_button',
    'account_controls',
    'account_button',
    'server_logs_button',
    'debug-menu',
    'debug-export-btn',
    'debug-menu-list',
    'admin_button',
    'logout_button',
    'immersive_mode_toggle',
    'immersiveModeIcon',
    'immersiveModeLabel',
    'app_reload_button',
    'app_endpoint_button',
    'settingsSearch',
];

const PRESERVED_PANEL_IDS = {
    appearance: [
        'UI-presets-block',
        'ui_preset_import_button',
        'ui_preset_export_button',
        'ui-preset-delete-button',
        'ui_preset_import_file',
        'themes',
        'ui-preset-update-button',
        'ui-preset-save-button',
        'theme-palette-row',
        'theme-palette-current-name',
        'theme-palette-strip',
        'theme-appearance-drawer',
        'theme-appearance-badge',
        'theme-appearance-panel',
        'chat_display',
        'avatar_style',
        'hideChatAvatarsEnabled',
        'chat_width_slider',
        'chat_width_slider_counter',
        'font_scale',
        'font_scale_counter',
        'reduced_motion',
        'media_display',
        'blur_strength',
        'blur_strength_counter',
        'fast_ui_mode',
        'shadow_width',
        'shadow_width_counter',
        'noShadowsmode',
        'waifuMode',
        'immersiveKeepTopBar',
        'zoomed_avatar_magnification',
        'compact_input_area',
        'color-picker-block',
        'main-text-color-picker',
        'italics-color-picker',
        'underline-color-picker',
        'quote-color-picker',
        'shadow-color-picker',
        'chat-tint-color-picker',
        'blur-tint-color-picker',
        'border-color-picker',
        'user-mes-blur-tint-color-picker',
        'bot-mes-blur-tint-color-picker',
        'CustomCSS-block',
        'customCSS_maximize',
        'customCSS_builtin_notice',
        'ui_preset_derive_button',
        'customCSS_draft_notice',
        'customCSS_draft_notice_text',
        'customCSS_draft_primary_btn',
        'customCSS_draft_secondary_btn',
        'CustomCSS-textAreaBlock',
        'customCSS',
        'movingUIModeCheckBlock',
        'movingUImode',
        'movingUIreset',
        'MovingUI-presets-block',
        'movingUIPresets',
        'movingui-preset-save-button',
    ],
    chat: [
        'send_on_enter',
        'expand_composer_on_long_draft',
        'continue_on_send',
        'quick_continue',
        'click_to_edit',
        'confirm_message_delete',
        'auto-load-chat-checkbox',
        'auto_scroll_chat_to_bottom',
        'auto_scroll_to_new_message_top',
        'swipes-checkbox',
        'gestures-checkbox',
        'arrow-key-swipes',
        'smooth_streaming_control',
        'smooth_streaming',
        'smooth_streaming_no_think_control',
        'smooth_streaming_no_think',
        'smooth_streaming_speed_control',
        'smooth_streaming_speed',
        'streaming_fps',
        'streaming_fps_counter',
        'stream_fade_in',
        'impersonate_settings_block',
        'quick_impersonate',
        'impersonate_api_preset',
        'impersonate_llm_preset',
        'impersonate_view_builtin_preset',
        'impersonate_derive_preset',
        'impersonate_prompt_restore',
        'impersonate_prompt',
        'messageTimestampsEnabled',
        'messageTimerEnabled',
        'mesIDDisplayEnabled',
        'messageTokensEnabled',
        'messageModelIconEnabled',
        'show_swipe_num_all_messages',
        'chat_truncation',
        'chat_truncation_counter',
        'expandMessageActions',
        'auto_save_msg_edits',
        'auto_fix_generated_markdown',
        'restore_user_input',
        'enable_md_hotkeys',
        'enable_auto_select_input',
        'message_media_lazy_load',
        'forbid_external_media',
        'image_overswipe',
        'examples-behavior-block',
        'example_messages_behavior',
        'show_group_chat_queue',
        'disable_group_trimming',
        'auto_swipe',
        'auto_swipe_minimum_length',
        'auto_swipe_blacklist',
        'auto_swipe_blacklist_threshold',
        'auto_continue_enabled',
        'auto_continue_allow_chat_completions',
        'auto_continue_target_length',
    ],
    notifications: [
        'message_complete_notification',
        'message_complete_notification_detail_mode',
        'play_message_sound',
        'audio_message_sound',
        'play_sound_unfocused',
        'toastr_position',
        'luker_mobile_keep_alive',
        'luker_open_external_links_in_browser',
        'luker_endpoint_settings_row',
        'luker_endpoint_settings_button',
        'reload_chat',
        'data_maid_button',
    ],
    characters: [
        'tag_import_setting',
        'world_import_dialog',
        'prefer_character_prompt',
        'prefer_character_jailbreak',
        'spoiler_free_mode',
        'aux_field',
        'hotswapEnabled',
        'bogus_folders',
        'fuzzy_search_checkbox',
        'never_resize_avatars',
        'background_thumbnails_animation',
        'show_card_avatar_urls',
    ],
    advanced: [
        'allow_name2_display',
        'allow_name1_display',
        'encode_tags',
        'pin_styles',
        'relaxed_api_urls',
        'enableZenSliders',
        'enableLabMode',
        'experimental_macro_engine',
        'console_log_prompts',
        'request_token_probabilities',
        'debug_menu',
        'stscript_autocomplete_state',
        'stscript_autocomplete_autoHide',
        'stscript_autocomplete_showInAllMacroFields',
        'stscript_matching',
        'stscript_autocomplete_style',
        'stscript_autocomplete_select',
        'stscript_autocomplete_font_scale',
        'stscript_autocomplete_font_scale_counter',
        'stscript_autocomplete_width_left',
        'stscript_autocomplete_width_left_values',
        'stscript_autocomplete_width_right',
        'stscript_autocomplete_width_right_values',
        'stscript_parser_flag_strict_escaping',
        'stscript_parser_flag_replace_getvar',
    ],
};

const ALL_188_PRESERVED_IDS = [
    'user-settings-block',
    ...PRESERVED_HEADER_IDS,
    'user-settings-block-content',
    ...Object.values(PRESERVED_PANEL_IDS).flat(),
];

const RETIRED_COLUMN_IDS = [
    'UI-Theme-Block',
    'UI-Customization',
    'power-user-options-block',
    'power-user-option-checkboxes',
];

const CATEGORIES = ['appearance', 'chat', 'notifications', 'characters', 'advanced'];

const DISCLOSURE_IDS = [
    'us_appearance_more',
    'us_appearance_custom',
    'us_chat_more',
    'us_characters_more',
    'us_advanced_stscript',
];

const CLOSEST_CHECKBOX_LABEL_CONTROL_IDS = [
    'luker_open_external_links_in_browser',
    'reduced_motion',
    'gestures-checkbox',
    'arrow-key-swipes',
    'luker_mobile_keep_alive',
];

const ACTION_ROW_CONTROL_IDS = [
    'bogus_folders',
    'movingUImode',
    'stscript_parser_flag_strict_escaping',
    'stscript_parser_flag_replace_getvar',
];

function parseDocument() {
    return new DOMParser().parseFromString(indexHtml, 'text/html');
}

function splitI18nAttribute(raw) {
    const parts = [];
    let current = '';
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch === '\\' && raw[i + 1] === ';') {
            current += ';';
            i++;
            continue;
        }
        if (ch === ';') {
            parts.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    parts.push(current);
    return parts;
}

describe('User Settings HTML integrity contract', () => {
    it('preserves all 188 functional/control IDs uniquely inside #user-settings-block and maps them to their categories', () => {
        expect(ALL_188_PRESERVED_IDS).toHaveLength(188);
        expect(new Set(ALL_188_PRESERVED_IDS).size).toBe(188);

        const doc = parseDocument();
        const block = doc.getElementById('user-settings-block');
        expect(block).not.toBeNull();

        for (const id of ALL_188_PRESERVED_IDS) {
            const matches = doc.querySelectorAll(`[id="${id}"]`);
            expect(matches).toHaveLength(1);
            expect(block.contains(matches[0])).toBe(true);
        }

        const blockIds = Array.from(block.querySelectorAll('[id]')).map((el) => el.id);
        const duplicateBlockIds = blockIds.filter((id, idx) => blockIds.indexOf(id) !== idx);
        expect(duplicateBlockIds).toEqual([]);

        for (const category of CATEGORIES) {
            const panel = doc.getElementById(`us_panel_${category}`);
            expect(panel).not.toBeNull();
            for (const id of PRESERVED_PANEL_IDS[category]) {
                const el = doc.getElementById(id);
                expect(panel.contains(el)).toBe(true);
            }
        }
    });

    it('removes the 4 retired legacy column IDs from #user-settings-block', () => {
        const doc = parseDocument();
        const block = doc.getElementById('user-settings-block');
        expect(block).not.toBeNull();

        for (const retiredId of RETIRED_COLUMN_IDS) {
            expect(block.querySelector(`#${retiredId}`)).toBeNull();
        }
    });

    it('exposes the 5 category tabs and 5 category panels with appearance selected and visible by default', () => {
        const doc = parseDocument();
        const content = doc.getElementById('user-settings-block-content');
        expect(content).not.toBeNull();

        const nav = content.querySelector('nav.luker-us-nav[role="tablist"]');
        expect(nav).not.toBeNull();

        const tabs = Array.from(nav.querySelectorAll('button[role="tab"][data-us-category-tab]'));
        expect(tabs.map((tab) => tab.dataset.usCategoryTab)).toEqual(CATEGORIES);

        for (const tab of tabs) {
            const cat = tab.dataset.usCategoryTab;
            expect(tab.getAttribute('aria-controls')).toBe(`us_panel_${cat}`);
            expect(tab.getAttribute('aria-selected')).toBe(cat === 'appearance' ? 'true' : 'false');
        }

        const panels = Array.from(content.querySelectorAll('section[role="tabpanel"][data-us-category]'));
        expect(panels.map((panel) => panel.dataset.usCategory)).toEqual(CATEGORIES);

        for (const panel of panels) {
            const cat = panel.dataset.usCategory;
            expect(panel.id).toBe(`us_panel_${cat}`);
            expect(panel.hidden).toBe(cat !== 'appearance');
            const heading = panel.firstElementChild;
            expect(heading?.tagName).toBe('H4');
            expect(heading?.classList.contains('luker-us-panel-heading')).toBe(true);
        }

        const emptyState = content.querySelector('#us_search_empty');
        expect(emptyState).not.toBeNull();
        expect(emptyState.hidden).toBe(true);
        const clearBtn = emptyState.querySelector('button#us_search_empty_clear');
        expect(clearBtn).not.toBeNull();
    });

    it('preserves direct <label class="checkbox_label luker-us-row"> containers for runtime .closest() consumers', () => {
        const doc = parseDocument();

        for (const id of CLOSEST_CHECKBOX_LABEL_CONTROL_IDS) {
            const input = doc.getElementById(id);
            expect(input).not.toBeNull();
            const label = input.closest('label.checkbox_label');
            expect(label).not.toBeNull();
            expect(label.classList.contains('luker-us-row')).toBe(true);
            expect(label.hasAttribute('data-us-item')).toBe(true);
            expect(label.getAttribute('for')).toBe(id);
            expect(label.querySelector('.luker-us-row-title')).not.toBeNull();
            expect(label.querySelector('.luker-us-row-desc')).not.toBeNull();
        }

        const reducedMotionLabel = doc.getElementById('reduced_motion').closest('label.checkbox_label');
        const reducedMotionDesc = doc.getElementById('reduced_motion_desc');
        expect(reducedMotionDesc).not.toBeNull();
        expect(reducedMotionLabel.contains(reducedMotionDesc)).toBe(true);

        for (const id of ACTION_ROW_CONTROL_IDS) {
            const input = doc.getElementById(id);
            expect(input).not.toBeNull();
            const row = input.closest('.luker-us-row.luker-us-row--with-action[data-us-item]');
            expect(row).not.toBeNull();
            const label = input.closest('label.checkbox_label.luker-us-row-main');
            expect(label).not.toBeNull();
            expect(row.contains(label)).toBe(true);
        }
    });

    it('keeps Smooth Streaming controls as direct siblings inside [data-us-item="smooth-streaming"]', () => {
        const doc = parseDocument();
        const block = doc.getElementById('user-settings-block');
        const composite = block.querySelector('[data-us-item="smooth-streaming"]');
        expect(composite).not.toBeNull();

        const toggle = doc.getElementById('smooth_streaming_control');
        const noThink = doc.getElementById('smooth_streaming_no_think_control');
        const speed = doc.getElementById('smooth_streaming_speed_control');

        expect(toggle?.parentElement).toBe(composite);
        expect(noThink?.parentElement).toBe(composite);
        expect(speed?.parentElement).toBe(composite);
    });

    it('provides closed <details class="luker-us-more"> disclosures, no-cv Custom CSS card, palette hint, and env attributes', () => {
        const doc = parseDocument();

        for (const id of DISCLOSURE_IDS) {
            const details = doc.getElementById(id);
            expect(details).not.toBeNull();
            expect(details.tagName).toBe('DETAILS');
            expect(details.classList.contains('luker-us-more')).toBe(true);
            expect(details.open).toBe(false);
            const summary = details.querySelector(':scope > summary');
            expect(summary).not.toBeNull();
            expect(summary.querySelector('.luker-us-more-count')).not.toBeNull();
        }

        const customCssBlock = doc.getElementById('CustomCSS-block');
        const customCssCard = customCssBlock.closest('.luker-us-card');
        expect(customCssCard).not.toBeNull();
        expect(customCssCard.getAttribute('data-us-no-cv')).toBe('true');

        const appearanceCustom = doc.getElementById('us_appearance_custom');
        const paletteHint = doc.getElementById('us_theme_colors_palette_hint');
        const colorPickerBlock = doc.getElementById('color-picker-block');
        expect(paletteHint).not.toBeNull();
        expect(appearanceCustom.contains(paletteHint)).toBe(true);
        expect(paletteHint.compareDocumentPosition(colorPickerBlock) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

        const chatWidthRow = doc.getElementById('chat_width_slider').closest('[data-us-item]');
        expect(chatWidthRow?.getAttribute('data-us-viewport')).toBe('wide');

        const compactInputRow = doc.getElementById('compact_input_area').closest('[data-us-item]');
        expect(compactInputRow?.getAttribute('data-us-viewport')).toBe('narrow');

        const movingUiBlock = doc.getElementById('movingUImode').closest('[data-us-device]');
        expect(movingUiBlock?.getAttribute('data-us-device')).toBe('desktop');

        const mdHotkeysRow = doc.getElementById('enable_md_hotkeys').closest('[data-us-item]');
        expect(mdHotkeysRow?.getAttribute('data-us-device')).toBe('desktop');

        const zoomedAvatarRow = doc.getElementById('zoomed_avatar_magnification').closest('[data-us-item]');
        expect(zoomedAvatarRow?.getAttribute('data-us-pointer')).toBe('hover');

        const audioEl = doc.getElementById('audio_message_sound');
        expect(audioEl?.tagName).toBe('AUDIO');
        expect(audioEl?.getAttribute('src')).toBe('sounds/message.mp3');
        expect(audioEl?.hasAttribute('hidden')).toBe(true);
    });

    it('fixes legacy HTML, header search, docs link, endpoint row, <small> titles, and i18n semicolon rules', () => {
        const doc = parseDocument();
        const block = doc.getElementById('user-settings-block');

        expect(block.querySelector('label[for="enable_auto_select_input"]')).not.toBeNull();
        for (const label of block.querySelectorAll('label[for]')) {
            const forVal = label.getAttribute('for');
            expect(forVal).toBe(forVal.trim());
        }

        expect(block.querySelector('[nane]')).toBeNull();
        expect(block.querySelector('[name="AutoContinueBlock"]')).not.toBeNull();

        const searchWrap = block.querySelector('[name="UserSettingsRowTwo"] .luker-us-search-wrap');
        expect(searchWrap).not.toBeNull();
        const searchInput = doc.getElementById('settingsSearch');
        expect(searchInput?.tagName).toBe('INPUT');
        expect(searchInput?.getAttribute('type')).toBe('search');
        expect(searchWrap.contains(searchInput)).toBe(true);
        const searchClear = doc.getElementById('settingsSearchClear');
        expect(searchClear?.tagName).toBe('BUTTON');
        expect(searchClear?.hidden).toBe(true);
        expect(searchWrap.contains(searchClear)).toBe(true);

        const docsLink = doc.getElementById('user_settings_docs_link');
        expect(docsLink?.tagName).toBe('A');
        expect(docsLink?.getAttribute('href')).not.toContain('docs.sillytavern.app');
        expect(docsLink?.getAttribute('href')).toBe('https://luker.cups.moe/features/user-settings-additions.html');

        const titles = block.querySelectorAll('.luker-us-row-title');
        expect(titles.length).toBeGreaterThan(0);
        for (const title of titles) {
            expect(title.tagName).not.toBe('SMALL');
            expect(title.querySelector('small')).toBeNull();
        }

        const notificationsPanel = doc.getElementById('us_panel_notifications');
        const endpointRow = doc.getElementById('luker_endpoint_settings_row');
        const endpointDesc = doc.getElementById('luker_endpoint_settings_desc');
        const endpointBtn = doc.getElementById('luker_endpoint_settings_button');
        expect(notificationsPanel.contains(endpointRow)).toBe(true);
        expect(endpointRow?.style.display).toBe('none');
        expect(endpointRow?.hasAttribute('data-us-item')).toBe(true);
        expect(endpointRow.contains(endpointDesc)).toBe(true);
        expect(endpointRow.contains(endpointBtn)).toBe(true);
        expect(endpointDesc?.getAttribute('data-i18n')).toBe('Switch between the local service and a remote Luker server.');
        expect(endpointBtn?.getAttribute('data-i18n')).toBe('[title]Switch between the local service and a remote Luker server.');

        for (const el of block.querySelectorAll('[data-i18n]')) {
            const raw = el.getAttribute('data-i18n') || '';
            const parts = splitI18nAttribute(raw);
            for (let i = 1; i < parts.length; i++) {
                expect(parts[i]).toMatch(/^\[\S+\]/);
            }
            for (const part of parts) {
                const key = part.replace(/^\[\S+\]/, '');
                expect(key).not.toContain(';');
            }
        }
    });
});
