/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { EventEmitter } from '../../public/lib/eventemitter.js';
import { createExtensionRegistry } from '../util/browser-module-context.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function loadRealJQueryWithReadyQueue() {
    const jqSource = fs.readFileSync(
        path.resolve(REPO_ROOT, 'public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    const realJQuery = window.jQuery;

    const readyCallbacks = [];
    const wrappedJQuery = Object.assign(function (arg, ...rest) {
        if (typeof arg === 'function') {
            readyCallbacks.push(arg);
            return realJQuery(document);
        }
        return realJQuery(arg, ...rest);
    }, realJQuery);
    wrappedJQuery.fn = realJQuery.fn;
    wrappedJQuery.prototype = realJQuery.prototype;

    globalThis.jQuery = wrappedJQuery;
    globalThis.$ = wrappedJQuery;
    window.jQuery = wrappedJQuery;
    window.$ = wrappedJQuery;

    return { readyCallbacks };
}

const { readyCallbacks } = loadRealJQueryWithReadyQueue();
globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));

const extensionSettings = {};
const saveSettingsDebouncedMock = jest.fn();
const extensionRegistry = createExtensionRegistry();

const eventTypes = Object.freeze({
    CHAT_CHANGED: 'chat_id_changed',
    GENERATION_CONTEXT_READY: 'generation_context_ready',
    GENERATION_BEFORE_WORLD_INFO_SCAN: 'generation_before_world_info_scan',
    GENERATION_AFTER_WORLD_INFO_SCAN: 'generation_after_world_info_scan',
    GENERATION_WORLD_INFO_FINALIZED: 'generation_world_info_finalized',
    GENERATION_BEFORE_API_REQUEST: 'generation_before_api_request',
    USER_MESSAGE_RENDERED: 'user_message_rendered',
    CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    MESSAGE_SENT: 'message_sent',
    MESSAGE_RECEIVED: 'message_received',
    MESSAGE_EDITED: 'message_edited',
    MESSAGE_UPDATED: 'message_updated',
    MESSAGE_DELETED: 'message_deleted',
    MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_SWIPE_DELETED: 'message_swipe_deleted',
});

let currentEventSource = new EventEmitter();

jest.unstable_mockModule('../../public/script.js', () => ({
    saveSettingsDebounced: saveSettingsDebouncedMock,
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: extensionSettings,
    getContext: () => ({
        eventSource: currentEventSource,
        eventTypes,
        registerExtensionApi: extensionRegistry.registerExtensionApi,
        getExtensionApi: extensionRegistry.getExtensionApi,
    }),
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    addLocaleData: () => {},
    translate: (text) => String(text ?? ''),
}));

let hookOrderBootFn;

function getRenderedPlugins(eventName) {
    return Array.from(
        document.querySelectorAll(`.luker_hook_order_row[data-event-name="${eventName}"]`),
    ).map((el) => el.getAttribute('data-plugin-id'));
}

function clickPluginAction(eventName, pluginId, action) {
    const row = document.querySelector(
        `.luker_hook_order_row[data-event-name="${eventName}"][data-plugin-id="${pluginId}"]`,
    );
    if (!row) {
        throw new Error(`Row not found for ${eventName} / ${pluginId}`);
    }
    const button = row.querySelector(`[data-luker-action="${action}"]`);
    if (!button) {
        throw new Error(`Action button ${action} not found for ${eventName} / ${pluginId}`);
    }
    window.jQuery(button).trigger('click');
}

function clickRefresh() {
    const button = document.querySelector('#hook_order_settings [data-luker-action="refresh"]');
    if (!button) {
        throw new Error('Refresh button not found');
    }
    window.jQuery(button).trigger('click');
}

function registerTrackedListener(emitter, eventName, pluginId, calls) {
    emitter.on(eventName, () => {
        calls.push(pluginId);
    }, { pluginId });
}

beforeAll(async () => {
    const beforeCount = readyCallbacks.length;
    await import('../../public/scripts/extensions/hook-order/index.js');
    hookOrderBootFn = readyCallbacks[beforeCount];
});

beforeEach(() => {
    currentEventSource = new EventEmitter();
    globalThis.__stEventListenerOrderConfig = {};
    saveSettingsDebouncedMock.mockClear();
    for (const key of Object.keys(extensionSettings)) {
        delete extensionSettings[key];
    }
    extensionSettings.hook_order = {
        orderByEvent: {},
        migratedFromAutoDiscover: true,
    };
    document.head.innerHTML = '';
    document.body.innerHTML = '<div id="extensions_settings2"></div>';
});

afterEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
});

