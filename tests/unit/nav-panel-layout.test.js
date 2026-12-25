/**
 * @jest-environment jsdom
 */
import { describe, expect, test, jest } from '@jest/globals';

import {
    NAV_PANEL_NARROW_VIEWPORT_QUERY,
    canPanelStayPinned,
    collectClosableOpenDrawersAndIcons,
    isAndroidAppShell,
    isIosTouchDevice,
    isNarrowDrawerViewport,
    isSideNavFullscreenByChatWidth,
    isSingleDrawerViewport,
    subscribeNavPanelLayoutChanges,
} from '../../public/scripts/lib/nav-panel-layout.js';

function createFakeMatchMedia(initialMatches = false) {
    const listeners = new Set();
    const mql = {
        media: NAV_PANEL_NARROW_VIEWPORT_QUERY,
        matches: initialMatches,
        addEventListener: jest.fn((type, fn) => {
            if (type === 'change') listeners.add(fn);
        }),
        removeEventListener: jest.fn((type, fn) => {
            if (type === 'change') listeners.delete(fn);
        }),
    };
    const matchMedia = jest.fn((query) => {
        if (query === NAV_PANEL_NARROW_VIEWPORT_QUERY) return mql;
        return { media: query, matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() };
    });
    return {
        matchMedia,
        setMatches(next) {
            mql.matches = next;
            for (const fn of [...listeners]) {
                fn({ matches: next, media: mql.media });
            }
        },
        listenerCount: () => listeners.size,
    };
}

function buildDrawerFixture() {
    document.documentElement.style.removeProperty('--sheldWidth');
    document.body.innerHTML = `
        <div id="top-settings-holder">
            <div id="ai-config-button" class="drawer">
                <div class="drawer-toggle"><div id="leftNavDrawerIcon" class="drawer-icon openIcon drawerPinnedOpen"></div></div>
                <div id="left-nav-panel" class="drawer-content fillLeft openDrawer pinnedOpen"></div>
            </div>
            <div id="sys-settings-button" class="drawer">
                <div class="drawer-toggle"><div id="API-status-top" class="drawer-icon openIcon"></div></div>
                <div id="rm_api_block" class="drawer-content openDrawer"></div>
            </div>
            <div id="WI-SP-button" class="drawer">
                <div class="drawer-toggle"><div id="WIDrawerIcon" class="drawer-icon openIcon drawerPinnedOpen"></div></div>
                <div id="WorldInfo" class="drawer-content openDrawer pinnedOpen"></div>
            </div>
            <div id="rightNavHolder" class="drawer">
                <div class="drawer-toggle"><div id="rightNavDrawerIcon" class="drawer-icon openIcon drawerPinnedOpen"></div></div>
                <nav id="right-nav-panel" class="drawer-content fillRight openDrawer pinnedOpen"></nav>
            </div>
        </div>
    `;
}

