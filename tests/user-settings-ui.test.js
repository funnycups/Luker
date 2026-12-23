/**
 * @jest-environment jsdom
 */
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
    DEFAULT_USER_SETTINGS_CATEGORY,
    USER_SETTINGS_CATEGORIES,
    createUserSettingsUiController,
    isElementEnvHidden,
    resolveUserSettingsDocsUrl,
} from '../public/scripts/lib/user-settings-ui-core.js';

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

function createMockMatchMedia({ narrow = false, hover = true, legacyOnly = false } = {}) {
    const state = {
        '(max-width: 1000px)': Boolean(narrow),
        '(hover: hover)': Boolean(hover),
    };
    const listeners = {
        '(max-width: 1000px)': new Set(),
        '(hover: hover)': new Set(),
    };
    const legacyListeners = {
        '(max-width: 1000px)': new Set(),
        '(hover: hover)': new Set(),
    };

    const matchMedia = jest.fn((query) => {
        const q = String(query);
        if (!(q in state)) {
            state[q] = false;
            listeners[q] = new Set();
            legacyListeners[q] = new Set();
        }
        const mql = {
            media: q,
            get matches() {
                return Boolean(state[q]);
            },
            addListener(cb) {
                legacyListeners[q].add(cb);
            },
            removeListener(cb) {
                legacyListeners[q].delete(cb);
            },
        };
        if (!legacyOnly) {
            mql.addEventListener = (event, cb) => {
                if (event === 'change') listeners[q].add(cb);
            };
            mql.removeEventListener = (event, cb) => {
                if (event === 'change') listeners[q].delete(cb);
            };
        }
        return mql;
    });

    function setMatches(query, value) {
        state[query] = Boolean(value);
        const event = { matches: Boolean(value), media: query };
        for (const cb of [...listeners[query]]) {
            cb(event);
        }
        for (const cb of [...legacyListeners[query]]) {
            cb(event);
        }
    }

    return { matchMedia, setMatches, listeners, legacyListeners };
}

function mountSettingsRoot({ narrow = false, hover = true, legacyOnly = false } = {}) {
    document.body.innerHTML = USER_SETTINGS_HTML;
    const root = document.getElementById('user-settings-block');
    const media = createMockMatchMedia({ narrow, hover, legacyOnly });
    window.matchMedia = media.matchMedia;
    return { root, media };
}

function envItemFor(id) {
    return document.getElementById(id)?.closest('[data-us-item]') ?? null;
}

