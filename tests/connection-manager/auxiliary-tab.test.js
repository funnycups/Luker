/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach, afterAll } from '@jest/globals';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';

Object.assign(globalThis, { TextEncoder, TextDecoder });
globalThis.CSS ??= { supports: () => false, escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
    };
}
if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function () {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
}
if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
}

const require = createRequire(import.meta.url);
jest.unstable_mockModule('fflate', () => require('fflate'));

const EXTRA_SCRIPT_EXPORTS = [
    'completeOnboardingPrompt',
    'handleBeforeUnload',
    'isChatTransitionInProgress',
    'isRunningInLukerAndroidApp',
    'isRunningInLukerHarmonyApp',
    'listPresetDocuments',
    'maybeApplyCharacterBoundPreset',
    'readPresetDocument',
    'registerStartupOnboardingPrompt',
    'shouldWarnBeforeUnload',
    'syncAfterBatchLorebooksMutated',
    'wasFirstRunAtBoot',
    'whenFirstRunOnboardingDone',
];

const PUBLIC_ROOT = new URL('../../public/', import.meta.url);
const originalXhr = globalThis.XMLHttpRequest;

class LocalStaticXhr {
    constructor() {
        this.status = 0;
        this.statusText = '';
        this.responseText = '';
        this.onload = null;
        this.onerror = null;
        this._url = '';
    }

    open(_method, url) {
        this._url = String(url || '');
    }

    send() {
        const cleanPath = this._url.split('?')[0].replace(/^\/+/, '');
        readFile(new URL(cleanPath, PUBLIC_ROOT), 'utf8').then(
            (content) => {
                this.status = 200;
                this.statusText = 'OK';
                this.responseText = content;
                this.onload?.();
            },
            (err) => {
                this.status = 404;
                this.statusText = String(err?.message || 'Not Found');
                this.onerror?.();
            },
        );
    }
}
globalThis.XMLHttpRequest = LocalStaticXhr;

class JQuerySelection {
    constructor(elements) {
        this._elements = elements;
        this.length = elements.length;
        for (let i = 0; i < elements.length; i++) {
            this[i] = elements[i];
        }
    }

    on(evt, selectorOrCb, maybeCb) {
        const cb = typeof selectorOrCb === 'function' ? selectorOrCb : maybeCb;
        const delegateSelector = typeof selectorOrCb === 'string' ? selectorOrCb : null;
        if (typeof cb !== 'function') return this;
        const eventNames = String(evt).split(/\s+/).map(s => s.split('.')[0]).filter(Boolean);
        for (const el of this._elements) {
            if (!el?.addEventListener) continue;
            for (const eventName of eventNames) {
                el.addEventListener(eventName, (event) => {
                    if (!delegateSelector) {
                        cb.call(el, event);
                        return;
                    }
                    const matched = event.target?.closest?.(delegateSelector);
                    if (matched && (el === document || el.contains(matched))) {
                        cb.call(matched, event);
                    }
                });
            }
        }
        return this;
    }

    off() { return this; }

    val(v) {
        if (v === undefined) return this._elements[0]?.value;
        for (const el of this._elements) el.value = v;
        return this;
    }

