/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';

globalThis.Response ??= class Response {};

const settings = {
    disabledExtensions: [],
    connectionManager: { profiles: [] },
};
const proxies = [];
const processRequestMock = jest.fn(async () => ({ content: 'ok' }));
const eventListeners = new Map();

const eventSourceMock = {
    on(event, handler) {
        if (!eventListeners.has(event)) eventListeners.set(event, new Set());
        eventListeners.get(event).add(handler);
    },
    removeListener(event, handler) {
        eventListeners.get(event)?.delete(handler);
    },
    off(event, handler) {
        eventListeners.get(event)?.delete(handler);
    },
    async emit(event, ...args) {
        for (const fn of [...(eventListeners.get(event) || [])]) {
            await fn(...args);
        }
    },
};

const CONNECT_API_MAP = {
    openai: { selected: 'openai', source: 'openai' },
    claude: { selected: 'openai', source: 'claude' },
    custom: { selected: 'openai', source: 'custom' },
    koboldcpp: { selected: 'textgenerationwebui', type: 'koboldcpp' },
    unsupported_api: { selected: 'horde' },
};

const eventTypes = {
    CONNECTION_PROFILE_CREATED: 'connection_profile_created',
    CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
    CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
};

const oaiSettings = {
    chat_completion_source: 'custom',
    custom_url: 'https://foreign-main-custom.example/v1',
    preset_settings_openai: 'MainPreset',
    base_url: 'https://main-bleed-base.example/v1',
    reverse_proxy: 'https://main-bleed-proxy.example/v1',
    proxy_password: 'main-bleed-password',
};

jest.unstable_mockModule('../../public/script.js', () => ({
    ...Object.fromEntries(SCRIPT_EXPORT_NAMES.map((name) => [name, () => {}])),
    CONNECT_API_MAP,
    createModelIcon: () => null,
    event_types: eventTypes,
    eventSource: eventSourceMock,
    extension_prompt_types: {},
    extension_prompt_roles: {},
    getRequestHeaders: () => ({}),
    substituteParams: (v) => String(v ?? ''),
}));
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: settings,
    openThirdPartyExtensionMenu: () => {},
}));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), ''),
    translate: (text) => text,
}));
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    oai_settings: oaiSettings,
    proxies,
    isCustomConnectionTransition: () => false,
    ZAI_ENDPOINT: { COMMON: 'common' },
    POLLINATIONS_ENDPOINT: { AUTHENTICATED: 'authenticated' },
}));
jest.unstable_mockModule('../../public/scripts/preset-manager.js', () => ({
    getPresetManager: () => null,
}));
jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    SECRET_KEYS: { OPENAI: 'api_key_openai', CUSTOM: 'api_key_custom' },
    secret_state: { api_key_openai: true, api_key_custom: true },
}));
jest.unstable_mockModule('../../public/scripts/textgen-settings.js', () => ({
    textgen_types: {},
    textgenerationwebui_settings: { server_urls: {} },
}));
jest.unstable_mockModule('../../public/scripts/tokenizers.js', () => ({
    getTokenCountAsync: async () => 1,
}));
jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    createThumbnail: async (s) => s,
    isValidUrl: () => true,
}));
jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/request-throttler.js', () => ({
    acquire: async () => {},
}));

function getJqHandlerSet(el, evt) {
    if (!el.__jqHandlers) {
        el.__jqHandlers = new Map();
    }
    if (!el.__jqHandlers.has(evt)) {
        el.__jqHandlers.set(evt, new Set());
    }
    return el.__jqHandlers.get(evt);
}

function makeJqueryWrapper(selector) {
    const el = typeof selector === 'string' ? document.querySelector(selector) : selector;
    if (!el) return { length: 0 };
    return {
        0: el,
        length: 1,
        empty() {
            el.innerHTML = '';
            return this;
        },
        append(child) {
            el.appendChild(child);
            return this;
        },
        val(next) {
            if (arguments.length === 0) return el.value;
            el.value = String(next ?? '');
            return this;
        },
        on(evt, fn) {
            const handlers = getJqHandlerSet(el, evt);
            handlers.add(fn);
            if (!el.__jqBridged) {
                el.__jqBridged = new Set();
            }
            if (!el.__jqBridged.has(evt)) {
                el.__jqBridged.add(evt);
                el.addEventListener(evt, (event) => {
                    for (const handler of [...getJqHandlerSet(el, evt)]) {
                        handler.call(el, event);
                    }
                });
            }
            return this;
        },
        off(evt, fn) {
            const handlers = el.__jqHandlers?.get(evt);
            if (!handlers) return this;
            if (typeof fn === 'function') {
                handlers.delete(fn);
            } else {
                handlers.clear();
            }
            return this;
        },
        trigger(evt) {
            const handlers = el.__jqHandlers?.get(evt);
            if (handlers) {
                const event = { type: evt, target: el, currentTarget: el };
                for (const handler of [...handlers]) {
                    handler.call(el, event);
                }
            }
            return this;
        },
    };
}

