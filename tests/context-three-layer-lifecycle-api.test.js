/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

import { jest, describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import { SCRIPT_EXPORT_NAMES } from './bookmarks/_mocks/script-exports.js';
import {
    buildObjectPatchOperations as realBuildObjectPatchOperations,
    buildObjectPatchOperationsAsync as realBuildObjectPatchOperationsAsync,
} from '../public/scripts/lib/object-patch-worker.js';
import { cloneAsJsonWire } from '../public/scripts/util/json-clone.js';

Object.assign(globalThis, { TextEncoder, TextDecoder });
globalThis.CSS ??= { supports: () => false, escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
const require = createRequire(import.meta.url);
jest.unstable_mockModule('fflate', () => require('fflate'));

const EXTRA_SCRIPT_EXPORTS = [
    'completeOnboardingPrompt',
    'getPerformanceWatchdog',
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

function installDomReadyJQuery() {
    function jQuery(target) {
        if (typeof target === 'function') {
            return undefined;
        }
        const wrapper = {
            length: 0,
            on() { return wrapper; },
            off() { return wrapper; },
            prop() { return wrapper; },
            val() { return ''; },
            text() { return ''; },
            attr() { return undefined; },
            data() { return undefined; },
            find() { return wrapper; },
            filter() { return wrapper; },
            first() { return wrapper; },
            empty() { return wrapper; },
            append() { return wrapper; },
            trigger() { return wrapper; },
            is() { return false; },
            toggle() { return wrapper; },
            toggleClass() { return wrapper; },
            addClass() { return wrapper; },
            removeClass() { return wrapper; },
            slideUp() { return wrapper; },
            slideDown() { return wrapper; },
            hide() { return wrapper; },
            show() { return wrapper; },
            css() { return wrapper; },
            children() { return { filter: () => ({ length: 0 }) }; },
        };
        return wrapper;
    }
    jQuery.escapeSelector = (value) => String(value ?? '');
    globalThis.$ = jQuery;
    globalThis.jQuery = jQuery;
}

installDomReadyJQuery();

const renameCharacterSpy = jest.fn(async (name, options) => ({ ok: true, name, options }));
const deleteCharacterSpy = jest.fn(async (characterKey, options) => ({ ok: true, characterKey, options }));
const renameChatSpy = jest.fn(async () => true);
const openCharacterChatSpy = jest.fn(async () => true);
const closeCurrentChatSpy = jest.fn(async () => {});
const doNewChatSpy = jest.fn(async () => {});
const getPastCharacterChatsSpy = jest.fn(async () => []);
const deleteCharacterChatByNameSpy = jest.fn(async () => {});
const saveSettingsDebouncedSpy = jest.fn();
const saveChatConditionalSpy = jest.fn(async () => {});
const eventEmitSpy = jest.fn(async () => {});
const flushPendingSettingsSaveSpy = jest.fn(async () => {});
const reconcileServerSettingsDeltaSpy = jest.fn();

const character = { avatar: 'Alice.png', name: 'Alice', data: { extensions: {} } };
const charactersArray = [character];

const invalidatePresetStateCacheSpy = jest.fn(async () => {});

jest.unstable_mockModule('../public/script.js', () => ({
    ...Object.fromEntries([...SCRIPT_EXPORT_NAMES, ...EXTRA_SCRIPT_EXPORTS].map((name) => [name, () => {}])),
    invalidatePresetStateCache: invalidatePresetStateCacheSpy,
    characters: charactersArray,
    this_chid: 0,
    animation_duration: 0,
    EXTENSIONS_CLIENT_VERSION: 'SillyTavern:1.12.0',
    ensureFullSettingsLoaded: async () => {},
    cloneAsJsonWire,
    buildObjectPatchOperations: realBuildObjectPatchOperations,
    buildObjectPatchOperationsAsync: realBuildObjectPatchOperationsAsync,
    chat: [],
    chat_metadata: {},
    CONNECT_API_MAP: {},
    create_save: {},
    event_types: { CHAT_MERGED: 'chat_merged', CHAT_SPLIT: 'chat_split' },
    eventSource: {
        on: () => {},
        off: () => {},
        emit: eventEmitSpy,
        once: () => {},
        makeFirst: () => {},
        emitAndWait: () => Promise.resolve(),
    },
    extension_prompts: {},
    extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    getCurrentChatId: () => 'chat-1',
    getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-csrf' }),
    flushPendingSettingsSave: flushPendingSettingsSaveSpy,
    reconcileServerSettingsDelta: reconcileServerSettingsDeltaSpy,
    saveChatConditional: saveChatConditionalSpy,
    saveSettingsDebounced: saveSettingsDebouncedSpy,
    renameCharacter: renameCharacterSpy,
    deleteCharacter: deleteCharacterSpy,
    renameChat: renameChatSpy,
    openCharacterChat: openCharacterChatSpy,
    closeCurrentChat: closeCurrentChatSpy,
    doNewChat: doNewChatSpy,
    getPastCharacterChats: getPastCharacterChatsSpy,
    deleteCharacterChatByName: deleteCharacterChatByNameSpy,
    main_api: 'openai',
    max_context: 4096,
    menu_type: '',
    messageFormatting: (s) => String(s ?? ''),
    name1: 'You',
    name2: 'Alice',
    online_status: 'no_connection',
    substituteParams: (s) => String(s ?? ''),
    substituteParamsExtended: (s) => String(s ?? ''),
    resolveChatStateTarget: () => ({ is_group: false, avatar_url: 'Alice.png', file_name: 'chat-1' }),
    applyIntegrityFromWritePayloadToTarget: jest.fn(),
    seedChatMetadataSnapshot: jest.fn(),
    converter: { makeHtml: (s) => String(s ?? '') },
    settingsReady: true,
    wasFirstRunAtBoot: () => false,
    registerStartupOnboardingPrompt: () => () => {},
    completeOnboardingPrompt: () => Promise.resolve({ ok: true, persisted: true }),
}));

const trackedIntervals = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
    const handle = realSetInterval(...args);
    trackedIntervals.push(handle);
    return handle;
};

await import('../public/scripts/RossAscends-mods.js');
const powerUserMod = await import('../public/scripts/power-user.js');
const worldInfoMod = await import('../public/scripts/world-info.js');
const groupChatsMod = await import('../public/scripts/group-chats.js');
const undoToastMod = await import('../public/scripts/undo-toast.js');
const lukerTabsMod = await import('../public/scripts/lib/luker-tabs.js');
const fieldHelpMod = await import('../public/scripts/lib/field-help.js');
const selectMod = await import('../public/scripts/lens-shared/select.js');
const tagInputMod = await import('../public/scripts/lens-shared/tag-input.js');
const updateFieldsMod = await import('../public/scripts/character/update-fields.js');
const { oai_settings, promptManager, setupChatCompletionPromptManager } = await import('../public/scripts/openai.js');
const { getContext, getPluginPromptOrderPreferredCharacterIds } = await import('../public/scripts/st-context.js');
globalThis.Luker = { getContext };
await import('../public/scripts/lukerContext.js');

globalThis.setInterval = realSetInterval;
for (const handle of trackedIntervals) {
    handle?.unref?.();
    clearInterval(handle);
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
    jest.clearAllMocks();
    globalThis.toastr = {
        info: jest.fn(),
        success: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
        clear: jest.fn(),
    };
});

afterEach(() => {
    globalThis.fetch = originalFetch;
});

describe('three-layer frontend lifecycle and UI API parity', () => {
    test('exposes identical Layer 1 / Layer 2 (lukerContext) / Layer 3 (getContext) references across all new surfaces', () => {
        const ctx = getContext();
        const luker = globalThis.lukerContext;

        // Presets lifecycle
        expect(typeof ctx.presets.rename).toBe('function');
        expect(typeof ctx.presets.deleteBatch).toBe('function');
        expect(typeof ctx.presets.restoreDefault).toBe('function');
        expect(luker.presets.rename).toBe(ctx.presets.rename);
        expect(luker.presets.deleteBatch).toBe(ctx.presets.deleteBatch);
        expect(luker.presets.restoreDefault).toBe(ctx.presets.restoreDefault);

        // Themes lifecycle (Layer 1 exports on power-user.js + Layer 2/3 parity)
        expect(typeof powerUserMod.renameUserTheme).toBe('function');
        expect(typeof powerUserMod.deleteUserThemes).toBe('function');
        expect(typeof powerUserMod.restoreDeletedThemes).toBe('function');
        expect(typeof ctx.themes.rename).toBe('function');
        expect(typeof ctx.themes.deleteBatch).toBe('function');
        expect(typeof ctx.themes.restore).toBe('function');
        expect(typeof luker.themes.rename).toBe('function');
        expect(typeof luker.themes.deleteBatch).toBe('function');
        expect(typeof luker.themes.restore).toBe('function');

        // Live getters for mutable core bindings on both getContext() and lukerContext
        expect(typeof Object.getOwnPropertyDescriptor(ctx, 'chat')?.get).toBe('function');
        expect(typeof Object.getOwnPropertyDescriptor(ctx, 'characters')?.get).toBe('function');
        expect(typeof Object.getOwnPropertyDescriptor(ctx, 'createCharacterData')?.get).toBe('function');
        expect(typeof Object.getOwnPropertyDescriptor(luker, 'chat')?.get).toBe('function');
        expect(typeof Object.getOwnPropertyDescriptor(luker, 'characters')?.get).toBe('function');
        expect(typeof Object.getOwnPropertyDescriptor(luker, 'createCharacterData')?.get).toBe('function');

        // Character lifecycle
        expect(typeof ctx.character.rename).toBe('function');
        expect(typeof ctx.character.delete).toBe('function');
        expect(ctx.character.updateFields).toBe(updateFieldsMod.updateCharacterFields);
        expect(typeof luker.character.rename).toBe('function');
        expect(typeof luker.character.delete).toBe('function');
        expect(luker.character.updateFields).toBe(updateFieldsMod.updateCharacterFields);

        // World Info lifecycle
        expect(ctx.deleteWorldBookWithUndo).toBe(worldInfoMod.deleteWorldInfoWithUndo);
        expect(luker.deleteWorldBookWithUndo).toBe(worldInfoMod.deleteWorldInfoWithUndo);
        expect(ctx.replaceWorldBookEntries).toBe(worldInfoMod.replaceWorldBookEntries);
        expect(luker.replaceWorldBookEntries).toBe(worldInfoMod.replaceWorldBookEntries);

        // Chats & Groups lifecycle
        expect(ctx.chats.rename).toBe(renameChatSpy);
        expect(ctx.chats.openCharacter).toBe(openCharacterChatSpy);
        expect(ctx.chats.openGroup).toBe(groupChatsMod.openGroupChat);
        expect(ctx.chats.close).toBe(closeCurrentChatSpy);
        expect(ctx.chats.createNew).toBe(doNewChatSpy);
        expect(ctx.chats.createNewGroup).toBe(groupChatsMod.createNewGroupChat);
        expect(ctx.chats.getPastCharacter).toBe(getPastCharacterChatsSpy);
        expect(ctx.chats.getPastGroup).toBe(groupChatsMod.getGroupPastChats);
        expect(ctx.chats.deleteCharacter).toBe(deleteCharacterChatByNameSpy);
        expect(ctx.chats.renameGroup).toBe(groupChatsMod.renameGroupChat);
        expect(ctx.chats.deleteGroup).toBe(groupChatsMod.deleteGroupChat);
        expect(ctx.chats.deleteGroupByName).toBe(groupChatsMod.deleteGroupChatByName);
        expect(typeof ctx.chats.branch).toBe('function');
        expect(typeof ctx.chats.convertSoloToGroup).toBe('function');
        expect(typeof ctx.chats.merge).toBe('function');
        expect(typeof ctx.chats.split).toBe('function');
        expect(luker.chats.openGroup).toBe(ctx.chats.openGroup);
        expect(luker.chats.deleteGroup).toBe(ctx.chats.deleteGroup);
        expect(typeof luker.chats.branch).toBe('function');
        expect(typeof luker.chats.merge).toBe('function');

        // Platform UI primitives (top-level + frozen ctx.ui namespace)
        expect(Object.isFrozen(ctx.ui)).toBe(true);
        expect(luker.ui).toBe(ctx.ui);
        expect(ctx.renderLukerTabs).toBe(lukerTabsMod.renderLukerTabs);
        expect(ctx.renderFieldHelpButton).toBe(fieldHelpMod.renderFieldHelpButton);
        expect(ctx.showUndoToast).toBe(undoToastMod.showUndoToast);
        expect(ctx.createLukerSelect).toBe(selectMod.createLukerSelect);
        expect(ctx.enhanceLukerSelect).toBe(selectMod.enhanceLukerSelect);
        expect(ctx.syncLukerSelect).toBe(selectMod.syncLukerSelect);
        expect(ctx.destroyLukerSelect).toBe(selectMod.destroyLukerSelect);
        expect(ctx.isLukerSelectActive).toBe(selectMod.isLukerSelectActive);
        expect(ctx.closeLukerSelectsIn).toBe(selectMod.closeLukerSelectsIn);
        expect(ctx.destroyLukerSelectsIn).toBe(selectMod.destroyLukerSelectsIn);
        expect(ctx.enhanceLukerTagInput).toBe(tagInputMod.enhanceLukerTagInput);
        expect(ctx.syncLukerTagInput).toBe(tagInputMod.syncLukerTagInput);
        expect(ctx.destroyLukerTagInput).toBe(tagInputMod.destroyLukerTagInput);

        expect(ctx.ui.renderLukerTabs).toBe(ctx.renderLukerTabs);
        expect(ctx.ui.renderFieldHelpButton).toBe(ctx.renderFieldHelpButton);
        expect(ctx.ui.showUndoToast).toBe(ctx.showUndoToast);
        expect(ctx.ui.createLukerSelect).toBe(ctx.createLukerSelect);
        expect(ctx.ui.enhanceLukerSelect).toBe(ctx.enhanceLukerSelect);
        expect(ctx.ui.syncLukerSelect).toBe(ctx.syncLukerSelect);
        expect(ctx.ui.destroyLukerSelect).toBe(ctx.destroyLukerSelect);
        expect(ctx.ui.isLukerSelectActive).toBe(ctx.isLukerSelectActive);
        expect(ctx.ui.closeLukerSelectsIn).toBe(ctx.closeLukerSelectsIn);
        expect(ctx.ui.destroyLukerSelectsIn).toBe(ctx.destroyLukerSelectsIn);
        expect(ctx.ui.enhanceLukerTagInput).toBe(ctx.enhanceLukerTagInput);
        expect(ctx.ui.syncLukerTagInput).toBe(ctx.syncLukerTagInput);
        expect(ctx.ui.destroyLukerTagInput).toBe(ctx.destroyLukerTagInput);

        expect(luker.showUndoToast).toBe(ctx.showUndoToast);
        expect(luker.createLukerSelect).toBe(ctx.createLukerSelect);
        expect(luker.enhanceLukerSelect).toBe(ctx.enhanceLukerSelect);
        expect(luker.syncLukerSelect).toBe(ctx.syncLukerSelect);
        expect(luker.destroyLukerSelect).toBe(ctx.destroyLukerSelect);
        expect(luker.isLukerSelectActive).toBe(ctx.isLukerSelectActive);
        expect(luker.closeLukerSelectsIn).toBe(ctx.closeLukerSelectsIn);
        expect(luker.destroyLukerSelectsIn).toBe(ctx.destroyLukerSelectsIn);
        expect(luker.enhanceLukerTagInput).toBe(ctx.enhanceLukerTagInput);
        expect(luker.syncLukerTagInput).toBe(ctx.syncLukerTagInput);
        expect(luker.destroyLukerTagInput).toBe(ctx.destroyLukerTagInput);

        // Task AI assignment helpers
        expect(typeof ctx.getTaskAiAssignment).toBe('function');
        expect(typeof ctx.writeTaskAiAssignment).toBe('function');
        expect(luker.getTaskAiAssignment).toBe(ctx.getTaskAiAssignment);
        expect(luker.writeTaskAiAssignment).toBe(ctx.writeTaskAiAssignment);

        // Four-kind state namespace listing & floor-state cache invalidation
        expect(typeof ctx.listGlobalStateNamespaces).toBe('function');
        expect(typeof ctx.listCharacterStateNamespaces).toBe('function');
        expect(typeof ctx.listChatStateNamespaces).toBe('function');
        expect(typeof ctx.presets.state.list).toBe('function');
        expect(typeof ctx.presets.state.invalidateCache).toBe('function');
        expect(typeof ctx.invalidatePresetStateCache).toBe('function');
        expect(typeof ctx.invalidateFloorStateCache).toBe('function');
        expect(luker.listGlobalStateNamespaces).toBe(ctx.listGlobalStateNamespaces);
        expect(luker.listCharacterStateNamespaces).toBe(ctx.listCharacterStateNamespaces);
        expect(luker.listChatStateNamespaces).toBe(ctx.listChatStateNamespaces);
        expect(luker.presets.state.list).toBe(ctx.presets.state.list);
        expect(luker.presets.state.invalidateCache).toBe(ctx.presets.state.invalidateCache);
        expect(luker.invalidatePresetStateCache).toBe(ctx.invalidatePresetStateCache);
        expect(luker.invalidateFloorStateCache).toBe(ctx.invalidateFloorStateCache);

        // Group lifecycle parity & defensive globalSelection copy
        expect(ctx.openGroupById).toBe(groupChatsMod.openGroupById);
        expect(ctx.getGroups).toBe(groupChatsMod.getGroups);
        expect(ctx.deleteGroup).toBe(groupChatsMod.deleteGroup);
        expect(ctx.editGroup).toBe(groupChatsMod.editGroup);
        expect(luker.openGroupById).toBe(groupChatsMod.openGroupById);
        expect(luker.deleteGroup).toBe(groupChatsMod.deleteGroup);

        const globalSnap = ctx.chatWorldInfo.globalSelection;
        globalSnap.push('__mutated__');
        expect(ctx.chatWorldInfo.globalSelection).not.toContain('__mutated__');

        // getPluginPromptOrderPreferredCharacterIds reads promptManager.activeCharacter.id
        const prevBodyHtml = document.body.innerHTML;
        if (!promptManager) {
            const p = 'completion_';
            const ids = [
                'main_prompt_quick_edit_textarea',
                'nsfw_prompt_quick_edit_textarea',
                'jailbreak_prompt_quick_edit_textarea',
                'openai_max_context',
                'openai_max_tokens',
                `${p}prompt_manager_popup_entry_form_save`,
                `${p}prompt_manager_popup_entry_form_reset`,
                `${p}prompt_manager_popup_entry_form_close`,
                `${p}prompt_manager_popup_close_button`,
                `${p}prompt_manager_popup`,
                `${p}prompt_manager_popup_edit`,
                `${p}prompt_manager_popup_inspect`,
                `${p}prompt_manager_popup_entry_form_name`,
                `${p}prompt_manager_popup_entry_form_role`,
                `${p}prompt_manager_popup_entry_form_prompt`,
                `${p}prompt_manager_popup_entry_form_injection_position`,
                `${p}prompt_manager_popup_entry_form_injection_depth`,
                `${p}prompt_manager_popup_depth_block`,
                `${p}prompt_manager_popup_order_block`,
                `${p}prompt_manager_depth_block`,
                `${p}prompt_manager_order_block`,
                `${p}prompt_manager_popup_entry_form_injection_order`,
                `${p}prompt_manager_popup_entry_form_injection_trigger`,
                `${p}prompt_manager_attach_block`,
                `${p}prompt_manager_popup_entry_form_attach_role`,
                `${p}prompt_manager_popup_entry_form_attach_index`,
                `${p}prompt_manager_popup_entry_form_attach_side`,
                `${p}prompt_manager_popup_entry_form_forbid_overrides`,
                `${p}prompt_manager_forbid_overrides_block`,
                `${p}prompt_manager_popup_entry_form_plugin_extra`,
                `${p}prompt_manager_popup_entry_source_block`,
                `${p}prompt_manager_popup_entry_source`,
                `${p}prompt_manager_popup_entry_form_inspect_list`,
                `${p}prompt_manager_list`,
                `${p}prompt_manager_footer`,
                `${p}prompt_manager`,
            ];
            for (const id of ids) {
                const tag = id.includes('textarea') ? 'textarea' : id === 'openai_max_context' ? 'input' : 'div';
                const el = document.createElement(tag);
                el.id = id;
                document.body.appendChild(el);
            }
        }
        const activePm = promptManager ?? setupChatCompletionPromptManager(oai_settings);
        const prevActiveChar = activePm.activeCharacter;
        activePm.activeCharacter = { id: 42 };
        try {
            expect(getPluginPromptOrderPreferredCharacterIds({ includeCharacter: true })).toEqual(['42', '100001', '100000']);
        } finally {
            activePm.activeCharacter = prevActiveChar;
            document.body.innerHTML = prevBodyHtml;
        }
    });

    test('ctx.character.rename and ctx.character.delete delegate arguments directly to core lifecycle handlers', async () => {
        const ctx = getContext();

        const renamed = await ctx.character.rename('Alice V2', { silent: true, renameChats: true });
        expect(renameCharacterSpy).toHaveBeenCalledWith('Alice V2', { silent: true, renameChats: true });
        expect(renamed).toEqual({ ok: true, name: 'Alice V2', options: { silent: true, renameChats: true } });

        const deleted = await globalThis.lukerContext.character.delete('Alice.png', { deleteChats: false, mediaPrompt: false });
        expect(deleteCharacterSpy).toHaveBeenCalledWith('Alice.png', { deleteChats: false, mediaPrompt: false });
        expect(deleted).toEqual({ ok: true, characterKey: 'Alice.png', options: { deleteChats: false, mediaPrompt: false } });

        const updateDataSpy = jest.fn(async () => {});
        const writeExtSpy = jest.fn(async () => true);
        const testChars = [{
            avatar: 'Alice.png',
            name: 'Alice',
            data: { extensions: { depth_prompt: { prompt: 'old', depth: 4, role: 'system', extra: 'keep' } } },
        }];
        await globalThis.lukerContext.character.updateFields('Alice.png', {
            description: 'Updated bio',
            tags: 'fantasy, mage',
            talkativeness: 0.75,
            depth_prompt_prompt: 'new prompt',
        }, {
            characters: testChars,
            updateCharacterData: updateDataSpy,
            writeExtensionField: writeExtSpy,
        });
        expect(updateDataSpy).toHaveBeenCalledWith(0, {
            description: 'Updated bio',
            tags: ['fantasy', 'mage'],
        }, { immediate: true });
        expect(writeExtSpy).toHaveBeenCalledWith(0, 'talkativeness', 0.75);
        expect(writeExtSpy).toHaveBeenCalledWith(0, 'depth_prompt', {
            prompt: 'new prompt',
            depth: 4,
            role: 'system',
            extra: 'keep',
        });

        // Shallow character card: must unshallow before reading prevExt so sibling depth_prompt keys survive
        const shallowCard = {
            avatar: 'Shallow.png',
            name: 'Shallow',
            shallow: true,
            data: { extensions: {} },
        };
        const shallowList = [shallowCard];
        const unshallowSpy = jest.fn(async (idx) => {
            shallowList[idx].shallow = false;
            shallowList[idx].data.extensions = {
                depth_prompt: { prompt: 'hydrated prompt', depth: 4, role: 'user' },
            };
        });
        const shallowWriteExt = jest.fn(async () => true);
        await ctx.character.updateFields('Shallow.png', {
            depth_prompt_depth: 2,
        }, {
            characters: shallowList,
            unshallowCharacter: unshallowSpy,
            updateCharacterData: jest.fn(async () => {}),
            writeExtensionField: shallowWriteExt,
        });
        expect(unshallowSpy).toHaveBeenCalledWith(0);
        expect(shallowWriteExt).toHaveBeenCalledWith(0, 'depth_prompt', {
            prompt: 'hydrated prompt',
            depth: 2,
            role: 'user',
        });
    });

    test('ctx.presets.deleteBatch and ctx.presets.restoreDefault hit the atomic preset endpoints with CSRF and idempotency headers', async () => {
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            fetchCalls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
            if (url === '/api/presets/delete-batch') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        deleted: ['Alpha', 'Beta'],
                        failed: [],
                        undoToken: 'trash-preset-1',
                        expiresAt: 123456,
                        settingsDelta: { operations: [{ op: 'replace', path: '/foo', value: 1 }] },
                    }),
                };
            }
            if (url === '/api/presets/restore-default') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        name: 'Default',
                        preset: { temperature: 0.7 },
                    }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const ctx = getContext();
        invalidatePresetStateCacheSpy.mockClear();
        const delResult = await ctx.presets.deleteBatch(
            ['Alpha', { collection: 'openai', name: 'Beta' }, 'gui'],
            { collection: 'openai', undoable: true },
        );

        expect(delResult.ok).toBe(true);
        expect(delResult.deleted).toEqual(['Alpha', 'Beta']);
        expect(delResult.undoToken).toBe('trash-preset-1');
        // Undoable ctx.presets.deleteBatch does not display an Undo Toast or emit PRESET_DELETED,
        // so it must immediately invalidate presetStateRequestCache for every deleted preset.
        expect(invalidatePresetStateCacheSpy).toHaveBeenCalledWith({ target: { apiId: 'openai', name: 'Alpha' } });
        expect(invalidatePresetStateCacheSpy).toHaveBeenCalledWith({ target: { apiId: 'openai', name: 'Beta' } });
        expect(flushPendingSettingsSaveSpy).toHaveBeenCalledTimes(1);
        expect(reconcileServerSettingsDeltaSpy).toHaveBeenCalledWith([{ op: 'replace', path: '/foo', value: 1 }]);
        expect(fetchCalls[0].url).toBe('/api/presets/delete-batch');
        expect(fetchCalls[0].body).toEqual({ apiId: 'openai', names: ['Alpha', 'Beta'], undoable: true });
        expect(fetchCalls[0].init.headers['X-CSRF-Token']).toBe('test-csrf');
        expect(fetchCalls[0].init.headers['X-Idempotency-Key']).toBeTruthy();

        const restoreResult = await globalThis.lukerContext.presets.restoreDefault(
            { collection: 'openai', name: 'Default' },
            { select: false },
        );
        expect(restoreResult).toEqual({
            ok: true,
            ref: { collection: 'openai', name: 'Default', origin: { kind: 'global' } },
            name: 'Default',
            preset: { temperature: 0.7 },
        });
        expect(fetchCalls[1].url).toBe('/api/presets/restore-default');
        expect(fetchCalls[1].body).toEqual({ apiId: 'openai', name: 'Default' });
        expect(fetchCalls[1].init.headers['X-Idempotency-Key']).toBeTruthy();

        await expect(ctx.presets.restoreDefault({ collection: 'openai', name: 'gui' })).rejects.toThrow(/GUI preset/i);
        await expect(ctx.presets.restoreDefault({
            collection: 'openai',
            name: 'CardPreset',
            origin: { kind: 'character', avatar: 'Alice.png' },
        })).rejects.toThrow(/character-bound/i);
    });

    test('ctx.themes.deleteBatch and ctx.themes.restore delegate to power-user themeLifecycle', async () => {
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            fetchCalls.push({ url, body: init.body ? JSON.parse(init.body) : null });
            if (url === '/api/themes/delete-batch') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        deleted: ['Ocean'],
                        failed: [],
                        undoToken: 'trash-theme-1',
                        expiresAt: 999999,
                        settingsDelta: { operations: [] },
                    }),
                };
            }
            if (url === '/api/trash/restore') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        restored: ['Ocean'],
                        settingsDelta: { operations: [] },
                    }),
                };
            }
            if (url === '/api/bootstrap/metadata') {
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers(),
                    text: async () => JSON.stringify({ account: 'default-user' }),
                    json: async () => ({ account: 'default-user' }),
                };
            }
            if (String(url).startsWith('/api/themes/list')) {
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers(),
                    text: async () => JSON.stringify({ themes: [] }),
                    json: async () => ({ themes: [] }),
                };
            }
            if (String(url).startsWith('/api/themes/get')) {
                const payload = { name: 'Ocean', main_text_color: '#fff' };
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers(),
                    text: async () => JSON.stringify(payload),
                    json: async () => payload,
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const result = await globalThis.lukerContext.themes.deleteBatch(['Ocean'], { undoable: true });
        expect(result.removed).toEqual(['Ocean']);
        expect(result.undoToken).toBe('trash-theme-1');

        const restored = await getContext().themes.restore('trash-theme-1', { deletedNames: ['Ocean'] });
        expect(restored).toBeDefined();
        expect(fetchCalls[0]).toEqual({ url: '/api/themes/delete-batch', body: { names: ['Ocean'], undoable: true } });
        expect(fetchCalls[1]).toEqual({ url: '/api/trash/restore', body: { tokenId: 'trash-theme-1' } });
    });

    test('ctx.presets.rename validates inputs and renames character-bound presets', async () => {
        const ctx = getContext();
        await expect(ctx.presets.rename('Alpha', '   ')).rejects.toThrow(/non-empty string/i);

        character.data.extensions = {};

        const originalWriteFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/characters/merge-attributes') {
                return { ok: true, status: 200, headers: new Headers(), json: async () => ({ ok: true }) };
            }
            if (url === '/api/presets/state/rename') {
                return { ok: true, status: 200, headers: new Headers(), json: async () => ({ ok: true }) };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });
        try {
            await ctx.character.presets.add(character, 'CardOld', { temperature: 0.8 });
            const renamed = await globalThis.lukerContext.presets.rename(
                { collection: 'openai', name: 'CardOld', origin: { kind: 'character', avatar: 'Alice.png' } },
                'CardNew',
            );
            expect(renamed).toEqual({
                ok: true,
                oldName: 'CardOld',
                newName: 'CardNew',
                ref: { collection: 'openai', name: 'CardNew', origin: { kind: 'character', avatar: 'Alice.png' } },
            });
            expect(ctx.character.presets.get(character, 'CardOld')).toBeNull();
            expect(ctx.character.presets.get(character, 'CardNew')?.preset?.temperature).toBe(0.8);
        } finally {
            globalThis.fetch = originalWriteFetch;
        }
    });

    test('ctx.chats.merge and ctx.chats.split delegate to chat-merge-split endpoints, sync in-memory group.chats, flush active source chat, and emit events', async () => {
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            fetchCalls.push({ url, body: init.body ? JSON.parse(init.body) : null });
            if (url === '/api/chats/merge') {
                return { ok: true, status: 200, json: async () => ({ ok: true, new_chat: { file_name: 'MergedChat', message_count: 4 } }) };
            }
            if (url === '/api/chats/group/split') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        new_chats: [
                            { file_name: 'Part 1', message_count: 2 },
                            { file_name: 'Part 2', message_count: 3 },
                        ],
                    }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const grp = { id: 'grp-1', chats: ['full'] };
        groupChatsMod.groups.splice(0, groupChatsMod.groups.length, grp);

        const { eventSource: realEventSource, event_types: realEventTypes } = await import('../public/scripts/events.js');
        const receivedEvents = [];
        const onMerged = (payload) => receivedEvents.push({ type: 'chat_merged', payload });
        const onSplit = (payload) => receivedEvents.push({ type: 'chat_split', payload });
        realEventSource.on(realEventTypes.CHAT_MERGED, onMerged);
        realEventSource.on(realEventTypes.CHAT_SPLIT, onSplit);

        try {
            const ctx = getContext();
            const merged = await ctx.chats.merge({
                isGroup: false,
                avatarUrl: 'Alice.png',
                segments: [{ source: 'chat-1', from: 0, to: 3 }],
                targetName: 'MergedChat',
            });
            expect(merged).toEqual({ file_name: 'MergedChat', message_count: 4 });
            expect(saveChatConditionalSpy).toHaveBeenCalledTimes(1);
            expect(receivedEvents).toContainEqual({
                type: 'chat_merged',
                payload: expect.objectContaining({
                    isGroup: false,
                    avatarUrl: 'Alice.png',
                    sources: ['chat-1'],
                    target: 'MergedChat',
                }),
            });

            const split = await globalThis.lukerContext.chats.split({
                isGroup: true,
                groupId: 'grp-1',
                sourceFileName: 'full.jsonl',
                splitPoints: [2],
                targetNames: ['Part 1', 'Part 2'],
            });
            expect(split).toEqual([
                { file_name: 'Part 1', message_count: 2 },
                { file_name: 'Part 2', message_count: 3 },
            ]);
            expect(grp.chats).toEqual(['full', 'Part 1', 'Part 2']);
            expect(receivedEvents).toContainEqual({
                type: 'chat_split',
                payload: expect.objectContaining({
                    isGroup: true,
                    groupId: 'grp-1',
                    source: 'full.jsonl',
                    targets: ['Part 1', 'Part 2'],
                }),
            });
        } finally {
            realEventSource.removeListener(realEventTypes.CHAT_MERGED, onMerged);
            realEventSource.removeListener(realEventTypes.CHAT_SPLIT, onSplit);
        }
    });

    test('ctx.replaceWorldBookEntries wipes existing entries, assigns fresh uids, and saves immediately', async () => {
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const parsed = init.body ? JSON.parse(init.body) : null;
            fetchCalls.push({ url: String(url), body: parsed });
            if (url === '/api/bootstrap/metadata') {
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers(),
                    text: async () => JSON.stringify({ account: 'default-user' }),
                    json: async () => ({ account: 'default-user' }),
                };
            }
            if (String(url).startsWith('/api/worldinfo/get')) {
                const payload = {
                    entries: {
                        99: { uid: 99, key: ['stale'], content: 'Old entry' },
                    },
                };
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers(),
                    text: async () => JSON.stringify(payload),
                    json: async () => payload,
                };
            }
            if (url === '/api/worldinfo/edit' || url === '/api/worldinfo/patch') {
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers(),
                    json: async () => ({ ok: true }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const ctx = getContext();
        const created = await ctx.replaceWorldBookEntries('TestLore', [
            { uid: 777, key: ['dragon'], comment: 'Dragon Lore', content: 'Ancient fire dragon.' },
            { key: ['castle'], comment: 'Castle', content: 'Stone fortress.' },
        ], { refreshEditor: false });

        expect(created).toHaveLength(2);
        expect(created[0].uid).not.toBe(777);
        expect(created[0].key).toEqual(['dragon']);
        expect(created[1].content).toBe('Stone fortress.');

        const writeCall = fetchCalls.find((call) => call.url === '/api/worldinfo/patch' || call.url === '/api/worldinfo/edit');
        expect(writeCall).toBeDefined();
        expect(writeCall.body.name).toBe('TestLore');
        const removedOldEntry = writeCall.url === '/api/worldinfo/patch'
            ? Array.isArray(writeCall.body.operations)
                && writeCall.body.operations.some((op) => op.op === 'remove' && op.path === '/entries/99')
            : Object.keys(writeCall.body.data.entries).length === 2
                && !Object.values(writeCall.body.data.entries).some((e) => e.content === 'Old entry');
        expect(removedOldEntry).toBe(true);
    });

    test('ctx.getTaskAiAssignment and ctx.writeTaskAiAssignment persist task AI slots through extensionSettings.workbench.ai', () => {
        const ctx = getContext();
        delete ctx.extensionSettings.workbench;

        const written = ctx.writeTaskAiAssignment('memory', {
            connection: 'DeepSeek-V3',
            preset: 'luker:builtin:plugin-only',
        });
        expect(written.connection).toBe('DeepSeek-V3');
        expect(written.preset).toBe('luker:builtin:plugin-only');
        expect(saveSettingsDebouncedSpy).toHaveBeenCalled();

        const readViaLuker = globalThis.lukerContext.getTaskAiAssignment('memory');
        expect(readViaLuker).toEqual({
            connection: 'DeepSeek-V3',
            preset: 'luker:builtin:plugin-only',
            defaultConnection: '',
            defaultPreset: '',
        });
    });

    test('fuzzySearchPersonas matches active character dedicated_personas by name and description', () => {
        const prevPersonas = powerUserMod.power_user.personas;
        const prevDescriptions = powerUserMod.power_user.persona_descriptions;
        const prevLuker = character.data.extensions.luker;
        try {
            powerUserMod.power_user.personas = {
                'global.png': 'Global Traveler',
                'shared.png': 'Global Alias',
            };
            powerUserMod.power_user.persona_descriptions = {
                'global.png': { description: 'Wanders far' },
                'shared.png': { description: 'Global bio' },
            };
            character.data.extensions.luker = {
                dedicated_personas: [
                    { avatar: 'knight.png', name: 'Sir Roland', description: 'Silver paladin of Dawn' },
                    { avatar: 'shared.png', name: 'Shadow Courier', description: 'Secret royal messenger' },
                ],
            };

            const byName = powerUserMod.fuzzySearchPersonas(['global.png', 'knight.png', 'shared.png'], 'Roland');
            expect(byName.map((r) => r.item.key)).toEqual(['knight.png']);

            const byDesc = powerUserMod.fuzzySearchPersonas(['global.png', 'knight.png', 'shared.png'], 'paladin');
            expect(byDesc.map((r) => r.item.key)).toEqual(['knight.png']);

            // Dedicated entry overrides global entry with the same avatar
            const byOverride = powerUserMod.fuzzySearchPersonas(['global.png', 'knight.png', 'shared.png'], 'Courier');
            expect(byOverride.map((r) => r.item.key)).toEqual(['shared.png']);
        } finally {
            powerUserMod.power_user.personas = prevPersonas;
            powerUserMod.power_user.persona_descriptions = prevDescriptions;
            character.data.extensions.luker = prevLuker;
        }
    });
});