async function flushTicks() {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('user-settings-ui-core', () => {
    let activeController = null;

    beforeEach(() => {
        sessionStorage.clear();
        delete window.LukerAndroid;
    });

    afterEach(() => {
        activeController?.destroy();
        activeController = null;
        delete window.LukerAndroid;
        jest.restoreAllMocks();
        document.body.innerHTML = '';
    });

    it('defaults to appearance, switches categories in memory across drawer close/reopen, and resets to appearance on fresh controller init', async () => {
        const { root } = mountSettingsRoot();
        const setItemSpy = jest.spyOn(Storage.prototype, 'setItem');

        activeController = createUserSettingsUiController({
            root,
            win: window,
            isMobileFn: () => false,
            getLocaleFn: () => 'en',
        });
        activeController.init();

        expect(USER_SETTINGS_CATEGORIES).toEqual([
            'appearance',
            'chat',
            'notifications',
            'characters',
            'advanced',
        ]);
        expect(DEFAULT_USER_SETTINGS_CATEGORY).toBe('appearance');
        expect(activeController.getActiveCategory()).toBe('appearance');
        expect(document.getElementById('us_panel_appearance').hidden).toBe(false);
        expect(document.getElementById('us_panel_chat').hidden).toBe(true);
        expect(document.getElementById('us_tab_appearance').getAttribute('aria-selected')).toBe('true');
        expect(document.getElementById('us_tab_appearance').getAttribute('tabindex')).toBe('0');
        expect(document.getElementById('us_tab_chat').getAttribute('tabindex')).toBe('-1');

        const panelsEl = root.querySelector('.luker-us-panels');
        panelsEl.scrollTop = 120;

        document.getElementById('us_tab_chat').click();
        expect(activeController.getActiveCategory()).toBe('chat');
        expect(document.getElementById('us_panel_chat').hidden).toBe(false);
        expect(document.getElementById('us_panel_appearance').hidden).toBe(true);
        expect(document.getElementById('us_tab_chat').getAttribute('aria-selected')).toBe('true');
        expect(document.getElementById('us_tab_chat').getAttribute('tabindex')).toBe('0');
        expect(document.getElementById('us_tab_appearance').getAttribute('aria-selected')).toBe('false');
        expect(document.getElementById('us_tab_appearance').getAttribute('tabindex')).toBe('-1');
        expect(panelsEl.scrollTop).toBe(0);

        root.classList.remove('closedDrawer');
        root.classList.add('openDrawer');
        await flushTicks();
        expect(activeController.getActiveCategory()).toBe('chat');
        expect(document.getElementById('us_panel_chat').hidden).toBe(false);

        root.classList.remove('openDrawer');
        root.classList.add('closedDrawer');
        await flushTicks();
        root.classList.remove('closedDrawer');
        root.classList.add('openDrawer');
        await flushTicks();
        expect(activeController.getActiveCategory()).toBe('chat');
        expect(document.getElementById('us_panel_chat').hidden).toBe(false);

        expect(setItemSpy).not.toHaveBeenCalled();
        expect(sessionStorage.length).toBe(0);

        activeController.destroy();
        activeController = createUserSettingsUiController({
            root,
            win: window,
            isMobileFn: () => false,
            getLocaleFn: () => 'en',
        });
        activeController.init();

        expect(activeController.getActiveCategory()).toBe('appearance');
        expect(document.getElementById('us_panel_appearance').hidden).toBe(false);
        expect(document.getElementById('us_panel_chat').hidden).toBe(true);
    });

    it('navigates category tabs with ArrowUp/ArrowDown/ArrowLeft/ArrowRight/Home/End and updates aria-selected and hidden panels', () => {
        const { root } = mountSettingsRoot();
        const interceptor = jest.fn();

        activeController = createUserSettingsUiController({
            root,
            win: window,
            isMobileFn: () => false,
            getLocaleFn: () => 'en',
        });
        activeController.init();
        activeController.setCategorySelectInterceptor(interceptor);

        const appearanceTab = document.getElementById('us_tab_appearance');
        const chatTab = document.getElementById('us_tab_chat');
        const notificationsTab = document.getElementById('us_tab_notifications');
        const charactersTab = document.getElementById('us_tab_characters');
        const advancedTab = document.getElementById('us_tab_advanced');

        appearanceTab.focus();
        appearanceTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        expect(activeController.getActiveCategory()).toBe('chat');
        expect(document.activeElement).toBe(chatTab);
        expect(chatTab.getAttribute('aria-selected')).toBe('true');
        expect(document.getElementById('us_panel_chat').hidden).toBe(false);
        expect(document.getElementById('us_panel_appearance').hidden).toBe(true);

        chatTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        expect(activeController.getActiveCategory()).toBe('notifications');
        expect(document.activeElement).toBe(notificationsTab);
        expect(document.getElementById('us_panel_notifications').hidden).toBe(false);

        notificationsTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        expect(activeController.getActiveCategory()).toBe('advanced');
        expect(document.activeElement).toBe(advancedTab);
        expect(document.getElementById('us_panel_advanced').hidden).toBe(false);

        advancedTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        expect(activeController.getActiveCategory()).toBe('appearance');
        expect(document.activeElement).toBe(appearanceTab);

        appearanceTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        expect(activeController.getActiveCategory()).toBe('advanced');
        expect(document.activeElement).toBe(advancedTab);

        advancedTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
        expect(activeController.getActiveCategory()).toBe('characters');
        expect(document.activeElement).toBe(charactersTab);
        expect(document.getElementById('us_panel_characters').hidden).toBe(false);

        charactersTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
        expect(activeController.getActiveCategory()).toBe('appearance');
        expect(document.activeElement).toBe(appearanceTab);
        expect(interceptor).toHaveBeenCalledTimes(7);
        expect(interceptor).toHaveBeenLastCalledWith('appearance');
    });

    it('applies split environment pruning accurately', () => {
        // 1. Desktop wide: wide + desktop + hover visible, narrow hidden
        const wideSetup = mountSettingsRoot({ narrow: false, hover: true });
        activeController = createUserSettingsUiController({
            root: wideSetup.root,
            win: window,
            isMobileFn: () => false,
            getLocaleFn: () => 'en',
        });
        activeController.init();

        expect(envItemFor('chat_width_slider').hasAttribute('data-us-env-hidden')).toBe(false);
        expect(envItemFor('movingUIModeCheckBlock').hasAttribute('data-us-env-hidden')).toBe(false);
        expect(envItemFor('enable_md_hotkeys').hasAttribute('data-us-env-hidden')).toBe(false);
        expect(envItemFor('zoomed_avatar_magnification').hasAttribute('data-us-env-hidden')).toBe(false);
        expect(envItemFor('compact_input_area').getAttribute('data-us-env-hidden')).toBe('true');
        expect(document.querySelector('#us_appearance_more .luker-us-more-count').textContent).toBe('5');
        expect(document.querySelector('#us_appearance_custom .luker-us-more-count').textContent).toBe('5');
        expect(document.querySelector('#us_appearance_panels .luker-us-more-count').textContent).toBe('2');
        expect(document.getElementById('us_appearance_panels').hasAttribute('data-us-card-empty')).toBe(false);

        // Verify spatial partitioning: blur/shadow controls live in #us_appearance_custom, movable panels in #us_appearance_panels
        const customSection = document.getElementById('us_appearance_custom');
        const panelsSection = document.getElementById('us_appearance_panels');
        expect(customSection.contains(document.getElementById('blur_strength'))).toBe(true);
        expect(customSection.contains(document.getElementById('shadow_width'))).toBe(true);
        expect(customSection.contains(document.getElementById('noShadowsmode'))).toBe(true);
        expect(customSection.contains(document.getElementById('customCSS_builtin_notice'))).toBe(true);
        expect(customSection.contains(document.getElementById('customCSS_draft_notice'))).toBe(true);
        expect(customSection.contains(document.getElementById('movingUIModeCheckBlock'))).toBe(false);
        expect(panelsSection.contains(document.getElementById('movingUIModeCheckBlock'))).toBe(true);
        expect(panelsSection.contains(document.getElementById('MovingUI-presets-block'))).toBe(true);

        // Review Focus #5 inverse check: desktop narrow drawer at viewport > 1000px keeps #chat_width_slider visible
        expect(isElementEnvHidden(envItemFor('chat_width_slider'), document.getElementById('us_panel_appearance'))).toBe(false);

        // 2. Media query change event to narrow desktop (viewport <= 1000px)
        wideSetup.media.setMatches('(max-width: 1000px)', true);
        expect(envItemFor('compact_input_area').hasAttribute('data-us-env-hidden')).toBe(false);
        expect(envItemFor('chat_width_slider').getAttribute('data-us-env-hidden')).toBe('true');
        expect(envItemFor('movingUIModeCheckBlock').hasAttribute('data-us-env-hidden')).toBe(false);
        expect(envItemFor('enable_md_hotkeys').hasAttribute('data-us-env-hidden')).toBe(false);
        expect(document.querySelector('#us_appearance_more .luker-us-more-count').textContent).toBe('6');

        // 3. Media query change event removing hover capability
        wideSetup.media.setMatches('(hover: hover)', false);
        expect(envItemFor('zoomed_avatar_magnification').getAttribute('data-us-env-hidden')).toBe('true');
        expect(document.querySelector('#us_appearance_more .luker-us-more-count').textContent).toBe('5');
        activeController.destroy();

        // 4. Desktop with window.LukerAndroid hides #chat_width_slider even at wide viewport
        const androidSetup = mountSettingsRoot({ narrow: false, hover: true });
        window.LukerAndroid = { setSystemBarsColor: () => {} };
        activeController = createUserSettingsUiController({
            root: androidSetup.root,
            win: window,
            isMobileFn: () => false,
            getLocaleFn: () => 'en',
        });
        activeController.init();
        expect(envItemFor('chat_width_slider').getAttribute('data-us-env-hidden')).toBe('true');
        activeController.destroy();
        delete window.LukerAndroid;

        // 5. Landscape tablet: isMobile=true, viewport > 1000px, hover=false
        const tabletSetup = mountSettingsRoot({ narrow: false, hover: false, legacyOnly: true });
        activeController = createUserSettingsUiController({
            root: tabletSetup.root,
            win: window,
            isMobileFn: () => true,
            getLocaleFn: () => 'en',
        });
        activeController.init();
        expect(envItemFor('chat_width_slider').hasAttribute('data-us-env-hidden')).toBe(false);
        expect(envItemFor('compact_input_area').getAttribute('data-us-env-hidden')).toBe('true');
        expect(envItemFor('movingUIModeCheckBlock').getAttribute('data-us-env-hidden')).toBe('true');
        expect(envItemFor('MovingUI-presets-block').getAttribute('data-us-env-hidden')).toBe('true');
        expect(envItemFor('enable_md_hotkeys').getAttribute('data-us-env-hidden')).toBe('true');
        expect(envItemFor('zoomed_avatar_magnification').getAttribute('data-us-env-hidden')).toBe('true');
        expect(document.querySelector('#us_appearance_more .luker-us-more-count').textContent).toBe('4');
        expect(document.querySelector('#us_appearance_custom .luker-us-more-count').textContent).toBe('5');
        const movingUiCard = envItemFor('movingUIModeCheckBlock').closest('.luker-us-card');
        expect(movingUiCard.getAttribute('data-us-card-empty')).toBe('true');
        expect(document.getElementById('us_appearance_panels').getAttribute('data-us-card-empty')).toBe('true');
        expect(document.getElementById('us_appearance_custom').hasAttribute('data-us-card-empty')).toBe(false);

        // Legacy MediaQueryList.addListener updates dynamically too
        tabletSetup.media.setMatches('(max-width: 1000px)', true);
        expect(envItemFor('compact_input_area').hasAttribute('data-us-env-hidden')).toBe(false);
        expect(envItemFor('chat_width_slider').getAttribute('data-us-env-hidden')).toBe('true');
        expect(document.querySelector('#us_appearance_more .luker-us-more-count').textContent).toBe('5');
    });

    it('hides empty cards when all runtime-gated items are hidden and reveals them when any child becomes visible', async () => {
        const { root } = mountSettingsRoot();
        const keepAliveLabel = document.getElementById('luker_mobile_keep_alive').closest('label.checkbox_label');
        const externalLinksLabel = document.getElementById('luker_open_external_links_in_browser').closest('label.checkbox_label');
        const endpointRow = document.getElementById('luker_endpoint_settings_row');
        const appCard = endpointRow.closest('.luker-us-card');

        keepAliveLabel.style.display = 'none';
        externalLinksLabel.style.display = 'none';
        endpointRow.style.display = 'none';

        activeController = createUserSettingsUiController({
            root,
            win: window,
            isMobileFn: () => false,
            getLocaleFn: () => 'en',
        });
        activeController.init();

        expect(appCard.getAttribute('data-us-card-empty')).toBe('true');

        endpointRow.style.display = '';
        activeController.refreshVisibility();
        expect(appCard.hasAttribute('data-us-card-empty')).toBe(false);

        endpointRow.style.display = 'none';
        root.classList.remove('closedDrawer');
        root.classList.add('openDrawer');
        await flushTicks();
        expect(appCard.getAttribute('data-us-card-empty')).toBe('true');
    });

    it('fires onCustomCssVisible when #us_appearance_custom toggles open and silently opens on startup if #customCSS_draft_notice is already visible without hijacking activeCategory', async () => {
        const firstSetup = mountSettingsRoot();
        const onCustomCssVisible = jest.fn();

        activeController = createUserSettingsUiController({
            root: firstSetup.root,
            win: window,
            isMobileFn: () => false,
            getLocaleFn: () => 'en',
            onCustomCssVisible,
        });
        activeController.init();

        const customDetails = document.getElementById('us_appearance_custom');
        expect(customDetails.open).toBe(false);
        expect(onCustomCssVisible).not.toHaveBeenCalled();

        // Closed drawer suppresses toggle callback even if native <details> toggles open
        customDetails.open = true;
        customDetails.dispatchEvent(new Event('toggle'));
        expect(onCustomCssVisible).not.toHaveBeenCalled();

        customDetails.open = false;
        firstSetup.root.classList.remove('closedDrawer');
        firstSetup.root.classList.add('openDrawer');
        await flushTicks();
        expect(onCustomCssVisible).not.toHaveBeenCalled();

        customDetails.open = true;
        customDetails.dispatchEvent(new Event('toggle'));
        expect(onCustomCssVisible).toHaveBeenCalledTimes(1);
        activeController.destroy();

        // Startup draft notice visible: silently opens #us_appearance_custom without firing callback while closed
        const secondSetup = mountSettingsRoot();
        const draftNotice = document.getElementById('customCSS_draft_notice');
        draftNotice.classList.remove('displayNone');
        const startupCb = jest.fn();

        activeController = createUserSettingsUiController({
            root: secondSetup.root,
            win: window,
            isMobileFn: () => false,
            getLocaleFn: () => 'en',
            onCustomCssVisible: startupCb,
        });
        activeController.init();

        expect(document.getElementById('us_appearance_custom').open).toBe(true);
        expect(activeController.getActiveCategory()).toBe('appearance');
        expect(startupCb).not.toHaveBeenCalled();
        await flushTicks();
        expect(startupCb).not.toHaveBeenCalled();

        secondSetup.root.classList.remove('closedDrawer');
        secondSetup.root.classList.add('openDrawer');
        await flushTicks();
        expect(startupCb).toHaveBeenCalledTimes(1);
    });

    it('revealControl switches tab, opens disclosures/inline-drawers, and respects switchTab and scroll flags', async () => {
        const { root } = mountSettingsRoot();
        const onCustomCssVisible = jest.fn();

        activeController = createUserSettingsUiController({
            root,
            win: window,
            isMobileFn: () => false,
            getLocaleFn: () => 'en',
            onCustomCssVisible,
        });
        activeController.init();

        const customBlock = document.getElementById('CustomCSS-block');
        const customDetails = document.getElementById('us_appearance_custom');
        const scrollSpy = jest.fn();
        customBlock.scrollIntoView = scrollSpy;

        // Switching to appearance while drawer is closed does NOT fire onCustomCssVisible
        customDetails.open = true;
        activeController.activateCategory('appearance');
        expect(onCustomCssVisible).not.toHaveBeenCalled();
        customDetails.open = false;

        root.classList.remove('closedDrawer');
        root.classList.add('openDrawer');
        await flushTicks();
        expect(onCustomCssVisible).not.toHaveBeenCalled();

        // Switch to chat, then reveal CustomCSS-block silently without switching tabs or scrolling
        activeController.activateCategory('chat');
        expect(activeController.getActiveCategory()).toBe('chat');

        const silentReveal = activeController.revealControl('CustomCSS-block', {
            switchTab: false,
            scroll: false,
        });
        expect(silentReveal).toBe(true);
        expect(customDetails.open).toBe(true);
        expect(activeController.getActiveCategory()).toBe('chat');
        expect(document.getElementById('us_panel_chat').hidden).toBe(false);
        expect(onCustomCssVisible).not.toHaveBeenCalled();
        expect(scrollSpy).not.toHaveBeenCalled();

        // Switching back to appearance while customDetails is open fires onCustomCssVisible
        activeController.activateCategory('appearance');
        expect(onCustomCssVisible).toHaveBeenCalledTimes(1);

        // Close disclosure, move back to chat, and explicitly reveal with switchTab + scroll
        customDetails.open = false;
        activeController.activateCategory('chat');
        const explicitReveal = activeController.revealControl('CustomCSS-block', {
            switchTab: true,
            scroll: true,
        });
        expect(explicitReveal).toBe(true);
        expect(activeController.getActiveCategory()).toBe('appearance');
        expect(document.getElementById('us_panel_appearance').hidden).toBe(false);
        expect(customDetails.open).toBe(true);
        expect(onCustomCssVisible).toHaveBeenCalledTimes(2);
        expect(scrollSpy).toHaveBeenCalledTimes(1);

        // Also opens enclosing <details> AND .inline-drawer for controls like #auto_swipe
        const autoSwipe = document.getElementById('auto_swipe');
        const chatMore = document.getElementById('us_chat_more');
        const autoSwipeDrawer = autoSwipe.closest('.inline-drawer');
        const autoSwipeContent = autoSwipeDrawer.querySelector(':scope > .inline-drawer-content');
        const autoSwipeIcon = autoSwipeDrawer.querySelector(':scope > .inline-drawer-header .inline-drawer-icon');
        autoSwipe.scrollIntoView = jest.fn();

        expect(activeController.revealControl('auto_swipe', { switchTab: true, scroll: true })).toBe(true);
        expect(activeController.getActiveCategory()).toBe('chat');
        expect(chatMore.open).toBe(true);
        expect(autoSwipeContent.style.display).toBe('block');
        expect(autoSwipeIcon.classList.contains('up')).toBe(true);
        expect(autoSwipeIcon.classList.contains('down')).toBe(false);
        expect(autoSwipe.scrollIntoView).toHaveBeenCalledTimes(1);

        expect(activeController.revealControl('non_existent_control_id')).toBe(false);
    });

    it('syncCustomCssVisibility() requires openDrawer and visible non-hidden CustomCSS-block even when revealed cross-tab', () => {
        const { root } = mountSettingsRoot();
        const onCustomCssVisible = jest.fn();

        activeController = createUserSettingsUiController({
            root,
            win: window,
            isMobileFn: () => false,
            getLocaleFn: () => 'en',
            onCustomCssVisible,
        });
        activeController.init();

        const appearancePanel = document.getElementById('us_panel_appearance');
        const customDetails = document.getElementById('us_appearance_custom');
        const customBlock = document.getElementById('CustomCSS-block');
        const customCard = customBlock.closest('.luker-us-card');

        activeController.activateCategory('chat');
        customDetails.open = true;
        appearancePanel.hidden = false;

        // Closed drawer -> suppressed
        expect(activeController.syncCustomCssVisibility()).toBe(false);
        expect(onCustomCssVisible).not.toHaveBeenCalled();

        // Open drawer with search-unhidden panel while activeCategory === 'chat' -> fires
        root.classList.remove('closedDrawer');
        root.classList.add('openDrawer');
        expect(activeController.syncCustomCssVisibility()).toBe(true);
        expect(onCustomCssVisible).toHaveBeenCalledTimes(1);

        // Search-hidden enclosing card or block -> suppressed
        customCard.setAttribute('data-us-search-hidden', 'true');
        customBlock.setAttribute('data-us-search-hidden', 'true');
        expect(activeController.syncCustomCssVisibility()).toBe(false);
        expect(onCustomCssVisible).toHaveBeenCalledTimes(1);
    });

    it('resolves localized docs URLs and updates #user_settings_docs_link.href via syncDocsLink()', () => {
        expect(resolveUserSettingsDocsUrl('zh-cn')).toBe('https://luker.cups.moe/zh-CN/features/user-settings-additions.html');
        expect(resolveUserSettingsDocsUrl('zh-tw')).toBe('https://luker.cups.moe/zh-TW/features/user-settings-additions.html');
        expect(resolveUserSettingsDocsUrl('zh-HK')).toBe('https://luker.cups.moe/zh-TW/features/user-settings-additions.html');
        expect(resolveUserSettingsDocsUrl('en')).toBe('https://luker.cups.moe/features/user-settings-additions.html');
        expect(resolveUserSettingsDocsUrl('')).toBe('https://luker.cups.moe/features/user-settings-additions.html');
        expect(resolveUserSettingsDocsUrl(null)).toBe('https://luker.cups.moe/features/user-settings-additions.html');

        const { root } = mountSettingsRoot();
        let locale = 'zh-cn';
        activeController = createUserSettingsUiController({
            root,
            win: window,
            isMobileFn: () => false,
            getLocaleFn: () => locale,
        });
        activeController.init();

        const docsLink = document.getElementById('user_settings_docs_link');
        expect(docsLink.getAttribute('href')).toBe('https://luker.cups.moe/zh-CN/features/user-settings-additions.html');

        locale = 'zh-tw';
        activeController.syncDocsLink();
        expect(docsLink.getAttribute('href')).toBe('https://luker.cups.moe/zh-TW/features/user-settings-additions.html');

        locale = 'en';
        activeController.syncDocsLink();
        expect(docsLink.getAttribute('href')).toBe('https://luker.cups.moe/features/user-settings-additions.html');
    });

    it('evaluates isElementEnvHidden without reading offsetParent and ignores structural inactive containers', () => {
        mountSettingsRoot();
        const chatPanel = document.getElementById('us_panel_chat');
        const autoSwipeItem = document.getElementById('auto_swipe').closest('[data-us-item]');
        const autoSwipeContent = autoSwipeItem.closest('.inline-drawer-content');
        autoSwipeContent.style.display = 'none';

        Object.defineProperty(autoSwipeItem, 'offsetParent', {
            configurable: true,
            get() {
                throw new Error('isElementEnvHidden must never access offsetParent');
            },
        });

        expect(isElementEnvHidden(autoSwipeItem, chatPanel)).toBe(false);
        expect(isElementEnvHidden(autoSwipeItem)).toBe(false);

        autoSwipeItem.setAttribute('data-us-env-hidden', 'true');
        expect(isElementEnvHidden(autoSwipeItem, chatPanel)).toBe(true);
        autoSwipeItem.removeAttribute('data-us-env-hidden');

        autoSwipeItem.style.display = 'none';
        expect(isElementEnvHidden(autoSwipeItem, chatPanel)).toBe(true);
        autoSwipeItem.style.display = '';

        const themePaletteRow = document.getElementById('theme-palette-row');
        expect(isElementEnvHidden(themePaletteRow, document.getElementById('us_panel_appearance'))).toBe(true);
    });

    it('removes listeners and disconnects MutationObserver on destroy()', async () => {
        const { root, media } = mountSettingsRoot({ narrow: false, hover: true });
        const onCustomCssVisible = jest.fn();

        activeController = createUserSettingsUiController({
            root,
            win: window,
            isMobileFn: () => false,
            getLocaleFn: () => 'en',
            onCustomCssVisible,
        });
        activeController.init();
        activeController.destroy();

        const customDetails = document.getElementById('us_appearance_custom');
        customDetails.open = true;
        customDetails.dispatchEvent(new Event('toggle'));
        expect(onCustomCssVisible).not.toHaveBeenCalled();

        media.setMatches('(max-width: 1000px)', true);
        expect(envItemFor('compact_input_area').getAttribute('data-us-env-hidden')).toBe('true');

        document.getElementById('us_tab_chat').click();
        expect(activeController.getActiveCategory()).toBe('appearance');

        root.classList.remove('closedDrawer');
        root.classList.add('openDrawer');
        await flushTicks();
        expect(onCustomCssVisible).not.toHaveBeenCalled();
    });
});

describe('user-settings-ui singleton boot ordering', () => {
    afterEach(() => {
        document.body.innerHTML = '';
        jest.resetModules();
    });

    it('handles registerCustomCssVisibleCallback and revealUserSettingsControl before initUserSettingsUi()', async () => {
        document.body.innerHTML = USER_SETTINGS_HTML;
        const customCssVisible = jest.fn();

        jest.unstable_mockModule('../public/scripts/RossAscends-mods.js', () => ({
            isMobile: () => false,
        }));
        jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
            getCurrentLocale: () => 'zh-cn',
        }));

        const uiModule = await import('../public/scripts/user-settings-ui.js');

        expect(uiModule.getUserSettingsUiController()).toBeNull();
        uiModule.registerCustomCssVisibleCallback(customCssVisible);

        const preInitReveal = uiModule.revealUserSettingsControl('CustomCSS-block', {
            switchTab: false,
            scroll: false,
        });
        expect(preInitReveal).toBe(true);
        expect(document.getElementById('us_appearance_custom').open).toBe(true);

        const controller = uiModule.initUserSettingsUi();
        expect(controller).not.toBeNull();
        expect(uiModule.getUserSettingsUiController()).toBe(controller);
        expect(document.getElementById('user_settings_docs_link').getAttribute('href')).toBe(
            'https://luker.cups.moe/zh-CN/features/user-settings-additions.html',
        );

        const root = document.getElementById('user-settings-block');
        root.classList.remove('closedDrawer');
        root.classList.add('openDrawer');
        await flushTicks();
        expect(customCssVisible).toHaveBeenCalledTimes(1);

        // Late callback registration when already visible routes through syncCustomCssVisibility()
        const lateCallback = jest.fn();
        uiModule.registerCustomCssVisibleCallback(lateCallback);
        expect(lateCallback).toHaveBeenCalledTimes(1);

        controller.destroy();
    });
});