const { settingsForCustomRequest } = await import('../../public/scripts/custom-providers.js');
const { ConnectionManagerRequestService } = await import('../../public/scripts/extensions/shared.js');

describe('ConnectionManagerRequestService isolation, errors, and dropdown lifecycle', () => {
    beforeEach(() => {
        processRequestMock.mockReset();
        processRequestMock.mockResolvedValue({ content: 'ok' });
        settings.disabledExtensions = [];
        settings.connectionManager.profiles = [];
        proxies.splice(0, proxies.length);
        eventListeners.clear();
        document.body.innerHTML = '';
        globalThis.$ = makeJqueryWrapper;
        globalThis.Luker = {
            getContext: () => ({
                CONNECT_API_MAP,
                eventSource: eventSourceMock,
                eventTypes,
                extensionSettings: settings,
                ChatCompletionService: { processRequest: processRequestMock },
            }),
        };
    });

    test('v1 custom-connection profile sets chat_completion_source, isolates main chat endpoints, and forwards additional_parameters', async () => {
        const customSnapshot = {
            version: 1,
            provider: { id: 'my-gw', label: 'My Gateway' },
            models: { mode: 'manual', suggestions: [{ id: 'gw-model-1', label: 'GW Model 1' }] },
            auth: { mode: 'none' },
            credential: { mode: 'none' },
            settings: {
                custom_url: 'https://profile-custom.example/v1',
                custom_model: 'gw-model-1',
                custom_include_body: 'top_k: 40',
                custom_exclude_body: '',
                custom_include_headers: '',
                custom_prompt_post_processing: '',
            },
        };
        settings.connectionManager.profiles = [
            {
                id: 'v1-custom',
                name: 'V1 Custom',
                mode: 'cc',
                api: 'custom',
                'custom-connection': customSnapshot,
                'additional-parameters': JSON.stringify({ include_body: 'seed: 7' }),
            },
        ];

        await ConnectionManagerRequestService.sendRequest('v1-custom', 'ping', 256, {
            stream: false,
            includePreset: false,
        });

        expect(processRequestMock).toHaveBeenCalledTimes(1);
        const [payload, options] = processRequestMock.mock.calls[0];
        expect(payload.chat_completion_source).toBe('custom');
        expect(payload.custom_url).toBe('https://profile-custom.example/v1');
        expect(payload.base_url).toBe('');
        expect(payload.reverse_proxy).toBe('');
        expect(payload.proxy_password).toBe('');
        expect(payload.additional_parameters).toEqual({ include_body: 'seed: 7' });
        expect(() => settingsForCustomRequest(oaiSettings, options.customConnection, payload)).not.toThrow();
    });

    test('malformed additional-parameters JSON throws an actionable error instead of silently dropping parameters', async () => {
        settings.connectionManager.profiles = [
            {
                id: 'bad-json',
                name: 'Broken Params',
                mode: 'cc',
                api: 'claude',
                model: 'claude-sonnet-4-5',
                'additional-parameters': '{broken_json',
            },
        ];

        await expect(ConnectionManagerRequestService.sendRequest('bad-json', 'ping', 128, {
            includePreset: false,
        })).rejects.toThrow(/Invalid JSON in connection profile.*additional-parameters/i);
        expect(processRequestMock).not.toHaveBeenCalled();
    });

    test('non-custom profile failures preserve the underlying error message', async () => {
        settings.connectionManager.profiles = [
            {
                id: 'claude-1',
                name: 'Claude Main',
                mode: 'cc',
                api: 'claude',
                model: 'claude-sonnet-4-5',
            },
        ];
        processRequestMock.mockRejectedValueOnce(new Error('Upstream quota exceeded for project'));

        await expect(ConnectionManagerRequestService.sendRequest('claude-1', 'ping', 128, {
            includePreset: false,
        })).rejects.toThrow('API request failed: Upstream quota exceeded for project');
    });

    test('handleDropdown mounts newly populated optgroups, cleans old options across group moves, and deduplicates listeners on re-init', async () => {
        document.body.innerHTML = '<select id="cm-select"></select>';
        settings.connectionManager.profiles = [
            { id: 'p-cc', name: 'OpenAI A', mode: 'cc', api: 'openai', model: 'gpt-5' },
        ];

        const onCreated1 = jest.fn();
        const onCreated2 = jest.fn();
        ConnectionManagerRequestService.handleDropdown('#cm-select', 'p-cc', () => {}, onCreated1);
        // Re-initializing on the same select must detach previous eventSource listeners
        ConnectionManagerRequestService.handleDropdown('#cm-select', 'p-cc', () => {}, onCreated2);

        const selectEl = document.getElementById('cm-select');
        expect(selectEl.querySelectorAll('optgroup')).toHaveLength(1);

        // Creating the first Text Completion profile must mount its previously-empty optgroup
        const tcProfile = { id: 'p-tc', name: 'Kobold Local', mode: 'tc', api: 'koboldcpp' };
        settings.connectionManager.profiles.push(tcProfile);
        await eventSourceMock.emit(eventTypes.CONNECTION_PROFILE_CREATED, tcProfile);

        expect(onCreated1).not.toHaveBeenCalled();
        expect(onCreated2).toHaveBeenCalledTimes(1);
        expect(selectEl.querySelectorAll('optgroup')).toHaveLength(2);
        expect(selectEl.querySelector('option[value="p-tc"]')).not.toBeNull();

        // Moving p-tc from Text Completion to Chat Completion removes it from the old optgroup
        const movedProfile = { id: 'p-tc', name: 'Kobold Moved To CC', mode: 'cc', api: 'openai', model: 'gpt-5' };
        await eventSourceMock.emit(eventTypes.CONNECTION_PROFILE_UPDATED, tcProfile, movedProfile);
        expect(selectEl.querySelectorAll('option[value="p-tc"]')).toHaveLength(1);
        expect(selectEl.querySelectorAll('optgroup')).toHaveLength(1);

        // Changing p-tc to an unsupported API removes the stale option altogether
        const unsupported = { id: 'p-tc', name: 'Horde Unsupported', api: 'unsupported_api' };
        await eventSourceMock.emit(eventTypes.CONNECTION_PROFILE_UPDATED, movedProfile, unsupported);
        expect(selectEl.querySelector('option[value="p-tc"]')).toBeNull();
    });

    test('handleDropdown notifies native onChange and jQuery change listeners on active profile update, downgrade, and deletion', async () => {
        document.body.innerHTML = '<select id="cm-select"></select>';
        const initialProfile = { id: 'p-cc', name: 'OpenAI A', mode: 'cc', api: 'openai', model: 'gpt-5' };
        const secondaryProfile = { id: 'p-cc2', name: 'Claude B', mode: 'cc', api: 'claude', model: 'claude-sonnet-4-5' };
        settings.connectionManager.profiles = [initialProfile, secondaryProfile];

        const onChange = jest.fn();
        const jqChange = jest.fn();
        ConnectionManagerRequestService.handleDropdown('#cm-select', 'p-cc', onChange);
        globalThis.$('#cm-select').on('change', jqChange);

        const selectEl = document.getElementById('cm-select');
        expect(selectEl.value).toBe('p-cc');

        // 1. Selected profile updated to another supported profile
        const updatedProfile = { id: 'p-cc', name: 'OpenAI A Renamed', mode: 'cc', api: 'openai', model: 'gpt-5.1' };
        settings.connectionManager.profiles = [updatedProfile, secondaryProfile];
        await eventSourceMock.emit(eventTypes.CONNECTION_PROFILE_UPDATED, initialProfile, updatedProfile);
        expect(selectEl.value).toBe('p-cc');
        expect(onChange).toHaveBeenCalledTimes(1);
        expect(onChange).toHaveBeenLastCalledWith(updatedProfile);
        expect(jqChange).toHaveBeenCalledTimes(1);

        // 2. Selected profile updated to an unsupported API clears selection and notifies undefined
        const unsupportedProfile = { id: 'p-cc', name: 'Horde Now', api: 'unsupported_api' };
        settings.connectionManager.profiles = [unsupportedProfile, secondaryProfile];
        await eventSourceMock.emit(eventTypes.CONNECTION_PROFILE_UPDATED, updatedProfile, unsupportedProfile);
        expect(selectEl.value).toBe('');
        expect(onChange).toHaveBeenCalledTimes(2);
        expect(onChange).toHaveBeenLastCalledWith(undefined);
        expect(jqChange).toHaveBeenCalledTimes(2);

        // 3. Re-select supported profile p-cc2 and delete it -> clears selection and notifies undefined
        selectEl.value = 'p-cc2';
        settings.connectionManager.profiles = [unsupportedProfile];
        await eventSourceMock.emit(eventTypes.CONNECTION_PROFILE_DELETED, secondaryProfile);
        expect(selectEl.value).toBe('');
        expect(onChange).toHaveBeenCalledTimes(3);
        expect(onChange).toHaveBeenLastCalledWith(undefined);
        expect(jqChange).toHaveBeenCalledTimes(3);
    });
});
