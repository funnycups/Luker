/**
 * @jest-environment jsdom
 */
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createUserSettingsUiController } from '../public/scripts/lib/user-settings-ui-core.js';
import { createSettingSearchController } from '../public/scripts/lib/setting-search-core.js';

const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

function extractUserSettingsBlockHtml() {
    const parsed = new DOMParser().parseFromString(indexHtml, 'text/html');
    const block = parsed.getElementById('user-settings-block');
    if (!block) {
        throw new Error('#user-settings-block not found in public/index.html');
    }
    return block.outerHTML;
}

const USER_SETTINGS_HTML = extractUserSettingsBlockHtml();

function createMockMatchMedia({ narrow = false, hover = true } = {}) {
    const state = {
        '(max-width: 1000px)': Boolean(narrow),
        '(hover: hover)': Boolean(hover),
    };
    const listeners = {
        '(max-width: 1000px)': new Set(),
        '(hover: hover)': new Set(),
    };
    const matchMedia = jest.fn((query) => {
        const q = String(query);
        if (!(q in state)) {
            state[q] = false;
            listeners[q] = new Set();
        }
        return {
            media: q,
            get matches() {
                return Boolean(state[q]);
            },
            addEventListener: (event, cb) => {
                if (event === 'change') listeners[q].add(cb);
            },
            removeEventListener: (event, cb) => {
                if (event === 'change') listeners[q].delete(cb);
            },
            addListener: () => {},
            removeListener: () => {},
        };
    });

    function setMatches(query, value) {
        state[query] = Boolean(value);
        const event = { matches: Boolean(value), media: query };
        for (const cb of [...listeners[query]]) {
            cb(event);
        }
    }

    return { matchMedia, setMatches };
}

function mountSettings({ narrow = false, hover = true, isMobile = false, onCustomCssVisible = null } = {}) {
    document.body.innerHTML = USER_SETTINGS_HTML;
    const media = createMockMatchMedia({ narrow, hover });
    window.matchMedia = media.matchMedia;

    const root = document.getElementById('user-settings-block');
    const input = document.getElementById('settingsSearch');
    const clearButton = document.getElementById('settingsSearchClear');
    const emptyState = document.getElementById('us_search_empty');
    const emptyClearButton = document.getElementById('us_search_empty_clear');

    const uiController = createUserSettingsUiController({
        root,
        win: window,
        isMobileFn: () => isMobile,
        getLocaleFn: () => 'en',
        onCustomCssVisible,
    });
    uiController.init();

    const searchController = createSettingSearchController({
        root,
        input,
        clearButton,
        emptyState,
        emptyClearButton,
        uiController,
    });
    searchController.init();

    return {
        root,
        input,
        clearButton,
        emptyState,
        emptyClearButton,
        uiController,
        searchController,
        media,
    };
}

function itemFor(id) {
    return document.getElementById(id)?.closest('[data-us-item]') ?? null;
}

function typeQuery(input, value) {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
}

function isSearchVisible(el) {
    return Boolean(el) && !el.hasAttribute('data-us-search-hidden');
}

