/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
    getActiveCharacterForPersonas,
    getCharacterDedicatedPersonas,
    isKnownActivePersonaAvatar,
    listActivePersonas,
} from '../../public/scripts/lib/active-personas.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadRealJQuery() {
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
    window.jQuery.fn.pagination = function () { return this; };
}

loadRealJQuery();
globalThis.toastr = {
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
};

const state = {
    characters: [],
    thisChid: 0,
    selectedGroup: null,
    name1: 'User',
    chatMetadata: {},
    powerUser: {
        personas: {},
        persona_descriptions: {},
        default_persona: null,
        persona_description: '',
        persona_description_position: 0,
        persona_description_depth: 2,
        persona_description_role: 0,
        persona_description_lorebook: '',
        persona_auto_lock: false,
        persona_show_notifications: false,
        persona_sort_order: 'asc',
    },
    registeredCommands: new Map(),
    emittedEvents: [],
    mergeCalls: [],
    mergeShouldFail: false,
    avatarDeleteStatus: 200,
    copyAvatarCounter: 0,
};

let personasMod;
let utilsMod;
let enumsMod;

jest.unstable_mockModule('../../public/script.js', () => ({
    animation_duration: 0,
    buildAvatarList: jest.fn(),
    characterToEntity: (item, id) => ({ item, id, type: 'character' }),
    get characters() { return state.characters; },
    chat: [],
    get chat_metadata() { return state.chatMetadata; },
    eventSource: {
        on: jest.fn(),
        emit: jest.fn(async (type, payload) => {
            state.emittedEvents.push({ type, payload });
        }),
    },
    event_types: {
        APP_READY: 'app_ready',
        CHARACTER_MANAGEMENT_DROPDOWN: 'character_management_dropdown',
        CHARACTER_PAGE_LOADED: 'character_page_loaded',
        CHAT_CHANGED: 'chat_changed',
        PERSONA_CHANGED: 'persona_changed',
        PERSONA_CREATED: 'persona_created',
        PERSONA_DELETED: 'persona_deleted',
        PERSONA_LOCK_CHANGED: 'persona_lock_changed',
        PERSONA_RENAMED: 'persona_renamed',
        PERSONA_UPDATED: 'persona_updated',
    },
    extension_prompt_roles: {},
    extension_prompt_types: {},
    getCharacterDescription: (c) => String(c?.data?.description ?? ''),
    getCharacterName: (c) => String(c?.data?.name ?? c?.name ?? ''),
    getCurrentChatId: () => 'chat-1',
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    getThumbnailUrl: (type, file) => `/thumbnail?type=${type}&file=${encodeURIComponent(file)}`,
    groupToEntity: (item, id) => ({ item, id, type: 'group' }),
    menu_type: '',
    get name1() { return state.name1; },
    name2: 'Alice',
    neutralCharacterName: 'Neutral',
    processDroppedFiles: jest.fn(),
    refreshFirstMessageOnEmptyCharacterChat: jest.fn(async () => {}),
    reloadCurrentChat: jest.fn(async () => {}),
    saveChatConditional: jest.fn(async () => {}),
    saveMetadata: jest.fn(async () => {}),
    saveSettingsDebounced: jest.fn(),
    setUserName: jest.fn((next) => { state.name1 = next; }),
    substituteParams: (s) => s,
    get this_chid() { return state.thisChid; },
    get user_avatar() { return personasMod?.user_avatar ?? ''; },
}));

jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    get power_user() { return state.powerUser; },
    collapseNewlines: (s) => s,
}));

jest.unstable_mockModule('../../public/scripts/group-chats.js', () => ({
    groups: [],
    get selected_group() { return state.selectedGroup; },
    getGroupMembers: () => [],
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: {},
    getContext: () => ({ characters: state.characters }),
    saveMetadataDebounced: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/tags.js', () => ({
    getTagsList: () => [],
    searchCharByName: () => null,
    tags: [],
    tag_map: {},
}));

jest.unstable_mockModule('../../public/scripts/world-info.js', () => ({
    importWorldInfo: jest.fn(),
    openWorldInfoEditor: jest.fn(),
    world_names: ['LoreBookA', 'LoreBookB'],
}));

jest.unstable_mockModule('../../public/scripts/world-info/lorebook-binding-dialogs.js', () => ({
    openPersonaLorebookDialog: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    getCurrentLocale: () => 'en',
    t: (strings, ...vals) => (Array.isArray(strings)
        ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '')
        : String(strings)),
    translate: (s) => s,
}));