describe('nav-panel-layout', () => {
    test('detects narrow viewport via matchMedia and falls back to innerWidth', () => {
        const fake = createFakeMatchMedia(true);
        expect(isNarrowDrawerViewport({ matchMedia: fake.matchMedia, innerWidth: 1440 })).toBe(true);

        fake.setMatches(false);
        expect(isNarrowDrawerViewport({ matchMedia: fake.matchMedia, innerWidth: 768 })).toBe(false);

        expect(isNarrowDrawerViewport({ innerWidth: 1000 })).toBe(true);
        expect(isNarrowDrawerViewport({ innerWidth: 1001 })).toBe(false);
    });

    test('detects iOS / iPadOS touch devices and Android shell bridges', () => {
        expect(isIosTouchDevice({ navigator: { platform: 'MacIntel', maxTouchPoints: 5 } })).toBe(true);
        expect(isIosTouchDevice({ navigator: { platform: 'MacIntel', maxTouchPoints: 0 } })).toBe(false);
        expect(isIosTouchDevice({ navigator: { platform: 'iPhone', maxTouchPoints: 5 } })).toBe(true);
        expect(isIosTouchDevice({ navigator: { platform: 'Win32', maxTouchPoints: 10 } })).toBe(false);

        expect(isAndroidAppShell({ LukerAndroid: {} })).toBe(true);
        expect(isAndroidAppShell({})).toBe(false);
    });

    test('evaluates single-drawer viewports and fullscreen chat-width threshold', () => {
        const wideWin = {
            matchMedia: createFakeMatchMedia(false).matchMedia,
            navigator: { platform: 'MacIntel', maxTouchPoints: 0 },
        };
        const narrowWin = {
            matchMedia: createFakeMatchMedia(true).matchMedia,
            navigator: { platform: 'MacIntel', maxTouchPoints: 0 },
        };
        const ipadWin = {
            matchMedia: createFakeMatchMedia(false).matchMedia,
            navigator: { platform: 'MacIntel', maxTouchPoints: 5 },
        };

        expect(isSingleDrawerViewport({ win: wideWin, isMobileDevice: false })).toBe(false);
        expect(isSingleDrawerViewport({ win: wideWin, isMobileDevice: true })).toBe(true);
        expect(isSingleDrawerViewport({ win: narrowWin, isMobileDevice: false })).toBe(true);
        expect(isSingleDrawerViewport({ win: ipadWin, isMobileDevice: false })).toBe(true);

        document.documentElement.style.setProperty('--sheldWidth', '74vw');
        expect(isSideNavFullscreenByChatWidth(document)).toBe(false);
        document.documentElement.style.setProperty('--sheldWidth', '75vw');
        expect(isSideNavFullscreenByChatWidth(document)).toBe(true);
        document.documentElement.style.removeProperty('--sheldWidth');
        expect(isSideNavFullscreenByChatWidth(document)).toBe(false);
    });

    test('canPanelStayPinned and collectClosableOpenDrawersAndIcons honor layout constraints', () => {
        buildDrawerFixture();
        const wideWin = {
            matchMedia: createFakeMatchMedia(false).matchMedia,
            navigator: { platform: 'MacIntel', maxTouchPoints: 0 },
        };
        const narrowWin = {
            matchMedia: createFakeMatchMedia(true).matchMedia,
            navigator: { platform: 'MacIntel', maxTouchPoints: 0 },
        };

        const rightPanel = document.getElementById('right-nav-panel');
        const leftPanel = document.getElementById('left-nav-panel');
        const wiPanel = document.getElementById('WorldInfo');

        // Wide desktop at 50vw: all pinned panels stay open; only unpinned API drawer closes
        document.documentElement.style.setProperty('--sheldWidth', '50vw');
        expect(canPanelStayPinned(rightPanel, { win: wideWin, doc: document, isMobileDevice: false })).toBe(true);
        expect(canPanelStayPinned(leftPanel, { win: wideWin, doc: document, isMobileDevice: false })).toBe(true);
        expect(canPanelStayPinned(wiPanel, { win: wideWin, doc: document, isMobileDevice: false })).toBe(true);

        const wideClosable = collectClosableOpenDrawersAndIcons({ win: wideWin, doc: document, isMobileDevice: false });
        expect(wideClosable.drawers.map((el) => el.id)).toEqual(['rm_api_block']);
        expect(wideClosable.icons.map((el) => el.id)).toEqual(['API-status-top']);

        // Narrow viewport (<= 1000px): even pinned drawers and icons must close
        const narrowClosable = collectClosableOpenDrawersAndIcons({ win: narrowWin, doc: document, isMobileDevice: false });
        expect(narrowClosable.drawers.map((el) => el.id)).toEqual([
            'left-nav-panel',
            'rm_api_block',
            'WorldInfo',
            'right-nav-panel',
        ]);
        expect(narrowClosable.icons.map((el) => el.id)).toEqual([
            'leftNavDrawerIcon',
            'API-status-top',
            'WIDrawerIcon',
            'rightNavDrawerIcon',
        ]);

        // Wide desktop at 80vw: full-screen side panels (.fillLeft / .fillRight) close while #WorldInfo stays pinned
        document.documentElement.style.setProperty('--sheldWidth', '80vw');
        expect(canPanelStayPinned(rightPanel, { win: wideWin, doc: document, isMobileDevice: false })).toBe(false);
        expect(canPanelStayPinned(leftPanel, { win: wideWin, doc: document, isMobileDevice: false })).toBe(false);
        expect(canPanelStayPinned(wiPanel, { win: wideWin, doc: document, isMobileDevice: false })).toBe(true);

        const wideFullSideClosable = collectClosableOpenDrawersAndIcons({ win: wideWin, doc: document, isMobileDevice: false });
        expect(wideFullSideClosable.drawers.map((el) => el.id)).toEqual([
            'left-nav-panel',
            'rm_api_block',
            'right-nav-panel',
        ]);
        expect(wideFullSideClosable.icons.map((el) => el.id)).toEqual([
            'leftNavDrawerIcon',
            'API-status-top',
            'rightNavDrawerIcon',
        ]);
    });

    test('subscribeNavPanelLayoutChanges reacts to narrow media flips and --sheldWidth threshold crossings', async () => {
        document.documentElement.style.setProperty('--sheldWidth', '50vw');
        const fake = createFakeMatchMedia(false);
        const onChange = jest.fn();
        const unsubscribe = subscribeNavPanelLayoutChanges(onChange, {
            win: { matchMedia: fake.matchMedia, MutationObserver },
            doc: document,
        });

        fake.setMatches(true);
        expect(onChange).toHaveBeenCalledTimes(1);

        // Crossing 74.5vw triggers notification
        document.documentElement.style.setProperty('--sheldWidth', '80vw');
        await Promise.resolve();
        expect(onChange).toHaveBeenCalledTimes(2);

        // Staying above 74.5vw does not trigger redundant notification
        document.documentElement.style.setProperty('--sheldWidth', '90vw');
        await Promise.resolve();
        expect(onChange).toHaveBeenCalledTimes(2);

        // Unrelated root CSS variable change does not trigger notification
        document.documentElement.style.setProperty('--mainFontSize', '16px');
        await Promise.resolve();
        expect(onChange).toHaveBeenCalledTimes(2);

        // Dropping back below 74.5vw triggers notification
        document.documentElement.style.setProperty('--sheldWidth', '50vw');
        await Promise.resolve();
        expect(onChange).toHaveBeenCalledTimes(3);

        unsubscribe();
        expect(fake.listenerCount()).toBe(0);
        fake.setMatches(false);
        expect(onChange).toHaveBeenCalledTimes(3);
    });
});