describe('setting-search-core', () => {
    let activeSearchController = null;
    let activeUiController = null;

    beforeEach(() => {
        delete window.LukerAndroid;
    });

    afterEach(() => {
        activeSearchController?.destroy();
        activeUiController?.destroy();
        activeSearchController = null;
        activeUiController = null;
        delete window.LukerAndroid;
        jest.restoreAllMocks();
        document.body.innerHTML = '';
    });

    it('matches across all 5 categories by title, description, select option label, data-us-keywords alias, and native control ID using multi-term AND matching', () => {
        const ctx = mountSettings();
        activeUiController = ctx.uiController;
        activeSearchController = ctx.searchController;

        expect(ctx.uiController.getActiveCategory()).toBe('appearance');

        // 1. Select option label ("Bubbles" in #chat_display, appearance panel)
        typeQuery(ctx.input, 'bubbles');
        expect(ctx.searchController.isSearching()).toBe(true);
        expect(ctx.root.classList.contains('is-searching')).toBe(true);
        expect(ctx.clearButton.hidden).toBe(false);
        expect(ctx.emptyState.hidden).toBe(true);
        expect(isSearchVisible(itemFor('chat_display'))).toBe(true);
        expect(isSearchVisible(itemFor('avatar_style'))).toBe(false);
        expect(document.getElementById('us_panel_appearance').hidden).toBe(false);
        expect(document.getElementById('us_panel_chat').hidden).toBe(true);

        // 2. data-us-keywords alias / ID ("waifu" -> #waifuMode in #us_appearance_more)
        typeQuery(ctx.input, 'waifu');
        expect(isSearchVisible(itemFor('waifuMode'))).toBe(true);
        expect(document.getElementById('us_appearance_more').open).toBe(true);

        // 3. Cross-category keywords/ID ("jailbreak" -> #prefer_character_jailbreak in characters)
        typeQuery(ctx.input, 'jailbreak');
        expect(isSearchVisible(itemFor('prefer_character_jailbreak'))).toBe(true);
        expect(document.getElementById('us_panel_characters').hidden).toBe(false);
        expect(document.getElementById('us_panel_appearance').hidden).toBe(true);

        // 4. Native control ID ("chat_truncation" -> #chat_truncation in chat > #us_chat_more)
        typeQuery(ctx.input, 'chat_truncation');
        expect(isSearchVisible(itemFor('chat_truncation'))).toBe(true);
        expect(document.getElementById('us_chat_more').open).toBe(true);
        expect(document.getElementById('us_panel_chat').hidden).toBe(false);

        // 5. Multi-term AND matching by title/keywords ("enter send" -> #send_on_enter in chat)
        typeQuery(ctx.input, 'enter send');
        expect(isSearchVisible(itemFor('send_on_enter'))).toBe(true);
        expect(isSearchVisible(itemFor('click_to_edit'))).toBe(false);

        // 6. Description text in notifications ("toast popups" -> #toastr_position)
        typeQuery(ctx.input, 'toast popups');
        expect(isSearchVisible(itemFor('toastr_position'))).toBe(true);
        expect(document.getElementById('us_panel_notifications').hidden).toBe(false);
        expect(document.getElementById('us_panel_chat').hidden).toBe(true);

        // 7. Title & description inside advanced disclosure ("backslash escaping" -> #stscript_parser_flag_strict_escaping)
        typeQuery(ctx.input, 'backslash escaping');
        expect(isSearchVisible(itemFor('stscript_parser_flag_strict_escaping'))).toBe(true);
        expect(document.getElementById('us_advanced_stscript').open).toBe(true);
        expect(document.getElementById('us_panel_advanced').hidden).toBe(false);
    });

    it('excludes environment-hidden items in inactive tabs while still matching visible items in inactive tabs', () => {
        const ctx = mountSettings({ narrow: false, hover: true, isMobile: false });
        activeUiController = ctx.uiController;
        activeSearchController = ctx.searchController;

        const compactItem = itemFor('compact_input_area');
        expect(compactItem.getAttribute('data-us-env-hidden')).toBe('true');

        // Runtime-hidden mobile keep-alive row on desktop inside inactive notifications tab
        const keepAliveItem = itemFor('luker_mobile_keep_alive');
        keepAliveItem.style.display = 'none';

        // Switch to advanced so appearance, notifications, and chat are all inactive tabs,
        // and ensure offsetParent is never read on any of them.
        ctx.uiController.activateCategory('advanced');
        for (const guardedItem of [compactItem, keepAliveItem, itemFor('quick_impersonate')]) {
            Object.defineProperty(guardedItem, 'offsetParent', {
                configurable: true,
                get() {
                    throw new Error('search controller must never read offsetParent');
                },
            });
        }

        // #compact_input_area is env-hidden on desktop -> 0 matches
        typeQuery(ctx.input, 'compact');
        expect(ctx.emptyState.hidden).toBe(false);
        expect(isSearchVisible(compactItem)).toBe(false);
        for (const panel of ctx.root.querySelectorAll('[role="tabpanel"][data-us-category]')) {
            expect(panel.hidden).toBe(true);
        }

        // #luker_mobile_keep_alive is hidden via display:none in inactive notifications tab -> 0 matches
        typeQuery(ctx.input, 'keep-alive');
        expect(ctx.emptyState.hidden).toBe(false);
        expect(isSearchVisible(keepAliveItem)).toBe(false);

        // Visible items inside inactive chat tab STILL match cleanly
        typeQuery(ctx.input, 'impersonate');
        expect(ctx.emptyState.hidden).toBe(true);
        expect(document.getElementById('us_panel_chat').hidden).toBe(false);
        expect(isSearchVisible(itemFor('quick_impersonate'))).toBe(true);
        expect(isSearchVisible(itemFor('impersonate_api_preset'))).toBe(true);
        expect(isSearchVisible(itemFor('impersonate_llm_preset'))).toBe(true);
        expect(isSearchVisible(itemFor('impersonate_prompt'))).toBe(true);
    });

    it('matches composite Smooth Streaming block when #smooth_streaming is unchecked and surfaces #smooth_streaming_control', () => {
        const ctx = mountSettings();
        activeUiController = ctx.uiController;
        activeSearchController = ctx.searchController;

        const smoothCheckbox = document.getElementById('smooth_streaming');
        smoothCheckbox.checked = false;

        const compositeItem = document.querySelector('[data-us-item="smooth-streaming"]');
        const parentControl = document.getElementById('smooth_streaming_control');
        const streamingCard = compositeItem.closest('.luker-us-card');

        for (const term of ['thinking', 'speed']) {
            typeQuery(ctx.input, term);
            expect(ctx.emptyState.hidden).toBe(true);
            expect(document.getElementById('us_panel_chat').hidden).toBe(false);
            expect(isSearchVisible(compositeItem)).toBe(true);
            expect(isSearchVisible(streamingCard)).toBe(true);
            expect(parentControl.hasAttribute('data-us-search-hidden')).toBe(false);
            expect(compositeItem.contains(parentControl)).toBe(true);
        }
    });

    it('preserves original disclosure open/closed state across multiple keystrokes and restores exact state on clear, native search clear, and Escape', () => {
        const ctx = mountSettings();
        activeUiController = ctx.uiController;
        activeSearchController = ctx.searchController;

        const appearanceMore = document.getElementById('us_appearance_more');
        const appearanceCustom = document.getElementById('us_appearance_custom');
        const appearancePanels = document.getElementById('us_appearance_panels');
        const chatMore = document.getElementById('us_chat_more');

        appearanceMore.open = false;
        appearanceCustom.open = false;
        appearancePanels.open = false;
        chatMore.open = true;
        ctx.uiController.activateCategory('chat');

        const parentEscapeSpy = jest.fn();
        document.addEventListener('keydown', parentEscapeSpy);

        // Pressing Escape while empty must NOT hijack global escape handling
        const emptyEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        ctx.input.dispatchEvent(emptyEscape);
        expect(emptyEscape.defaultPrevented).toBe(false);
        expect(parentEscapeSpy).toHaveBeenCalledTimes(1);

        // Multi-keystroke refinement: "blur" (matches No Blur Effect in more + Blur Strength / blur tint in custom) -> "blur str" (only Blur Strength in custom)
        typeQuery(ctx.input, 'blur');
        expect(appearanceMore.open).toBe(true);
        expect(appearanceCustom.open).toBe(true);
        expect(appearancePanels.open).toBe(false);

        typeQuery(ctx.input, 'blur s');
        expect(appearanceCustom.open).toBe(true);

        typeQuery(ctx.input, 'blur str');
        expect(appearanceMore.open).toBe(false);
        expect(appearanceCustom.open).toBe(true);
        expect(appearancePanels.open).toBe(false);
        expect(isSearchVisible(chatMore)).toBe(false);

        // Escape while non-empty clears search and does NOT propagate to global handlers
        const activeEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        ctx.input.dispatchEvent(activeEscape);
        expect(activeEscape.defaultPrevented).toBe(true);
        expect(parentEscapeSpy).toHaveBeenCalledTimes(1);

        expect(ctx.input.value).toBe('');
        expect(ctx.clearButton.hidden).toBe(true);
        expect(ctx.searchController.isSearching()).toBe(false);
        expect(ctx.root.classList.contains('is-searching')).toBe(false);
        expect(ctx.root.querySelectorAll('[data-us-search-hidden]')).toHaveLength(0);
        expect(appearanceMore.open).toBe(false);
        expect(appearanceCustom.open).toBe(false);
        expect(appearancePanels.open).toBe(false);
        expect(chatMore.open).toBe(true);
        expect(ctx.uiController.getActiveCategory()).toBe('chat');
        expect(document.getElementById('us_panel_chat').hidden).toBe(false);
        expect(document.getElementById('us_panel_appearance').hidden).toBe(true);

        // Clear button click restores identically
        typeQuery(ctx.input, 'blur');
        expect(appearanceMore.open).toBe(true);
        ctx.clearButton.click();
        expect(ctx.input.value).toBe('');
        expect(appearanceMore.open).toBe(false);
        expect(chatMore.open).toBe(true);
        expect(ctx.uiController.getActiveCategory()).toBe('chat');

        // Native <input type="search"> 'search' event clearing also restores cleanly
        typeQuery(ctx.input, 'blur');
        expect(appearanceMore.open).toBe(true);
        ctx.input.value = '';
        ctx.input.dispatchEvent(new Event('search', { bubbles: true }));
        expect(ctx.searchController.isSearching()).toBe(false);
        expect(appearanceMore.open).toBe(false);
        expect(chatMore.open).toBe(true);
        expect(ctx.uiController.getActiveCategory()).toBe('chat');

        document.removeEventListener('keydown', parentEscapeSpy);
    });

    it('temporarily opens matching .inline-drawer blocks and restores their display/icon state on clear', () => {
        const ctx = mountSettings();
        activeUiController = ctx.uiController;
        activeSearchController = ctx.searchController;

        const autoSwipeItem = itemFor('auto_swipe_blacklist');
        const autoSwipeDrawer = autoSwipeItem.closest('.inline-drawer');
        const autoSwipeContent = autoSwipeDrawer.querySelector(':scope > .inline-drawer-content');
        const autoSwipeIcon = autoSwipeDrawer.querySelector(':scope > .inline-drawer-header .inline-drawer-icon');

        const autoContinueDrawer = document.querySelector('[name="AutoContinueBlock"]');
        const autoContinueContent = autoContinueDrawer.querySelector(':scope > .inline-drawer-content');
        autoContinueContent.style.display = 'none';

        // Pre-open Impersonate drawer before search
        const impersonateDrawer = document.getElementById('impersonate_settings_block');
        const impersonateContent = impersonateDrawer.querySelector(':scope > .inline-drawer-content');
        const impersonateIcon = impersonateDrawer.querySelector(':scope > .inline-drawer-header .inline-drawer-icon');
        impersonateContent.style.display = 'block';
        impersonateIcon.classList.remove('down', 'fa-circle-chevron-down');
        impersonateIcon.classList.add('up', 'fa-circle-chevron-up');

        // Unhide #theme-appearance-drawer (an .inline-drawer that is itself [data-us-item])
        const themeAppearanceDrawer = document.getElementById('theme-appearance-drawer');
        const themeAppearanceContent = themeAppearanceDrawer.querySelector(':scope > .inline-drawer-content');
        const themeAppearanceIcon = themeAppearanceDrawer.querySelector(':scope > .inline-drawer-header .inline-drawer-icon');
        themeAppearanceDrawer.hidden = false;

        // 1. Search matching Auto-swipe item
        typeQuery(ctx.input, 'blacklisted');
        expect(document.getElementById('us_chat_more').open).toBe(true);
        expect(isSearchVisible(autoSwipeDrawer)).toBe(true);
        expect(autoSwipeContent.style.display).toBe('block');
        expect(autoSwipeIcon.classList.contains('up')).toBe(true);
        expect(autoSwipeIcon.classList.contains('down')).toBe(false);
        expect(autoSwipeIcon.classList.contains('fa-circle-chevron-up')).toBe(true);
        expect(autoSwipeIcon.classList.contains('fa-circle-chevron-down')).toBe(false);

        // Non-matching sibling drawer Auto-Continue is hidden and stays closed
        expect(isSearchVisible(autoContinueDrawer)).toBe(false);
        expect(autoContinueContent.style.display).toBe('none');

        // 2. Refine to query matching standalone .inline-drawer[data-us-item]
        typeQuery(ctx.input, 'typography');
        expect(isSearchVisible(themeAppearanceDrawer)).toBe(true);
        expect(themeAppearanceContent.style.display).toBe('block');
        expect(themeAppearanceIcon.classList.contains('up')).toBe(true);
        expect(themeAppearanceIcon.classList.contains('down')).toBe(false);
        // Auto-swipe no longer matches -> reverted while searching
        expect(isSearchVisible(autoSwipeDrawer)).toBe(false);
        expect(autoSwipeContent.style.display).toBe('');
        expect(autoSwipeIcon.classList.contains('down')).toBe(true);

        // 3. Clear search -> exact pre-search states restored for every drawer
        ctx.clearButton.click();
        expect(document.getElementById('us_chat_more').open).toBe(false);
        expect(autoSwipeContent.style.display).toBe('');
        expect(autoSwipeIcon.classList.contains('down')).toBe(true);
        expect(autoSwipeIcon.classList.contains('up')).toBe(false);
        expect(autoSwipeIcon.classList.contains('fa-circle-chevron-down')).toBe(true);
        expect(autoSwipeIcon.classList.contains('fa-circle-chevron-up')).toBe(false);
        expect(autoContinueContent.style.display).toBe('none');
        expect(themeAppearanceContent.style.display).toBe('');
        expect(themeAppearanceIcon.classList.contains('down')).toBe(true);
        expect(impersonateContent.style.display).toBe('block');
        expect(impersonateIcon.classList.contains('up')).toBe(true);
        expect(impersonateIcon.classList.contains('down')).toBe(false);
    });

    it('clicking a category tab during active search clears search, restores disclosures, and lands on the clicked category instead of the pre-search category', () => {
        const ctx = mountSettings();
        activeUiController = ctx.uiController;
        activeSearchController = ctx.searchController;

        const chatMore = document.getElementById('us_chat_more');
        expect(ctx.uiController.getActiveCategory()).toBe('appearance');
        expect(chatMore.open).toBe(false);

        typeQuery(ctx.input, 'chat_truncation');
        expect(ctx.searchController.isSearching()).toBe(true);
        expect(chatMore.open).toBe(true);
        expect(document.getElementById('us_panel_chat').hidden).toBe(false);
        expect(document.getElementById('us_panel_appearance').hidden).toBe(true);

        // Click a different category tab (notifications) while searching
        document.getElementById('us_tab_notifications').click();

        expect(ctx.searchController.isSearching()).toBe(false);
        expect(ctx.input.value).toBe('');
        expect(ctx.clearButton.hidden).toBe(true);
        expect(ctx.root.classList.contains('is-searching')).toBe(false);
        expect(ctx.root.querySelectorAll('[data-us-search-hidden]')).toHaveLength(0);
        expect(chatMore.open).toBe(false);
        expect(ctx.uiController.getActiveCategory()).toBe('notifications');
        expect(document.getElementById('us_panel_notifications').hidden).toBe(false);
        expect(document.getElementById('us_panel_appearance').hidden).toBe(true);
        expect(document.getElementById('us_panel_chat').hidden).toBe(true);
    });

    it('shows #us_search_empty on zero matches and clears search when clicking #us_search_empty_clear', () => {
        const ctx = mountSettings();
        activeUiController = ctx.uiController;
        activeSearchController = ctx.searchController;

        ctx.uiController.activateCategory('characters');

        typeQuery(ctx.input, 'nonexistent_setting_query_xyz');
        expect(ctx.searchController.isSearching()).toBe(true);
        expect(ctx.emptyState.hidden).toBe(false);
        for (const panel of ctx.root.querySelectorAll('[role="tabpanel"][data-us-category]')) {
            expect(panel.hidden).toBe(true);
        }

        ctx.emptyClearButton.click();
        expect(ctx.emptyState.hidden).toBe(true);
        expect(ctx.input.value).toBe('');
        expect(ctx.clearButton.hidden).toBe(true);
        expect(ctx.searchController.isSearching()).toBe(false);
        expect(ctx.root.classList.contains('is-searching')).toBe(false);
        expect(ctx.uiController.getActiveCategory()).toBe('characters');
        expect(document.getElementById('us_panel_characters').hidden).toBe(false);
        expect(document.activeElement).toBe(ctx.input);
    });

    it('fires onCustomCssVisible when searching "custom css" from another category inside an open drawer, but not when closed or search-hidden', () => {
        const onCustomCssVisible = jest.fn();
        const ctx = mountSettings({ onCustomCssVisible });
        activeUiController = ctx.uiController;
        activeSearchController = ctx.searchController;

        ctx.uiController.activateCategory('chat');
        expect(ctx.uiController.getActiveCategory()).toBe('chat');

        // Closed drawer: searching "custom css" must NOT fire onCustomCssVisible
        typeQuery(ctx.input, 'custom css');
        expect(document.getElementById('us_panel_appearance').hidden).toBe(false);
        expect(document.getElementById('us_appearance_custom').open).toBe(true);
        expect(onCustomCssVisible).not.toHaveBeenCalled();

        ctx.clearButton.click();
        expect(document.getElementById('us_appearance_custom').open).toBe(false);
        expect(ctx.uiController.getActiveCategory()).toBe('chat');

        // Open drawer on chat tab: searching "theme colors" keeps #CustomCSS-block hidden and does NOT fire
        ctx.root.classList.remove('closedDrawer');
        ctx.root.classList.add('openDrawer');
        typeQuery(ctx.input, 'theme colors');
        expect(document.getElementById('us_appearance_custom').open).toBe(true);
        expect(itemFor('CustomCSS-block').getAttribute('data-us-search-hidden')).toBe('true');
        expect(onCustomCssVisible).not.toHaveBeenCalled();

        // Searching "custom css" from chat tab with open drawer reveals #CustomCSS-block and fires onCustomCssVisible
        typeQuery(ctx.input, 'custom css');
        expect(document.getElementById('us_panel_appearance').hidden).toBe(false);
        expect(document.getElementById('us_appearance_custom').open).toBe(true);
        expect(isSearchVisible(itemFor('CustomCSS-block'))).toBe(true);
        expect(onCustomCssVisible).toHaveBeenCalledTimes(1);

        ctx.clearButton.click();
        expect(ctx.uiController.getActiveCategory()).toBe('chat');
        expect(document.getElementById('us_appearance_custom').open).toBe(false);
    });

    it('re-applies active search query when media-query environment changes update data-us-env-hidden', () => {
        const ctx = mountSettings({ narrow: true, hover: true });
        activeUiController = ctx.uiController;
        activeSearchController = ctx.searchController;

        const compactItem = itemFor('compact_input_area');
        const appearanceMore = document.getElementById('us_appearance_more');

        typeQuery(ctx.input, 'compact');
        expect(ctx.emptyState.hidden).toBe(true);
        expect(isSearchVisible(compactItem)).toBe(true);
        expect(appearanceMore.open).toBe(true);

        // Transitioning to wide desktop hides #compact_input_area and syncs empty state + disclosure
        ctx.media.setMatches('(max-width: 1000px)', false);
        expect(compactItem.getAttribute('data-us-env-hidden')).toBe('true');
        expect(isSearchVisible(compactItem)).toBe(false);
        expect(appearanceMore.open).toBe(false);
        expect(ctx.emptyState.hidden).toBe(false);

        // Transitioning back to narrow restores the match immediately
        ctx.media.setMatches('(max-width: 1000px)', true);
        expect(compactItem.hasAttribute('data-us-env-hidden')).toBe(false);
        expect(isSearchVisible(compactItem)).toBe(true);
        expect(appearanceMore.open).toBe(true);
        expect(ctx.emptyState.hidden).toBe(true);
    });
});