    data(key) {
        const el = this._elements[0];
        if (!el?.dataset) return undefined;
        const camelKey = String(key || '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        return el.dataset[camelKey];
    }

    attr(name, value) {
        if (arguments.length === 1) return this._elements[0]?.getAttribute?.(name);
        for (const el of this._elements) el?.setAttribute?.(name, String(value));
        return this;
    }

    prop(name, value) {
        if (arguments.length === 1) return this._elements[0]?.[name];
        for (const el of this._elements) if (el) el[name] = value;
        return this;
    }

    addClass(...cls) { for (const el of this._elements) el?.classList?.add(...cls); return this; }
    removeClass(...cls) { for (const el of this._elements) el?.classList?.remove(...cls); return this; }
    toggleClass(cls, force) { for (const el of this._elements) el?.classList?.toggle(cls, force); return this; }
    hasClass(cls) { return Boolean(this._elements[0]?.classList?.contains(cls)); }
    toggle() { return this; }
    show() { return this; }
    hide() { return this; }
    empty() { for (const el of this._elements) if (el) el.innerHTML = ''; return this; }

    append(child) {
        const parent = this._elements[0];
        if (!parent) return this;
        if (child instanceof JQuerySelection) {
            for (const item of child._elements) {
                if (item instanceof Node) parent.appendChild(item);
            }
        } else if (child instanceof Node) {
            parent.appendChild(child);
        } else if (typeof child === 'string') {
            parent.insertAdjacentHTML('beforeend', child);
        }
        return this;
    }

    each(cb) {
        this._elements.forEach((el, idx) => cb.call(el, idx, el));
        return this;
    }

    find(selector) {
        const found = [];
        for (const el of this._elements) {
            if (el?.querySelectorAll) {
                found.push(...el.querySelectorAll(selector));
            }
        }
        return new JQuerySelection(found);
    }

    filter(fn) {
        if (typeof fn !== 'function') return this;
        return new JQuerySelection(this._elements.filter((el, idx) => Boolean(fn.call(el, idx, el))));
    }

    map(fn) {
        const mapped = this._elements.map((el, idx) => fn.call(el, idx, el));
        return {
            toArray: () => mapped,
            get: () => mapped,
        };
    }

    toArray() { return [...this._elements]; }
    get(idx) { return idx === undefined ? [...this._elements] : this._elements[idx]; }
    first() { return new JQuerySelection(this._elements.length ? [this._elements[0]] : []); }
    last() { return new JQuerySelection(this._elements.length ? [this._elements[this._elements.length - 1]] : []); }
    trigger() { return this; }
}

function makeJQueryWrapper(target) {
    if (typeof target === 'function') {
        return undefined;
    }
    if (target instanceof JQuerySelection) {
        return target;
    }
    if (typeof target === 'string') {
        if (target.trim().startsWith('<')) {
            const tpl = document.createElement('template');
            tpl.innerHTML = target.trim();
            const root = tpl.content.firstElementChild || document.createElement('div');
            return new JQuerySelection([root]);
        }
        return new JQuerySelection(Array.from(document.querySelectorAll(target)));
    }
    return new JQuerySelection(target ? [target] : []);
}
Object.setPrototypeOf(makeJQueryWrapper.prototype, JQuerySelection.prototype);
makeJQueryWrapper.prototype = JQuerySelection.prototype;
makeJQueryWrapper.escapeSelector = (value) => String(value ?? '');

globalThis.$ = makeJQueryWrapper;
globalThis.jQuery = makeJQueryWrapper;
globalThis.toastr = {
    success: jest.fn(),
    error: jest.fn(),
    warning: jest.fn(),
    info: jest.fn(),
};

const eventListeners = new Map();
const emittedEvents = [];
let saveSettingsResult = { ok: true };
const saveSettings = jest.fn(async () => saveSettingsResult);
const saveSettingsDebounced = jest.fn();

jest.unstable_mockModule('../../public/script.js', () => ({
    ...Object.fromEntries([...SCRIPT_EXPORT_NAMES, ...EXTRA_SCRIPT_EXPORTS].map((name) => [name, () => {}])),
    EXTENSIONS_CLIENT_VERSION: 'SillyTavern:1.12.0',
    animation_duration: 0,
    characters: [],
    chat: [],
    chat_metadata: {},
    activateSendButtons: jest.fn(),
    CONNECT_API_MAP: { openai: { selected: 'openai' } },
    deactivateSendButtons: jest.fn(),
    event_types: {
        APP_READY: 'app_ready',
        SETTINGS_UPDATED: 'settings_updated',
        OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
        PRESET_CHANGED: 'preset_changed',
        PRESET_DELETED: 'preset_deleted',
        PRESET_RENAMED: 'preset_renamed',
        PRESET_GROUPS_CHANGED: 'preset_groups_changed',
        CONNECTION_PROFILE_LOADED: 'connection_profile_loaded',
        CONNECTION_PROFILE_CREATED: 'connection_profile_created',
        CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
        CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
        CHATCOMPLETION_SOURCE_CHANGED: 'chatcompletion_source_changed',
        MAIN_API_CHANGED: 'main_api_changed',
    },
    eventSource: {
        on: jest.fn((evt, cb) => {
            if (!eventListeners.has(evt)) eventListeners.set(evt, []);
            eventListeners.get(evt).push(cb);
        }),
        off: jest.fn(),
        once: jest.fn(),
        makeFirst: jest.fn(),
        emit: jest.fn(async (evt, ...args) => {
            emittedEvents.push([evt, ...args]);
            for (const cb of eventListeners.get(evt) || []) {
                await cb(...args);
            }
        }),
    },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
    extension_prompts: {},
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
    main_api: 'openai',
    max_context: 4096,
    online_status: 'connected',
    saveSettings,
    saveSettingsDebounced,
}));

const trackedIntervals = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
    const handle = realSetInterval(...args);
    trackedIntervals.push(handle);
    return handle;
};