jest.unstable_mockModule('../../public/scripts/RossAscends-mods.js', () => ({
    isMobile: () => false,
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null },
    POPUP_TYPE: { TEXT: 1, CONFIRM: 2, CROP: 3, INPUT: 4 },
    Popup: {
        show: {
            confirm: jest.fn(async () => true),
            input: jest.fn(async () => ''),
        },
    },
}));

jest.unstable_mockModule('../../public/scripts/filters.js', () => ({
    FILTER_TYPES: { PERSONA_SEARCH: 'persona_search' },
    FilterHelper: class {
        applyFilters(list) { return list; }
        getFilterData() { return ''; }
        setFilterData() {}
        getScore() { return 0; }
    },
}));

jest.unstable_mockModule('../../public/scripts/tokenizers.js', () => ({
    getTokenCountAsync: jest.fn(async () => 0),
}));

jest.unstable_mockModule('../../public/scripts/browser-fixes.js', () => ({
    isFirefox: () => false,
}));

jest.unstable_mockModule('../../public/scripts/util/AccountStorage.js', () => ({
    accountStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
    },
}));

jest.unstable_mockModule('../../public/scripts/character/api-client.js', () => ({
    CharacterWriteError: class CharacterWriteError extends Error {
        constructor(status, message) {
            super(message);
            this.status = status;
        }
    },
    mergeCharacterAttributes: jest.fn(async (payload) => {
        state.mergeCalls.push({ avatar: payload.avatar, data: structuredClone(payload.data) });
        if (state.mergeShouldFail) {
            const err = new Error('read-only');
            err.status = 503;
            throw Object.assign(err, { constructor: { name: 'CharacterWriteError' } });
        }
        return { ok: true };
    }),
}));

jest.unstable_mockModule('../../public/scripts/character/resource-read.js', () => ({
    invalidateCharacterResource: jest.fn(async () => {}),
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: {
        addCommandObject: jest.fn((cmd) => {
            state.registeredCommands.set(cmd.name, cmd);
        }),
    },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: { fromProps: (props) => props },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: { STRING: 'string', BOOLEAN: 'boolean', NUMBER: 'number', RANGE: 'range' },
    SlashCommandArgument: { fromProps: (props) => props },
    SlashCommandNamedArgument: { fromProps: (props) => props },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandClosure.js', () => ({
    SlashCommandClosure: class {},
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandReturnHelper.js', () => ({
    slashCommandReturnHelper: {
        enumList: () => [],
        doReturn: jest.fn(async (type, value, { objectToStringFunc } = {}) => {
            if (type === 'object') return value;
            return typeof objectToStringFunc === 'function' ? objectToStringFunc(value) : String(value);
        }),
    },
}));

