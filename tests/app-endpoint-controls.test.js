/**
 * @jest-environment jsdom
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
    detectAppBridge,
    getNativeEndpointBridge,
    initAppEndpointControls,
    readNativeEndpointInfo,
    syncEndpointSettingsUi,
} from '../public/scripts/app-endpoint-controls.js';

function setupDom(doc = document) {
    doc.body.innerHTML = `
        <div id="account_controls" class="flex-container">
            <div id="app_reload_button" class="margin0 menu_button_icon menu_button" style="display: none;">
                <i class="fa-fw fa-solid fa-arrows-rotate"></i>
                <span data-i18n="Refresh">Refresh</span>
            </div>
            <div id="app_endpoint_button" class="margin0 menu_button_icon menu_button" style="display: none;">
                <i class="fa-fw fa-solid fa-plug"></i>
                <span data-i18n="Endpoint">Endpoint</span>
            </div>
        </div>
        <div id="UI-Theme-Block">
            <div name="themeToggles">
                <div id="luker_endpoint_settings_row" class="flex-container alignItemsCenter" style="display: none;">
                    <button id="luker_endpoint_settings_button" type="button" class="menu_button menu_button_icon margin0">
                        <i class="fa-fw fa-solid fa-server"></i>
                        <small data-i18n="Server Address">Server Address</small>
                    </button>
                </div>
            </div>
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
        it(`shows both buttons for ${kind} and wires the bridge methods`, () => {
            const doc = createDoc();
            const bridge = { reloadWebView: jest.fn(), openEndpointSettings: jest.fn() };
            const win = makeWin(name, bridge);

            const result = initAppEndpointControls({ win, doc });

            expect(result).toEqual({ kind, bridge });
            expect(reloadButton(doc).style.display).toBe('');
            expect(endpointButton(doc).style.display).toBe('');

            reloadButton(doc).click();
            endpointButton(doc).click();

            expect(bridge.reloadWebView).toHaveBeenCalledTimes(1);
            expect(bridge.openEndpointSettings).toHaveBeenCalledTimes(1);
            expect(win.location.reload).not.toHaveBeenCalled();
        });
    }

    it('shows only the reload button on desktop and reloads the location', () => {
        const doc = createDoc();
        const bridge = { openEndpointSettings: jest.fn() };
        const win = makeWin('LukerDesktop', bridge);

        const result = initAppEndpointControls({ win, doc });

        expect(result).toEqual({ kind: 'desktop', bridge });
        expect(reloadButton(doc).style.display).toBe('');
        expect(endpointButton(doc).style.display).toBe('none');

        reloadButton(doc).click();

        expect(win.location.reload).toHaveBeenCalledTimes(1);
        expect(bridge.openEndpointSettings).not.toHaveBeenCalled();
    });

    it('leaves both buttons hidden when no bridge exists', () => {
        const doc = createDoc();
        const win = { location: { reload: jest.fn() } };

        const result = initAppEndpointControls({ win, doc });

        expect(result).toBeNull();
        expect(reloadButton(doc).style.display).toBe('none');
        expect(endpointButton(doc).style.display).toBe('none');
    });

    it('defaults to the global window and document', () => {
        const bridge = { reloadWebView: jest.fn(), openEndpointSettings: jest.fn() };
        window.LukerAndroid = bridge;

        try {
            const result = initAppEndpointControls();

            expect(result).toEqual({ kind: 'android', bridge });
            expect(reloadButton(document).style.display).toBe('');
            expect(endpointButton(document).style.display).toBe('');
        } finally {
            delete window.LukerAndroid;
        }
    });

    it('falls back to location.reload when the bridge has no reloadWebView', () => {
        const doc = createDoc();
        const bridge = { openEndpointSettings: jest.fn() };
        const win = makeWin('LukerAndroid', bridge);

        initAppEndpointControls({ win, doc });

        expect(reloadButton(doc).style.display).toBe('');
        reloadButton(doc).click();

        expect(win.location.reload).toHaveBeenCalledTimes(1);
    });

    it('keeps the endpoint button hidden when the bridge has no openEndpointSettings', () => {
        const doc = createDoc();
        const bridge = { reloadWebView: jest.fn() };
        const win = makeWin('LukerAndroid', bridge);

        initAppEndpointControls({ win, doc });

        expect(reloadButton(doc).style.display).toBe('');
        expect(endpointButton(doc).style.display).toBe('none');
    });

    it('does not throw when the drawer buttons are missing', () => {
        const doc = document.implementation.createHTMLDocument('empty');
        const bridge = { reloadWebView: jest.fn(), openEndpointSettings: jest.fn() };
        const win = makeWin('LukerAndroid', bridge);

        expect(() => initAppEndpointControls({ win, doc })).not.toThrow();
    });
});

describe('UI Theme Server Address row & readNativeEndpointInfo', () => {
    for (const [name, kind] of [
        ['LukerIOS', 'ios'],
        ['LukerHarmony', 'harmony'],
        ['LukerAndroid', 'android'],
    ]) {
        it(`shows the UI Theme Server Address row on ${kind} and invokes openEndpointSettings once per click`, () => {
            const doc = createDoc();
            const bridge = { openEndpointSettings: jest.fn() };
            const win = makeWin(name, bridge);

            expect(getNativeEndpointBridge(win)).toBe(bridge);
            expect(syncEndpointSettingsUi({ win, doc })).toBe(true);
            initAppEndpointControls({ win, doc });

            expect(themeEndpointRow(doc).style.display).toBe('');
            themeEndpointButton(doc).click();
            expect(bridge.openEndpointSettings).toHaveBeenCalledTimes(1);
        });
    }

    it('keeps the UI Theme Server Address row hidden on desktop, plain browser, or bridges without openEndpointSettings', () => {
        const doc = createDoc();

        expect(syncEndpointSettingsUi({ win: {}, doc })).toBe(false);
        expect(themeEndpointRow(doc).style.display).toBe('none');

        expect(syncEndpointSettingsUi({ win: makeWin('LukerDesktop', { openEndpointSettings: jest.fn() }), doc })).toBe(false);
        expect(themeEndpointRow(doc).style.display).toBe('none');

        expect(syncEndpointSettingsUi({ win: makeWin('LukerIOS', { setGenerationActive: jest.fn() }), doc })).toBe(false);
        expect(themeEndpointRow(doc).style.display).toBe('none');
    });

    it('normalizes full and lite endpoint metadata from LukerIOS.getEndpoint()', async () => {
        const liteWin = makeWin('LukerIOS', {
            getEndpoint: jest.fn(async () => ({
                baseUrl: 'https://luker.example.com',
                usesLocalRuntime: false,
                isLiteBuild: true,
            })),
        });
        await expect(readNativeEndpointInfo(liteWin)).resolves.toEqual({
            baseUrl: 'https://luker.example.com',
            usesLocalRuntime: false,
            isLiteBuild: true,
        });

        const fullWin = makeWin('LukerIOS', {
            getEndpoint: jest.fn(() => ({
                baseUrl: 'http://localhost:8000',
                usesLocalRuntime: true,
            })),
        });
        await expect(readNativeEndpointInfo(fullWin)).resolves.toEqual({
            baseUrl: 'http://localhost:8000',
            usesLocalRuntime: true,
            isLiteBuild: false,
        });

        await expect(readNativeEndpointInfo({})).resolves.toBeNull();
        await expect(readNativeEndpointInfo(makeWin('LukerDesktop', { getEndpoint: jest.fn() }))).resolves.toBeNull();
    });

    it('places the compact Server Address button inside UI Theme in public/index.html with no caption text', () => {
        const html = fs.readFileSync(path.resolve(process.cwd(), '../public/index.html'), 'utf8');
        const parser = new DOMParser();
        const realDoc = parser.parseFromString(html, 'text/html');
        const row = realDoc.querySelector('#UI-Theme-Block [name="themeToggles"] #luker_endpoint_settings_row');
        const btn = row?.querySelector('#luker_endpoint_settings_button');

        expect(row).not.toBeNull();
        expect(row.style.display).toBe('none');
        expect(btn).not.toBeNull();
        expect(btn.querySelector('[data-i18n="Server Address"]')?.textContent.trim()).toBe('Server Address');
        expect(row.children).toHaveLength(1);
    });
});
