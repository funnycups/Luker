/**
 * @jest-environment jsdom
 */
import fs from 'node:fs';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { detectAppBridge, initAppEndpointControls } from '../public/scripts/app-endpoint-controls.js';

const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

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
    `;
    return doc;
}

function createDoc() {
    return setupDom(document.implementation.createHTMLDocument('app-endpoint-controls'));
}

function createIndexDoc() {
    return new DOMParser().parseFromString(indexHtml, 'text/html');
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

async function flushMicrotasks() {
    await Promise.resolve();
    await Promise.resolve();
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

    describe('Notifications & Runtime server address button', () => {
        it('places #luker_endpoint_settings_button inside #us_panel_notifications hidden by default', () => {
            const doc = createIndexDoc();
            const userSettingsBlock = doc.getElementById('user-settings-block');
            const notificationsPanel = doc.getElementById('us_panel_notifications');
            const button = themeEndpointButton(doc);

            expect(userSettingsBlock).not.toBeNull();
            expect(notificationsPanel).not.toBeNull();
            expect(button).not.toBeNull();
            expect(userSettingsBlock.contains(notificationsPanel)).toBe(true);
            expect(notificationsPanel.contains(button)).toBe(true);
            expect(isThemeEndpointVisible(doc)).toBe(false);
            expect(button.title.length).toBeGreaterThan(0);
            expect(button.getAttribute('data-i18n')).toBeTruthy();
        });

        for (const [name, kind] of [
            ['LukerAndroid', 'android'],
            ['LukerHarmony', 'harmony'],
            ['LukerIOS', 'ios'],
        ]) {
            it(`shows #luker_endpoint_settings_button and wires click for ${kind} when openEndpointSettings exists`, () => {
                const doc = createIndexDoc();
                const bridge = { reloadWebView: jest.fn(), openEndpointSettings: jest.fn() };
                const win = makeWin(name, bridge);

                initAppEndpointControls({ win, doc });

                expect(isThemeEndpointVisible(doc)).toBe(true);
                themeEndpointButton(doc).click();
                expect(bridge.openEndpointSettings).toHaveBeenCalledTimes(1);
            });
        }

        it('keeps #luker_endpoint_settings_button hidden in plain browsers, desktop, and mobile bridges without openEndpointSettings', () => {
            const webDoc = createIndexDoc();
            initAppEndpointControls({ win: { location: { reload: jest.fn() } }, doc: webDoc });
            expect(isThemeEndpointVisible(webDoc)).toBe(false);

            const desktopBridge = { openEndpointSettings: jest.fn() };
            const desktopDoc = createIndexDoc();
            initAppEndpointControls({ win: makeWin('LukerDesktop', desktopBridge), doc: desktopDoc });
            expect(isThemeEndpointVisible(desktopDoc)).toBe(false);
            themeEndpointButton(desktopDoc).click();
            expect(desktopBridge.openEndpointSettings).not.toHaveBeenCalled();

            const incompleteDoc = createIndexDoc();
            initAppEndpointControls({ win: makeWin('LukerIOS', { reloadWebView: jest.fn() }), doc: incompleteDoc });
            expect(isThemeEndpointVisible(incompleteDoc)).toBe(false);
        });

        for (const [label, makeGetEndpoint] of [
            ['sync object', () => () => ({ baseUrl: 'https://remote.example', usesLocalRuntime: false, isLiteBuild: true })],
            ['JSON string', () => () => JSON.stringify({ baseUrl: 'https://remote.example', usesLocalRuntime: false, isLiteBuild: true })],
            ['Promise', () => async () => ({ baseUrl: 'https://remote.example', usesLocalRuntime: false, isLiteBuild: true })],
            ['Promise resolving JSON string', () => async () => JSON.stringify({ baseUrl: 'https://remote.example', usesLocalRuntime: false, isLiteBuild: true })],
        ]) {
            it(`updates tooltip for Lite builds when getEndpoint returns a ${label}`, async () => {
                for (const name of ['LukerAndroid', 'LukerHarmony', 'LukerIOS']) {
                    const doc = createIndexDoc();
                    const button = themeEndpointButton(doc);
                    const desc = doc.getElementById('luker_endpoint_settings_desc');
                    const defaultTitle = button.title;
                    const defaultI18n = button.getAttribute('data-i18n');
                    const defaultDescText = desc.textContent;
                    const defaultDescI18n = desc.getAttribute('data-i18n');
                    const bridge = {
                        openEndpointSettings: jest.fn(),
                        getEndpoint: makeGetEndpoint(),
                    };

                    initAppEndpointControls({ win: makeWin(name, bridge), doc });
                    await flushMicrotasks();

                    expect(button.title).not.toBe(defaultTitle);
                    expect(button.title.length).toBeGreaterThan(0);
                    expect(button.title).not.toMatch(/local service|本地服务|本地服務|本機服務/i);
                    expect(button.getAttribute('data-i18n')).not.toBe(defaultI18n);

                    expect(desc.textContent).not.toBe(defaultDescText);
                    expect(desc.textContent.length).toBeGreaterThan(0);
                    expect(desc.textContent).not.toMatch(/local service|本地服务|本地服務|本機服務/i);
                    expect(desc.getAttribute('data-i18n')).not.toBe(defaultDescI18n);
                }
            });
        }

        it('preserves the default switch tooltip when isLiteBuild is false or getEndpoint is absent', async () => {
            const fullDoc = createIndexDoc();
            const fullBtn = themeEndpointButton(fullDoc);
            const fullDesc = fullDoc.getElementById('luker_endpoint_settings_desc');
            const defaultTitle = fullBtn.title;
            const defaultI18n = fullBtn.getAttribute('data-i18n');
            const defaultDescText = fullDesc.textContent;
            const defaultDescI18n = fullDesc.getAttribute('data-i18n');

            initAppEndpointControls({
                win: makeWin('LukerIOS', {
                    openEndpointSettings: jest.fn(),
                    getEndpoint: async () => ({ baseUrl: 'http://127.0.0.1:8000', usesLocalRuntime: true, isLiteBuild: false }),
                }),
                doc: fullDoc,
            });
            await flushMicrotasks();

            expect(fullBtn.title).toBe(defaultTitle);
            expect(fullBtn.getAttribute('data-i18n')).toBe(defaultI18n);
            expect(fullDesc.textContent).toBe(defaultDescText);
            expect(fullDesc.getAttribute('data-i18n')).toBe(defaultDescI18n);

            const legacyDoc = createIndexDoc();
            const legacyBtn = themeEndpointButton(legacyDoc);
            const legacyDesc = legacyDoc.getElementById('luker_endpoint_settings_desc');
            initAppEndpointControls({
                win: makeWin('LukerAndroid', {
                    openEndpointSettings: jest.fn(),
                }),
                doc: legacyDoc,
            });
            await flushMicrotasks();

            expect(legacyBtn.title).toBe(defaultTitle);
            expect(legacyBtn.getAttribute('data-i18n')).toBe(defaultI18n);
            expect(legacyDesc.textContent).toBe(defaultDescText);
            expect(legacyDesc.getAttribute('data-i18n')).toBe(defaultDescI18n);
        });
    });
});
