/**
 * @jest-environment jsdom
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { detectAppBridge, initAppEndpointControls } from '../public/scripts/app-endpoint-controls.js';

function setupDom(doc = document) {
    doc.body.innerHTML = `
        <div id="account_controls" class="flex-container">
            <div id="app_reload_button" class="margin0 menu_button_icon menu_button" style="display: none;"></div>
            <div id="app_endpoint_button" class="margin0 menu_button_icon menu_button" style="display: none;"></div>
        </div>
        <div id="luker_endpoint_settings_row" style="display: none;">
            <button id="luker_endpoint_settings_button" title="Default title" data-i18n="[title]Default title"></button>
            <span id="luker_endpoint_settings_desc" data-i18n="Default desc">Default desc</span>
        </div>
    `;
    return doc;
}

function createDoc() {
    return setupDom(document.implementation.createHTMLDocument('app-endpoint-controls'));
}

function makeWin(name, bridge) {
    return { [name]: bridge, location: { reload: jest.fn() } };
}

function reloadButton(doc) {
    return doc.getElementById('app_reload_button');
}

function endpointButton(doc) {
    return doc.getElementById('app_endpoint_button');
}

function themeEndpointRow(doc) {
    return doc.getElementById('luker_endpoint_settings_row');
}

function themeEndpointButton(doc) {
    return doc.getElementById('luker_endpoint_settings_button');
}

function isThemeEndpointVisible(doc) {
    const row = themeEndpointRow(doc);
    const button = themeEndpointButton(doc);
    if (!button) return false;
    if (button.style.display === 'none') return false;
    if (row && row.style.display === 'none') return false;
    return true;
}

describe('detectAppBridge', () => {
    it('returns null when no bridge exists', () => {
        expect(detectAppBridge({})).toBeNull();
    });

    it('returns the first bridge in android, harmony, ios, desktop order', () => {
        const android = { reloadWebView: jest.fn() };
        const harmony = { reloadWebView: jest.fn() };
        const ios = { reloadWebView: jest.fn() };
        const desktop = { reloadWebView: jest.fn() };
        const win = {
            LukerAndroid: android,
            LukerHarmony: harmony,
            LukerIOS: ios,
            LukerDesktop: desktop,
        };

        expect(detectAppBridge(win)).toEqual({ kind: 'android', bridge: android });
        expect(detectAppBridge({ ...win, LukerAndroid: undefined })).toEqual({ kind: 'harmony', bridge: harmony });
        expect(detectAppBridge({ LukerIOS: ios, LukerDesktop: desktop })).toEqual({ kind: 'ios', bridge: ios });
        expect(detectAppBridge({ LukerDesktop: desktop })).toEqual({ kind: 'desktop', bridge: desktop });
    });
});

describe('initAppEndpointControls', () => {
    beforeEach(() => {
        setupDom();
    });

    for (const [name, kind] of [
        ['LukerAndroid', 'android'],
        ['LukerHarmony', 'harmony'],
        ['LukerIOS', 'ios'],
    ]) {
        it(`shows controls and wires bridge methods for ${kind}`, () => {
            const doc = createDoc();
            const bridge = { reloadWebView: jest.fn(), openEndpointSettings: jest.fn() };
            const win = makeWin(name, bridge);

            const result = initAppEndpointControls({ win, doc });

            expect(result).toEqual({ kind, bridge });
            expect(reloadButton(doc).style.display).toBe('');
            expect(endpointButton(doc).style.display).toBe('');
            expect(isThemeEndpointVisible(doc)).toBe(true);

            reloadButton(doc).click();
            endpointButton(doc).click();
            themeEndpointButton(doc).click();

            expect(bridge.reloadWebView).toHaveBeenCalledTimes(1);
            expect(bridge.openEndpointSettings).toHaveBeenCalledTimes(2);
            expect(win.location.reload).not.toHaveBeenCalled();
        });
    }

    it('shows only the reload button on desktop and keeps endpoint controls hidden', () => {
        const doc = createDoc();
        const bridge = { openEndpointSettings: jest.fn() };
        const win = makeWin('LukerDesktop', bridge);

        const result = initAppEndpointControls({ win, doc });

        expect(result).toEqual({ kind: 'desktop', bridge });
        expect(reloadButton(doc).style.display).toBe('');
        expect(endpointButton(doc).style.display).toBe('none');
        expect(isThemeEndpointVisible(doc)).toBe(false);

        reloadButton(doc).click();
        themeEndpointButton(doc).click();

        expect(win.location.reload).toHaveBeenCalledTimes(1);
        expect(bridge.openEndpointSettings).not.toHaveBeenCalled();
    });

    it('leaves controls hidden when no bridge exists or openEndpointSettings is absent', () => {
        const webDoc = createDoc();
        expect(initAppEndpointControls({ win: { location: { reload: jest.fn() } }, doc: webDoc })).toBeNull();
        expect(reloadButton(webDoc).style.display).toBe('none');
        expect(endpointButton(webDoc).style.display).toBe('none');
        expect(isThemeEndpointVisible(webDoc)).toBe(false);

        const incompleteDoc = createDoc();
        initAppEndpointControls({ win: makeWin('LukerIOS', { reloadWebView: jest.fn() }), doc: incompleteDoc });
        expect(reloadButton(incompleteDoc).style.display).toBe('');
        expect(endpointButton(incompleteDoc).style.display).toBe('none');
        expect(isThemeEndpointVisible(incompleteDoc)).toBe(false);
    });

    it('falls back to location.reload when bridge lacks reloadWebView and handles missing DOM safely', () => {
        const doc = createDoc();
        const win = makeWin('LukerAndroid', { openEndpointSettings: jest.fn() });
        initAppEndpointControls({ win, doc });
        reloadButton(doc).click();
        expect(win.location.reload).toHaveBeenCalledTimes(1);

        const emptyDoc = document.implementation.createHTMLDocument('empty');
        expect(() => initAppEndpointControls({ win, doc: emptyDoc })).not.toThrow();
    });
});