await import('../../public/scripts/RossAscends-mods.js');
const { extension_settings, getExtensionApi, registerExtensionApi } = await import('../../public/scripts/extensions.js');
const { power_user } = await import('../../public/scripts/power-user.js');
const { initPresetManager } = await import('../../public/scripts/preset-manager.js');
const { SlashCommandParser } = await import('../../public/scripts/slash-commands/SlashCommandParser.js');
const { init } = await import('../../public/scripts/extensions/connection-manager/index.js');

globalThis.setInterval = realSetInterval;
for (const handle of trackedIntervals) {
    handle?.unref?.();
    clearInterval(handle);
}

afterAll(() => {
    globalThis.XMLHttpRequest = originalXhr;
});

const POPUP_TEMPLATE_HTML = `
    <template id="popup_template" popup-button-save="Save" popup-button-yes="Yes" popup-button-no="No" popup-button-cancel="Cancel" popup-button-import="Import" popup-button-crop="Crop">
        <dialog class="popup">
            <div class="popup-body">
                <div class="popup-content"><h3 class="popup-header">text</h3></div>
                <div class="popup-crop-wrap"><img class="popup-crop-image" src=""></div>
                <textarea class="popup-input text_pole result-control auto-select" rows="1" data-result="1" data-result-event="submit"></textarea>
                <div class="popup-inputs"></div>
                <div class="popup-controls">
                    <div class="popup-button-ok menu_button result-control" data-result="1">OK</div>
                    <div class="popup-button-cancel menu_button result-control" data-result="0">Cancel</div>
                </div>
            </div>
            <div class="popup-button-close right_menu_button" data-result="0"></div>
        </dialog>
    </template>
`;

function renderPresetSelectOptions(names) {
    const select = document.getElementById('settings_preset_openai');
    select.innerHTML = names.map((name, idx) => `<option value="${idx}">${name}</option>`).join('');
}