describe('hook-order movePlugin with newly discovered listeners', () => {
    test('moves a newly detected extension up after a custom order was already saved', async () => {
        const calls = [];
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-a', calls);
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-b', calls);
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-c', calls);

        hookOrderBootFn();
        expect(getRenderedPlugins(eventTypes.MESSAGE_SWIPED)).toEqual(['ext-a', 'ext-b', 'ext-c']);

        // Save initial custom order: [ext-b, ext-a, ext-c]
        clickPluginAction(eventTypes.MESSAGE_SWIPED, 'ext-b', 'move-up');
        expect(extensionSettings.hook_order.orderByEvent[eventTypes.MESSAGE_SWIPED].pluginOrder)
            .toEqual(['ext-b', 'ext-a', 'ext-c']);

        // A new extension registers on the same hook later.
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-d', calls);
        clickRefresh();
        expect(getRenderedPlugins(eventTypes.MESSAGE_SWIPED)).toEqual(['ext-b', 'ext-a', 'ext-c', 'ext-d']);

        // Move the newly detected extension up past ext-c.
        saveSettingsDebouncedMock.mockClear();
        clickPluginAction(eventTypes.MESSAGE_SWIPED, 'ext-d', 'move-up');

        expect(getRenderedPlugins(eventTypes.MESSAGE_SWIPED)).toEqual(['ext-b', 'ext-a', 'ext-d', 'ext-c']);
        expect(extensionSettings.hook_order.orderByEvent[eventTypes.MESSAGE_SWIPED].pluginOrder)
            .toEqual(['ext-b', 'ext-a', 'ext-d', 'ext-c']);
        expect(saveSettingsDebouncedMock).toHaveBeenCalledTimes(1);

        calls.length = 0;
        await currentEventSource.emit(eventTypes.MESSAGE_SWIPED);
        expect(calls).toEqual(['ext-b', 'ext-a', 'ext-d', 'ext-c']);
    });

    test('moves the last previously saved extension down past a newly detected extension', async () => {
        const calls = [];
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-a', calls);
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-b', calls);
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-c', calls);
        extensionSettings.hook_order.orderByEvent[eventTypes.MESSAGE_SWIPED] = {
            pluginOrder: ['ext-a', 'ext-b', 'ext-c'],
        };

        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-d', calls);
        hookOrderBootFn();
        expect(getRenderedPlugins(eventTypes.MESSAGE_SWIPED)).toEqual(['ext-a', 'ext-b', 'ext-c', 'ext-d']);

        clickPluginAction(eventTypes.MESSAGE_SWIPED, 'ext-c', 'move-down');

        expect(getRenderedPlugins(eventTypes.MESSAGE_SWIPED)).toEqual(['ext-a', 'ext-b', 'ext-d', 'ext-c']);
        expect(extensionSettings.hook_order.orderByEvent[eventTypes.MESSAGE_SWIPED].pluginOrder)
            .toEqual(['ext-a', 'ext-b', 'ext-d', 'ext-c']);

        calls.length = 0;
        await currentEventSource.emit(eventTypes.MESSAGE_SWIPED);
        expect(calls).toEqual(['ext-a', 'ext-b', 'ext-d', 'ext-c']);
    });

    test('moves a newly detected extension down past another newly detected extension', async () => {
        const calls = [];
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-a', calls);
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-b', calls);
        extensionSettings.hook_order.orderByEvent[eventTypes.MESSAGE_SWIPED] = {
            pluginOrder: ['ext-a', 'ext-b'],
        };

        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-c', calls);
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-d', calls);
        hookOrderBootFn();
        expect(getRenderedPlugins(eventTypes.MESSAGE_SWIPED)).toEqual(['ext-a', 'ext-b', 'ext-c', 'ext-d']);

        clickPluginAction(eventTypes.MESSAGE_SWIPED, 'ext-c', 'move-down');

        expect(getRenderedPlugins(eventTypes.MESSAGE_SWIPED)).toEqual(['ext-a', 'ext-b', 'ext-d', 'ext-c']);
        expect(extensionSettings.hook_order.orderByEvent[eventTypes.MESSAGE_SWIPED].pluginOrder)
            .toEqual(['ext-a', 'ext-b', 'ext-d', 'ext-c']);

        calls.length = 0;
        await currentEventSource.emit(eventTypes.MESSAGE_SWIPED);
        expect(calls).toEqual(['ext-a', 'ext-b', 'ext-d', 'ext-c']);
    });

    test('preserves saved entries for currently unloaded extensions when reordering with new ones', () => {
        const calls = [];
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-a', calls);
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-b', calls);
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SWIPED, 'ext-d', calls);
        extensionSettings.hook_order.orderByEvent[eventTypes.MESSAGE_SWIPED] = {
            pluginOrder: ['ext-a', 'ext-unloaded', 'ext-b'],
        };

        hookOrderBootFn();
        expect(getRenderedPlugins(eventTypes.MESSAGE_SWIPED))
            .toEqual(['ext-a', 'ext-unloaded', 'ext-b', 'ext-d']);

        clickPluginAction(eventTypes.MESSAGE_SWIPED, 'ext-d', 'move-up');

        expect(extensionSettings.hook_order.orderByEvent[eventTypes.MESSAGE_SWIPED].pluginOrder)
            .toEqual(['ext-a', 'ext-unloaded', 'ext-d', 'ext-b']);
    });

    test('does not persist empty custom order entry on out-of-bounds move or refresh', () => {
        const calls = [];
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SENT, 'ext-x', calls);
        registerTrackedListener(currentEventSource, eventTypes.MESSAGE_SENT, 'ext-y', calls);

        hookOrderBootFn();
        saveSettingsDebouncedMock.mockClear();

        clickRefresh();
        expect(extensionSettings.hook_order.orderByEvent[eventTypes.MESSAGE_SENT]).toBeUndefined();
        expect(saveSettingsDebouncedMock).not.toHaveBeenCalled();

        // Moving the first item up is a no-op and must not create an empty entry.
        clickPluginAction(eventTypes.MESSAGE_SENT, 'ext-x', 'move-up');
        expect(extensionSettings.hook_order.orderByEvent[eventTypes.MESSAGE_SENT]).toBeUndefined();
        expect(saveSettingsDebouncedMock).not.toHaveBeenCalled();
    });
});