describe('setting-search singleton wiring', () => {
    afterEach(() => {
        document.body.innerHTML = '';
        jest.resetModules();
    });

    it('wires initSettingsSearch() to User Settings UI controller and exits search on tab click', async () => {
        document.body.innerHTML = USER_SETTINGS_HTML;
        window.matchMedia = createMockMatchMedia({ narrow: false, hover: true }).matchMedia;

        jest.unstable_mockModule('../public/scripts/RossAscends-mods.js', () => ({
            isMobile: () => false,
        }));
        jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
            getCurrentLocale: () => 'en',
        }));

        const uiModule = await import('../public/scripts/user-settings-ui.js');
        const searchModule = await import('../public/scripts/setting-search.js');

        const uiController = uiModule.initUserSettingsUi();
        searchModule.initSettingsSearch();

        const searchInput = document.getElementById('settingsSearch');
        typeQuery(searchInput, 'jailbreak');

        const root = document.getElementById('user-settings-block');
        expect(root.classList.contains('is-searching')).toBe(true);
        expect(document.getElementById('us_panel_characters').hidden).toBe(false);
        expect(document.getElementById('us_panel_appearance').hidden).toBe(true);

        document.getElementById('us_tab_advanced').click();
        expect(root.classList.contains('is-searching')).toBe(false);
        expect(searchInput.value).toBe('');
        expect(uiController.getActiveCategory()).toBe('advanced');
        expect(document.getElementById('us_panel_advanced').hidden).toBe(false);

        uiController.destroy();
    });
});