describe('dedicated personas lookup, enum providers, force_avatar eligibility, and slash commands', () => {
    beforeAll(async () => {
        document.body.innerHTML = `
            <div id="user_avatar_block"></div>
            <div id="persona_connections_list"></div>
            <div id="persona_connections_info_block"></div>
            <span id="your_name"></span>
            <textarea id="persona_description"></textarea>
            <select id="persona_description_position"><option value="0">0</option><option value="4">4</option></select>
            <input id="persona_depth_value" value="2" />
            <select id="persona_depth_role"><option value="0">0</option><option value="1">1</option></select>
            <button id="persona_lore_button"></button>
            <select id="persona_sort_order"><option value="asc" selected>asc</option></select>
        `;
        utilsMod = await import('../../public/scripts/utils.js');
        enumsMod = await import('../../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js');
        personasMod = await import('../../public/scripts/personas.js');
    });

    beforeEach(() => {
        state.characters.splice(
            0,
            state.characters.length,
            {
                avatar: 'Alice.png',
                name: 'Alice',
                data: {
                    name: 'Alice',
                    extensions: {
                        luker: {
                            dedicated_personas: [
                                {
                                    avatar: 'knight.png',
                                    name: 'Sir Roland',
                                    description: 'Royal guardian of Alice',
                                    title: 'Paladin',
                                    position: 0,
                                    depth: 2,
                                    role: 0,
                                    lorebook: 'LoreBookA',
                                },
                                {
                                    avatar: 'shared.png',
                                    name: 'Shared Alias (Dedicated)',
                                    description: 'Dedicated override',
                                    title: 'CardTitle',
                                    position: 0,
                                    depth: 2,
                                    role: 0,
                                    lorebook: '',
                                },
                            ],
                        },
                    },
                },
            },
        );
        state.thisChid = 0;
        state.selectedGroup = null;
        state.name1 = 'GlobalUser';
        for (const key of Object.keys(state.chatMetadata)) delete state.chatMetadata[key];
        Object.assign(state.powerUser, {
            personas: {
                'global.png': 'GlobalUser',
                'shared.png': 'Shared Alias (Global)',
                'dup-name.png': 'Sir Roland',
            },
            persona_descriptions: {
                'global.png': { description: 'Global desc', title: 'Global', position: 0, depth: 2, role: 0, lorebook: '' },
                'shared.png': { description: 'Global shared desc', title: 'GlobalShared', position: 0, depth: 2, role: 0, lorebook: '' },
                'dup-name.png': { description: 'Another Roland', title: '', position: 0, depth: 2, role: 0, lorebook: '' },
            },
            default_persona: 'global.png',
            persona_description: '',
            persona_description_position: 0,
            persona_description_depth: 2,
            persona_description_role: 0,
            persona_description_lorebook: '',
            persona_auto_lock: false,
            persona_show_notifications: false,
            persona_sort_order: 'asc',
        });
        state.emittedEvents = [];
        state.mergeCalls = [];
        state.mergeShouldFail = false;
        state.avatarDeleteStatus = 200;
        state.copyAvatarCounter = 0;
        state.registeredCommands.clear();
        globalThis.toastr.info.mockClear();
        globalThis.toastr.success.mockClear();
        globalThis.toastr.warning.mockClear();
        globalThis.toastr.error.mockClear();

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (url === '/api/avatars/get') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ['global.png', 'shared.png', 'dup-name.png', 'knight.png'],
                };
            }
            if (url === '/api/avatars/copy') {
                state.copyAvatarCounter += 1;
                const body = JSON.parse(init.body || '{}');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ fileName: body.targetBaseName || `copy-${state.copyAvatarCounter}.png` }),
                };
            }
            if (url === '/api/avatars/delete') {
                return {
                    ok: state.avatarDeleteStatus >= 200 && state.avatarDeleteStatus < 300,
                    status: state.avatarDeleteStatus,
                    json: async () => ({ result: 'ok' }),
                };
            }
            return { ok: true, status: 200, json: async () => ({}) };
        });

        personasMod.initUserAvatar('global.png');
    });

    test('active-personas helpers and findPersona merge active character dedicated_personas with global personas and respect group isolation', () => {
        expect(getActiveCharacterForPersonas({ characters: state.characters, thisChid: 0, selectedGroup: null })?.avatar).toBe('Alice.png');
        expect(getActiveCharacterForPersonas({ characters: state.characters, thisChid: 0, selectedGroup: 'group-1' })).toBeNull();
        expect(getCharacterDedicatedPersonas(state.characters[0]).map(p => p.avatar)).toEqual(['knight.png', 'shared.png']);

        // isKnownActivePersonaAvatar (used by sendMessageAsUser for message.force_avatar)
        expect(isKnownActivePersonaAvatar('knight.png', {
            powerUser: state.powerUser,
            characters: state.characters,
            thisChid: 0,
            selectedGroup: null,
        })).toBe(true);
        expect(isKnownActivePersonaAvatar('knight.png', {
            powerUser: state.powerUser,
            characters: state.characters,
            thisChid: 0,
            selectedGroup: 'group-1',
        })).toBe(false);
        expect(isKnownActivePersonaAvatar('global.png', {
            powerUser: state.powerUser,
            characters: state.characters,
            thisChid: 0,
            selectedGroup: 'group-1',
        })).toBe(true);

        const merged = listActivePersonas({
            powerUser: state.powerUser,
            characters: state.characters,
            thisChid: 0,
            selectedGroup: null,
        });
        expect(merged.find(p => p.avatar === 'shared.png')).toEqual({
            avatar: 'shared.png',
            name: 'Shared Alias (Dedicated)',
            isDedicated: true,
        });

        // findPersona resolves dedicated personas by avatar and by name
        expect(utilsMod.findPersona({ name: 'knight.png', allowAvatar: true, quiet: true })).toEqual({
            avatar: 'knight.png',
            name: 'Sir Roland',
        });
        expect(utilsMod.findPersona({ name: 'Shared Alias (Dedicated)', quiet: true })).toEqual({
            avatar: 'shared.png',
            name: 'Shared Alias (Dedicated)',
        });

        // Group chat excludes solo character dedicated personas from listActivePersonas
        const groupMerged = listActivePersonas({
            powerUser: state.powerUser,
            characters: state.characters,
            thisChid: 0,
            selectedGroup: 'group-1',
        });
        expect(groupMerged.some(p => p.avatar === 'knight.png')).toBe(false);
        expect(groupMerged.find(p => p.avatar === 'shared.png')?.name).toBe('Shared Alias (Global)');
    });

    test('commonEnumProviders.personas includes active character dedicated personas and switches duplicate names to persona keys when allowPersonaKey=true', () => {
        const enumValues = enumsMod.commonEnumProviders.personas({ allowPersonaKey: true })();
        // Both 'knight.png' (dedicated) and 'dup-name.png' (global) share name 'Sir Roland' -> both emit avatar keys
        const rolandEntries = enumValues.filter(v => v.description === 'Sir Roland');
        expect(rolandEntries.map(v => v.value)).toEqual(expect.arrayContaining(['knight.png', 'dup-name.png']));
        expect(enumValues.some(v => v.value === 'Shared Alias (Dedicated)')).toBe(true);
        expect(enumValues.some(v => v.value === 'GlobalUser')).toBe(true);
    });

    test('/persona-set, /persona-get, /persona-update, /persona-duplicate, and /persona-delete operate on active character dedicated personas and persist back to the character card', async () => {
        await personasMod.initPersonas();

        const setCmd = state.registeredCommands.get('persona-set');
        const getCmd = state.registeredCommands.get('persona-get');
        const updateCmd = state.registeredCommands.get('persona-update');
        const duplicateCmd = state.registeredCommands.get('persona-duplicate');
        const deleteCmd = state.registeredCommands.get('persona-delete');

        expect(setCmd).toBeDefined();
        expect(getCmd).toBeDefined();
        expect(updateCmd).toBeDefined();
        expect(duplicateCmd).toBeDefined();
        expect(deleteCmd).toBeDefined();

        // 1. /persona-set selects the dedicated persona by avatar key
        await setCmd.callback({ mode: 'lookup' }, 'knight.png');
        expect(personasMod.user_avatar).toBe('knight.png');
        expect(state.name1).toBe('Sir Roland');
        expect(state.powerUser.persona_description).toBe('Royal guardian of Alice');
        expect(state.powerUser.persona_description_lorebook).toBe('LoreBookA');

        // 2. /persona-get reads dedicated persona fields & full object including character connection
        const fullData = await getCmd.callback({ persona: 'knight.png', return: 'object' });
        expect(fullData).toMatchObject({
            avatar: 'knight.png',
            name: 'Sir Roland',
            description: 'Royal guardian of Alice',
            title: 'Paladin',
            lorebook: 'LoreBookA',
            connections: [{ type: 'character', id: 'Alice.png' }],
        });
        expect(await getCmd.callback({ field: 'lorebook', return: 'pipe' })).toBe('LoreBookA');

        // 3. /persona-update modifies dedicated persona fields and persists to the character card via mergeCharacterAttributes
        state.mergeCalls.length = 0;
        const updatedAvatar = await updateCmd.callback({
            persona: 'knight.png',
            name: 'Lord Roland',
            description: 'Sworn protector of Alice',
            lorebook: 'LoreBookB',
            descriptionPosition: 'atDepth',
            descriptionDepth: '4',
            descriptionRole: 'user',
        });
        expect(updatedAvatar).toBe('knight.png');
        expect(state.mergeCalls).toHaveLength(1);
        const updatedCardEntries = state.characters[0].data.extensions.luker.dedicated_personas;
        expect(updatedCardEntries.find(e => e.avatar === 'knight.png')).toMatchObject({
            name: 'Lord Roland',
            description: 'Sworn protector of Alice',
            lorebook: 'LoreBookB',
            position: 4,
            depth: 4,
            role: 1,
        });
        expect(state.name1).toBe('Lord Roland');
        expect(state.powerUser.persona_description_lorebook).toBe('LoreBookB');
        expect(globalThis.toastr.success).toHaveBeenCalledWith(expect.stringContaining('Lord Roland'));

        // 4. /persona-duplicate duplicates a dedicated-only persona into the character's dedicated_personas (persisted on card, not leaked to global list)
        state.mergeCalls.length = 0;
        const dupAvatar = await duplicateCmd.callback({ persona: 'knight.png', select: 'false' });
        expect(dupAvatar).toBeTruthy();
        expect(state.powerUser.personas[dupAvatar]).toBeUndefined();
        expect(state.mergeCalls).toHaveLength(1);
        expect(state.characters[0].data.extensions.luker.dedicated_personas.some(e => e.avatar === dupAvatar)).toBe(true);

        // 5. /persona-delete removes the dedicated persona from the character card even if the avatar file returns 404
        state.mergeCalls.length = 0;
        state.avatarDeleteStatus = 404;
        const deleted = await deleteCmd.callback({ persona: dupAvatar, silent: 'true' });
        expect(deleted).toBe('true');
        expect(state.mergeCalls).toHaveLength(1);
        expect(state.characters[0].data.extensions.luker.dedicated_personas.some(e => e.avatar === dupAvatar)).toBe(false);
    });
});