async function waitForOpenPopupDialog() {
    for (let i = 0; i < 30; i++) {
        const dlg = document.querySelector('dialog.popup[open]');
        if (dlg) return dlg;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('Timed out waiting for dialog.popup[open]');
}

async function confirmOpenPopupDialog(dlg) {
    dlg.querySelector('.popup-button-ok').click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    dlg.dispatchEvent(new Event('animationend'));
    for (let i = 0; i < 30; i++) {
        if (!dlg.isConnected) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

function getTriggerLabel(selectEl) {
    const wrapper = selectEl?.closest('.luker-select');
    return wrapper?.querySelector('.luker-select-trigger-label, .luker-select-trigger')?.textContent?.trim() || '';
}

async function emitEvent(evt, ...args) {
    for (const cb of eventListeners.get(evt) || []) {
        await cb(...args);
    }
}

describe('Connection Manager Auxiliary tab', () => {
    let workbenchApiMock;
    let presetNames;

    beforeEach(async () => {
        presetNames = ['Roleplay Base', 'Minimal Tool'];
        power_user.preset_groups = {
            openai: [
                { id: 'grp-work', name: 'Utility', parentId: null, presets: ['Minimal Tool'] },
            ],
        };
        document.body.innerHTML = `
            ${POPUP_TEMPLATE_HTML}
            <select id="settings_preset_openai" data-preset-manager-for="openai"></select>
            <div id="rm_api_block"></div>
        `;
        renderPresetSelectOptions(presetNames);
        eventListeners.clear();
        emittedEvents.length = 0;
        saveSettingsResult = { ok: true };

        workbenchApiMock = { apiVersion: 1, notify: jest.fn() };
        registerExtensionApi('workbench', workbenchApiMock);

        extension_settings.connectionManager = {
            profiles: [
                { id: 'p-main', name: 'Main GPT', mode: 'cc', api: 'openai', model: 'gpt-4o' },
                { id: 'p-helper', name: 'Helper DeepSeek', mode: 'cc', api: 'deepseek', model: 'deepseek-chat' },
                { id: 'p-tc', name: 'Text Completion One', mode: 'tc', api: 'kobold' },
                { id: 'p-embed', name: 'Embed One', mode: 'embed', source: 'openai', model: 'text-embedding-3-small' },
            ],
            selectedProfile: 'p-main',
            auxiliaryProfile: '',
            auxiliaryPreset: '',
        };
        saveSettings.mockClear();
        saveSettingsDebounced.mockClear();
        for (const key of Object.keys(SlashCommandParser.commands)) {
            delete SlashCommandParser.commands[key];
        }

        await initPresetManager();
        await init();
    });

    test('switching to data-mode="auxiliary" displays auxiliary panel and hides other panels and chat API siblings', () => {
        const rmApiBlock = document.getElementById('rm_api_block');
        const auxTab = rmApiBlock.querySelector('.connection_profile_mode_tab[data-mode="auxiliary"]');
        const chatPanel = rmApiBlock.querySelector('.connection_profile_tab_panel[data-mode="chat"]');
        const embedPanel = rmApiBlock.querySelector('.connection_profile_tab_panel[data-mode="embed"]');
        const rerankPanel = rmApiBlock.querySelector('.connection_profile_tab_panel[data-mode="rerank"]');
        const auxPanel = rmApiBlock.querySelector('.connection_profile_tab_panel[data-mode="auxiliary"]');

        expect(auxTab).not.toBeNull();
        expect(auxPanel).not.toBeNull();
        expect(auxPanel.hasAttribute('hidden')).toBe(true);

        auxTab.click();

        expect(auxTab.classList.contains('active')).toBe(true);
        expect(auxPanel.hasAttribute('hidden')).toBe(false);
        expect(chatPanel.hasAttribute('hidden')).toBe(true);
        expect(embedPanel.hasAttribute('hidden')).toBe(true);
        expect(rerankPanel.hasAttribute('hidden')).toBe(true);
        expect(rmApiBlock.classList.contains('hide-chat-api')).toBe(true);
    });

    test('selecting auxiliary profile and preset persists settings and notifies Workbench', () => {
        saveSettingsDebounced.mockClear();
        workbenchApiMock.notify.mockClear();

        const profileSelect = document.getElementById('connection_auxiliary_profile');
        const presetSelect = document.getElementById('connection_auxiliary_preset');

        expect(profileSelect).toBeInstanceOf(HTMLSelectElement);
        expect(presetSelect).toBeInstanceOf(HTMLSelectElement);

        const profileValues = Array.from(profileSelect.options, (opt) => opt.value);
        expect(profileValues).toEqual(['', 'Helper DeepSeek', 'Main GPT']);
        expect(profileValues).not.toContain('Text Completion One');
        expect(profileSelect.options[0].textContent).toBe('Follow current main chat model');

        const presetValues = Array.from(presetSelect.options, (opt) => opt.value);
        expect(presetValues).toContain('');
        expect(presetValues).toContain('luker:builtin:plugin-only');
        expect(presetValues).toContain('luker:builtin:agent-director');
        expect(presetValues).toContain('Minimal Tool');
        expect(presetValues).toContain('Roleplay Base');

        profileSelect.value = 'Helper DeepSeek';
        profileSelect.dispatchEvent(new Event('change', { bubbles: true }));

        expect(extension_settings.connectionManager.auxiliaryProfile).toBe('Helper DeepSeek');
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(1);
        expect(workbenchApiMock.notify).toHaveBeenCalledTimes(1);

        presetSelect.value = 'Minimal Tool';
        presetSelect.dispatchEvent(new Event('change', { bubbles: true }));

        expect(extension_settings.connectionManager.auxiliaryPreset).toBe('Minimal Tool');
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(2);
        expect(workbenchApiMock.notify).toHaveBeenCalledTimes(2);
    });

    test('renaming or deleting the assigned auxiliary profile updates or clears #connection_auxiliary_profile cleanly', async () => {
        const rmApiBlock = document.getElementById('rm_api_block');
        const auxTab = rmApiBlock.querySelector('.connection_profile_mode_tab[data-mode="auxiliary"]');
        const chatTab = rmApiBlock.querySelector('.connection_profile_mode_tab[data-mode="chat"]');
        const profileSelect = document.getElementById('connection_auxiliary_profile');
        extension_settings.connectionManager.selectedProfile = 'p-helper';
        extension_settings.connectionManager.auxiliaryProfile = 'Helper DeepSeek';
        await emitEvent('settings_updated');

        // Deferred while auxiliary tab is hidden; switching to the tab flushes immediately
        auxTab.click();
        expect(profileSelect.value).toBe('Helper DeepSeek');
        expect(getTriggerLabel(profileSelect)).toContain('Helper DeepSeek');

        // Rename through the real Connection Manager rename popup from the chat tab
        chatTab.click();
        document.getElementById('edit_connection_profile').click();
        const renameDialog = await waitForOpenPopupDialog();
        const popupInput = renameDialog.querySelector('.popup-input');
        popupInput.value = 'Helper Renamed';
        await confirmOpenPopupDialog(renameDialog);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(extension_settings.connectionManager.auxiliaryProfile).toBe('Helper Renamed');
        auxTab.click();
        expect(profileSelect.value).toBe('Helper Renamed');
        expect(getTriggerLabel(profileSelect)).toContain('Helper Renamed');

        // Delete through the real Connection Manager delete confirm popup:
        // auxiliaryProfile preserves the deleted name so the UI shows "(missing)" and consumers fail fast.
        chatTab.click();
        document.getElementById('delete_connection_profile').click();
        const deleteDialog = await waitForOpenPopupDialog();
        await confirmOpenPopupDialog(deleteDialog);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(extension_settings.connectionManager.auxiliaryProfile).toBe('Helper Renamed');
        auxTab.click();
        expect(profileSelect.value).toBe('Helper Renamed');
        expect(getTriggerLabel(profileSelect)).toBe('Helper Renamed (missing)');
    });

    test('updating auxiliary config via workbench-api refreshes the native Auxiliary tab bidirectionally', async () => {
        const profileSelect = document.getElementById('connection_auxiliary_profile');
        const presetSelect = document.getElementById('connection_auxiliary_preset');
        const registeredExtensionApi = getExtensionApi('connection-manager');

        const res = await registeredExtensionApi.setAuxiliaryConfig({
            profileName: 'Helper DeepSeek',
            presetName: 'Minimal Tool',
        });

        expect(res).toEqual({ ok: true });
        expect(profileSelect.value).toBe('Helper DeepSeek');
        expect(getTriggerLabel(profileSelect)).toContain('Helper DeepSeek');
        expect(presetSelect.value).toBe('Minimal Tool');
        expect(getTriggerLabel(presetSelect)).toBe('Minimal Tool');

        // Works identically when Workbench is disabled
        registerExtensionApi('workbench', undefined);
        const res2 = await registeredExtensionApi.setAuxiliaryConfig({
            profileName: '',
            presetName: 'luker:builtin:agent-director',
        });

        expect(res2).toEqual({ ok: true });
        expect(profileSelect.value).toBe('');
        expect(getTriggerLabel(profileSelect)).toBe('Follow current main chat model');
        expect(presetSelect.value).toBe('luker:builtin:agent-director');
        expect(getTriggerLabel(presetSelect)).toContain('agent-director');
    });

    test('shows missing placeholder when persisted auxiliaryProfile does not match any chat profile and refreshes presets on preset events', async () => {
        const rmApiBlock = document.getElementById('rm_api_block');
        const auxTab = rmApiBlock.querySelector('.connection_profile_mode_tab[data-mode="auxiliary"]');
        const profileSelect = document.getElementById('connection_auxiliary_profile');
        const presetSelect = document.getElementById('connection_auxiliary_preset');

        extension_settings.connectionManager.auxiliaryProfile = 'Ghost Profile';
        await emitEvent('settings_updated');

        // Hidden tab skips synchronous DOM rebuild until opened
        expect(profileSelect.value).toBe('');
        auxTab.click();
        expect(profileSelect.value).toBe('Ghost Profile');
        expect(getTriggerLabel(profileSelect)).toBe('Ghost Profile (missing)');

        presetNames.push('Fresh Imported');
        renderPresetSelectOptions(presetNames);
        await emitEvent('preset_groups_changed');
        const presetValues = Array.from(presetSelect.options, (opt) => opt.value);
        expect(presetValues).toContain('Fresh Imported');
    });

    test('renaming or deleting presets immediately syncs #connection_auxiliary_preset options and selected label', async () => {
        const rmApiBlock = document.getElementById('rm_api_block');
        rmApiBlock.querySelector('.connection_profile_mode_tab[data-mode="auxiliary"]').click();
        const presetSelect = document.getElementById('connection_auxiliary_preset');

        // Prepend an async listener on settings_updated (mirroring real EventEmitter async queue)
        // so fire-and-forget `void eventSource.emit(SETTINGS_UPDATED)` does not mask missing direct sync.
        const existingSettingsListeners = eventListeners.get('settings_updated') || [];
        eventListeners.set('settings_updated', [
            async () => { await new Promise((resolve) => setTimeout(resolve, 20)); },
            ...existingSettingsListeners,
        ]);

        // Select Minimal Tool, then rename it and delete it
        presetSelect.value = 'Minimal Tool';
        presetSelect.dispatchEvent(new Event('change', { bubbles: true }));
        expect(getTriggerLabel(presetSelect)).toBe('Minimal Tool');

        presetNames = ['Roleplay Base', 'Minimal Tool v2'];
        renderPresetSelectOptions(presetNames);
        await emitEvent('preset_renamed', { apiId: 'openai', oldName: 'Minimal Tool', newName: 'Minimal Tool v2' });
        expect(extension_settings.connectionManager.auxiliaryPreset).toBe('Minimal Tool v2');
        expect(presetSelect.value).toBe('Minimal Tool v2');
        expect(getTriggerLabel(presetSelect)).toBe('Minimal Tool v2');

        presetNames = ['Roleplay Base'];
        renderPresetSelectOptions(presetNames);
        await emitEvent('preset_deleted', { apiId: 'openai', name: 'Minimal Tool v2' });
        expect(extension_settings.connectionManager.auxiliaryPreset).toBe('Minimal Tool v2');
        expect(presetSelect.value).toBe('Minimal Tool v2');
        expect(getTriggerLabel(presetSelect)).toContain('Minimal Tool v2');
        expect(getTriggerLabel(presetSelect)).toMatch(/missing/i);

        await new Promise((resolve) => setTimeout(resolve, 30));
    });
});
