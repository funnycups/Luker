// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    CharacterWriteError,
    createCharacterRequest,
    editCharacterRequest,
    patchCharacterRequest,
} from './api-client.js';
import { invalidateCharacterResource } from './resource-read.js';
import { event_types, eventSource } from '../events.js';
import { t } from '../i18n.js';
import {
    characterDataPatchOperations,
    planCharacterFormEdit,
    resolveCharacterFormEditTarget,
} from '../lib/character-form-edit.js';
import { applyPatch as applyJsonPatch } from '../util/fast-json-patch.js';

/**
 * Apply a value at a (possibly dotted) path inside `target`, creating
 * intermediate plain objects as needed.
 * @param {object} target
 * @param {string} dottedPath
 * @param {*} value
 */
export function setDotPath(target, dottedPath, value) {
    const parts = String(dottedPath).split('.');
    let cursor = target;
    for (let i = 0; i < parts.length - 1; i++) {
        const key = parts[i];
        if (cursor[key] === undefined || cursor[key] === null || typeof cursor[key] !== 'object' || Array.isArray(cursor[key])) {
            cursor[key] = {};
        }
        cursor = cursor[key];
    }
    cursor[parts[parts.length - 1]] = value;
}

/**
 * Read a value at a (possibly dotted) path inside `target`. Returns
 * `undefined` when any segment along the way is null/undefined or non-object.
 * @param {object} target
 * @param {string} dottedPath
 * @returns {*}
 */
export function getDotPath(target, dottedPath) {
    const parts = String(dottedPath).split('.');
    let cursor = target;
    for (const part of parts) {
        if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined;
        cursor = cursor[part];
    }
    return cursor;
}

/**
 * Map from `character.data` dotted-path to DOM selector for the editor popup form fields.
 */
export const CHARACTER_DATA_PATH_TO_FORM_DOM = Object.freeze({
    'name': '#character_name_pole',
    'description': '#description_textarea',
    'personality': '#personality_textarea',
    'scenario': '#scenario_pole',
    'first_mes': '#firstmessage_textarea',
    'mes_example': '#mes_example_textarea',
    'system_prompt': '#system_prompt_textarea',
    'post_history_instructions': '#post_history_instructions_textarea',
    'creator_notes': '#creator_notes_textarea',
    'creator': '#creator_textarea',
    'character_version': '#character_version_textarea',
    'tags': '#tags_textarea',
    'extensions.world': '#character_world',
    'extensions.talkativeness': '#talkativeness_slider',
    'extensions.depth_prompt.prompt': '#depth_prompt_prompt',
    'extensions.depth_prompt.depth': '#depth_prompt_depth',
    'extensions.depth_prompt.role': '#depth_prompt_role',
});

/**
 * Creates the controller managing character form editing, avatar cropping,
 * alternate greetings, world binding popup, and data-driven persistence.
 * Does not read `host` properties or query the DOM during construction.
 * @param {object} host Host dependency bridge
 */
export function createCharacterEditorController(host) {
    let crop_data = undefined;
    const _persistCharacterDebounceMap = new Map();

    const getJQuery = () => host.$ ?? globalThis.$;
    const getDocument = () => host.document ?? globalThis.document;
    const getToastr = () => host.toastr ?? globalThis.toastr;
    const getFormData = () => host.FormData ?? globalThis.FormData;
    const getFile = () => host.File ?? globalThis.File;
    const getCustomEvent = () => host.CustomEvent ?? globalThis.CustomEvent;
    const getHTMLImageElement = () => host.HTMLImageElement ?? globalThis.HTMLImageElement;
    const getOption = () => host.Option ?? globalThis.Option;
    const doFetch = (...args) => (host.fetch ? host.fetch(...args) : globalThis.fetch(...args));

    /**
     * Processes the avatar image from the input element, allowing cropping if enabled.
     * @param {HTMLInputElement} input
     * @returns {Promise<void>}
     */
    async function read_avatar_load(input) {
        const $ = getJQuery();
        const doc = getDocument();
        const FormDataCtor = getFormData();
        const HTMLImageElementCtor = getHTMLImageElement();

        if (input.files && input.files[0]) {
            if (host.getSelectedButton() == 'create') {
                host.getCreateSave().avatar = input.files;
            }

            crop_data = undefined;
            const file = input.files[0];
            const fileData = await host.getBase64Async(file);

            if (!host.getPowerUser().never_resize_avatars) {
                const PopupCtor = host.Popup;
                const dlg = new PopupCtor('Set the crop position of the avatar image', host.POPUP_TYPE.CROP, '', { cropImage: fileData });
                const croppedImage = await dlg.show();

                if (!croppedImage) {
                    return;
                }

                crop_data = dlg.cropData;
                $('#avatar_load_preview').attr('src', String(croppedImage));
            } else {
                $('#avatar_load_preview').attr('src', fileData);
            }

            if (host.getMenuType() == 'create') {
                return;
            }

            await createOrEditCharacter();

            const formData = new FormDataCtor($('#form_create').get(0));
            const avatarKey = formData.get('avatar_url').toString();

            const thumbnailUrl = host.getThumbnailUrl('avatar', avatarKey);
            await doFetch(thumbnailUrl, { method: 'GET', cache: 'reload' });
            await doFetch(`/characters/${avatarKey}`, { method: 'GET', cache: 'reload' });

            const avatarImages = doc.querySelectorAll(`img[src^="${thumbnailUrl}"]`);
            for (const img of avatarImages) {
                if (typeof HTMLImageElementCtor === 'function' && img instanceof HTMLImageElementCtor) {
                    const originalSrc = img.src;
                    img.src = '';
                    img.src = originalSrc;
                }
            }
            console.debug(`Refreshed ${avatarImages.length} avatar images for ${avatarKey}`);
            console.log('Avatar refreshed');
        }
    }

    function updateAlternateGreetingsHintVisibility(root) {
        const $ = getJQuery();
        const numberOfGreetings = root.find('.alternate_greetings_list .alternate_greeting').length;
        $(root).find('.alternate_grettings_hint').toggle(numberOfGreetings == 0);
    }

    async function openCharacterWorldPopup() {
        const $ = getJQuery();
        const toastr = getToastr();
        const OptionCtor = getOption();
        const chid = $('#set_character_world').data('chid');
        const menuType = host.getMenuType();

        if (menuType != 'create' && chid === undefined) {
            toastr.error('Does not have an Id for this character in world select menu.');
            return;
        }

        const creating = menuType === 'create';
        const createSave = host.getCreateSave();
        const characters = host.getCharacters();
        const character = creating ? createSave : characters[chid];
        const fileName = host.getCharaFilename(chid);
        const charName = (creating ? character.name : character?.data?.name) || 'Nameless';
        const worldId = (creating ? character.world : character?.data?.extensions?.world) || '';
        const popupWorldNames = [...host.getWorldNames()];
        const template = $('#character_world_template .character_world').clone();
        template.find('.character_name').text(charName);

        let primarySelection = 0;
        async function handlePrimaryWorldSelect() {
            const selection = ++primarySelection;
            const selectedValue = $(this).val();
            const worldIndex = selectedValue !== '' ? Number(selectedValue) : NaN;
            const name = !isNaN(worldIndex) ? popupWorldNames[worldIndex] : '';
            let saved = false;
            try {
                saved = await host.charUpdatePrimaryWorld(name, character);
            } catch (error) {
                console.error('Failed to save character world binding', error);
            }
            if (selection !== primarySelection) return;
            if (!saved) {
                const acknowledged = (creating ? character.world : character?.data?.extensions?.world) || '';
                const index = popupWorldNames.indexOf(acknowledged);
                primarySelect.val(index >= 0 ? String(index) : '');
                toastr.error(t`The character world book binding could not be confirmed.`);
            }
        }

        function handleExtrasWorldSelect(evt) {
            const el = evt?.currentTarget ?? this;
            const selectedValues = $(el).val();
            const selected = Array.isArray(selectedValues) ? selectedValues : [];
            const currentMenuType = host.getMenuType();
            if (creating ? currentMenuType !== 'create' : currentMenuType === 'create' || !host.getCharacters().includes(character)) return;
            const nextList = selected.map(i => popupWorldNames[i]).filter(Boolean);
            host.charSetAuxWorlds(fileName, nextList);
        }

        const primarySelect = template.find('.character_world_info_selector');
        popupWorldNames.forEach((item, i) => {
            primarySelect.append(new OptionCtor(item, String(i), item === worldId, item === worldId));
        });

        const extrasSelect = template.find('.character_extra_world_info_selector');
        const existingCharLore = host.getWorldInfo().charLore?.find((e) => e.name === fileName);
        popupWorldNames.forEach((item, i) => {
            const array = (creating ? createSave.extra_books : existingCharLore?.extraBooks);
            const isSelected = !!array?.includes(item);
            extrasSelect.append(new OptionCtor(item, String(i), isSelected, isSelected));
        });

        const PopupCtor = host.Popup;
        const popup = new PopupCtor(template, host.POPUP_TYPE.TEXT, '', {
            onOpen: function (dlg) {
                const popupDialog = $(dlg.dlg);

                primarySelect.on('change', handlePrimaryWorldSelect);
                extrasSelect.on('change', handleExtrasWorldSelect);

                if (!host.isMobile()) {
                    extrasSelect.select2({
                        width: '100%',
                        placeholder: t`No auxiliary Lorebooks set. Click here to select.`,
                        allowClear: true,
                        closeOnSelect: false,
                        dropdownParent: popupDialog,
                    });
                }
            },
        });

        await popup.show();
    }

    function openAlternateGreetings() {
        const $ = getJQuery();
        const toastr = getToastr();
        const chid = $('.open_alternate_greetings').data('chid');
        const menuType = host.getMenuType();

        if (menuType != 'create' && chid === undefined) {
            toastr.error('Does not have an Id for this character in editor menu.');
            return;
        } else {
            const characters = host.getCharacters();
            if (characters[chid] && !Array.isArray(characters[chid].data.alternate_greetings)) {
                characters[chid].data.alternate_greetings = [];
            }
        }

        const template = $('#alternate_greetings_template .alternate_grettings').clone();
        const getArray = () => host.getMenuType() == 'create'
            ? host.getCreateSave().alternate_greetings
            : host.getCharacters()[chid].data.alternate_greetings;
        const PopupCtor = host.Popup;
        const popup = new PopupCtor(template, host.POPUP_TYPE.TEXT, '', {
            wide: true,
            large: true,
            allowVerticalScrolling: true,
            onClose: async () => {
                if (host.getMenuType() !== 'create') {
                    await createOrEditCharacter();
                }
            },
        });

        for (let index = 0; index < getArray().length; index++) {
            addAlternateGreeting(template, getArray()[index], index, getArray, popup);
        }

        template.find('.add_alternate_greeting').on('click', function () {
            const array = getArray();
            const index = array.length;
            array.push('');
            addAlternateGreeting(template, '', index, getArray, popup);
            updateAlternateGreetingsHintVisibility(template);
            const list = template.find('.alternate_greetings_list');
            list.scrollTop(list.prop('scrollHeight'));
        });

        popup.show();
        updateAlternateGreetingsHintVisibility(template);
    }

    function addAlternateGreeting(template, greeting, index, getArray, popup) {
        const $ = getJQuery();
        const greetingBlock = $('#alternate_greeting_form_template .alternate_greeting').clone();
        greetingBlock.attr('data-index', index);
        greetingBlock.find('.alternate_greeting_text')
            .attr('id', `alternate_greeting_${index}`)
            .on('input', async function () {
                const value = $(this).val();
                const array = getArray();
                array[index] = value;
            }).val(greeting);
        greetingBlock.find('.editor_maximize').attr('data-for', `alternate_greeting_${index}`);
        greetingBlock.find('.greeting_index').text(index + 1);
        greetingBlock.find('.delete_alternate_greeting').on('click', async function (event) {
            event.preventDefault();
            event.stopPropagation();

            const confirm = await host.callGenericPopup(t`Are you sure you want to delete this alternate greeting?`, host.POPUP_TYPE.CONFIRM);
            if (!confirm) {
                return;
            }

            const array = getArray();
            array.splice(index, 1);

            await popup.complete(host.POPUP_RESULT.AFFIRMATIVE);
            openAlternateGreetings();
        });
        greetingBlock.find('.move_up_alternate_greeting').on('click', function (event) {
            handleMoveAlternateGreeting(event, -1);
        });
        greetingBlock.find('.move_down_alternate_greeting').on('click', function (event) {
            handleMoveAlternateGreeting(event, 1);
        });

        function handleMoveAlternateGreeting(event, direction) {
            event.preventDefault();
            event.stopPropagation();

            const array = getArray();
            const currentIndex = Number(greetingBlock.attr('data-index'));
            const newIndex = currentIndex + direction;

            if (direction === -1 && currentIndex <= 0) {
                return;
            }
            if (direction === 1 && currentIndex >= array.length - 1) {
                return;
            }

            [array[currentIndex], array[newIndex]] = [array[newIndex], array[currentIndex]];

            greetingBlock.find('.alternate_greeting_text').val(array[currentIndex]);

            const adjacentGreetingBlock = template.find(`.alternate_greeting[data-index="${newIndex}"]`);
            adjacentGreetingBlock.find('.alternate_greeting_text').val(array[newIndex]);
        }

        template.find('.alternate_greetings_list').append(greetingBlock);
    }

    function syncCharacterFormFromData(charId, keys) {
        const $ = getJQuery();
        const thisChid = host.getThisChid();
        if (charId === undefined || charId === null) return;
        if (thisChid === undefined || thisChid === null) return;
        if (String(charId) !== String(thisChid)) return;
        const character = host.getCharacters()[charId];
        if (!character || !character.data) return;
        for (const key of (Array.isArray(keys) ? keys : [])) {
            const selector = CHARACTER_DATA_PATH_TO_FORM_DOM[key];
            if (!selector) continue;
            const $el = $(selector);
            if ($el.length === 0) continue;
            let value = getDotPath(character.data, key);
            if (key === 'tags' && Array.isArray(value)) {
                value = value.join(', ');
            }
            $el.val(value === null || value === undefined ? '' : String(value));
        }
    }

    /**
     * Update one or more fields on a character's `data` object and optionally persist.
     * @param {number|string} charId
     * @param {Record<string, any>} patch
     * @param {object} [options]
     * @param {boolean} [options.persist=true]
     * @param {boolean} [options.immediate=false]
     * @returns {Promise<void>}
     */
    async function updateCharacterData(charId, patch, { persist = true, immediate = false } = {}) {
        const character = host.getCharacters()[charId];
        if (!character) {
            throw new Error(`updateCharacterData: no character at index ${charId}`);
        }
        if (!character.data || typeof character.data !== 'object') {
            character.data = {};
        }

        const keys = Object.keys(patch || {});
        for (const key of keys) {
            if (key === 'extensions' || key.startsWith('extensions.')) {
                throw new Error(
                    `updateCharacterData: refuses to write '${key}' — use ` +
                    'writeExtensionField/writeExtensionFieldBulk for extension data ' +
                    '(per-extension replace semantics).',
                );
            }
        }
        for (const key of keys) {
            setDotPath(character.data, key, patch[key]);
        }

        syncCharacterFormFromData(charId, keys);

        await eventSource.emit(event_types.CHARACTER_FIELDS_UPDATED, { charId, keys });

        if (persist) {
            if (immediate) {
                await persistCharacterData(charId);
            } else {
                persistCharacterDataDebounced(charId);
            }
        }
    }

    /**
     * Persist a character's current in-memory `data` via patch or legacy full form edit.
     * @param {number|string} charId
     * @param {object} [options]
     * @param {object} [options.data]
     * @returns {Promise<void>}
     */
    async function persistCharacterData(charId, { data: requestedData } = {}) {
        const character = host.getCharacters()[charId];
        if (!character) {
            throw new Error(`persistCharacterData: no character at index ${charId}`);
        }
        const nextData = requestedData || character.data || {};
        const operations = characterDataPatchOperations(character, nextData, { isEqual: host.lodash.isEqual });
        if (operations === null) {
            return persistCharacterDataLegacy(charId);
        }
        if (operations.length === 0) {
            return;
        }

        try {
            await patchCharacterRequest({
                avatarUrl: String(character.avatar || ''),
                operations,
                getHeaders: host.getRequestHeaders,
            });
        } catch (error) {
            if (error instanceof CharacterWriteError) {
                throw new Error(`persistCharacterData: HTTP ${error.status}${error.message ? ` ${error.message}` : ''}`);
            }
            throw error;
        }
        try {
            const source = JSON.parse(character.json_data || '{}');
            character.json_data = JSON.stringify(applyJsonPatch(source, operations).newDocument);
        } catch (error) {
            console.warn('persistCharacterData: could not update the local source snapshot', error);
        }
        await invalidateCharacterResource(character.avatar);
    }

    async function persistCharacterDataLegacy(charId) {
        const FormDataCtor = getFormData();
        const character = host.getCharacters()[charId];
        if (!character) {
            throw new Error(`persistCharacterData: no character at index ${charId}`);
        }
        const d = character.data || {};
        const ext = (d.extensions && typeof d.extensions === 'object') ? d.extensions : {};
        const depth = (ext.depth_prompt && typeof ext.depth_prompt === 'object') ? ext.depth_prompt : {};
        const formData = new FormDataCtor();
        formData.set('avatar_url', String(character.avatar || ''));
        formData.set('ch_name', String(host.getCharacterName(character) || ''));
        formData.set('description', String(d.description || ''));
        formData.set('personality', String(d.personality || ''));
        formData.set('scenario', String(d.scenario || ''));
        formData.set('first_mes', String(d.first_mes || ''));
        formData.set('mes_example', String(d.mes_example || ''));
        formData.set('creator_notes', String(d.creator_notes || ''));
        formData.set('system_prompt', String(d.system_prompt || ''));
        formData.set('post_history_instructions', String(d.post_history_instructions || ''));
        formData.set('tags', Array.isArray(d.tags) ? d.tags.join(', ') : String(d.tags || ''));
        formData.set('creator', String(d.creator || ''));
        formData.set('character_version', String(d.character_version || ''));
        formData.set('talkativeness', String(ext.talkativeness ?? 0.5));
        formData.set('fav', String(ext.fav === true));
        formData.set('world', String(ext.world || ''));
        formData.set('depth_prompt_prompt', String(depth.prompt || ''));
        formData.set('depth_prompt_depth', String(depth.depth ?? 4));
        formData.set('depth_prompt_role', String(depth.role || 'system'));
        formData.set('chat', String(character.chat || ''));
        formData.set('create_date', String(character.create_date || ''));
        formData.set('json_data', JSON.stringify(character));
        formData.set('extensions', JSON.stringify(ext));
        if (Array.isArray(d.alternate_greetings)) {
            for (const greeting of d.alternate_greetings) {
                formData.append('alternate_greetings', String(greeting));
            }
        }

        try {
            await editCharacterRequest({
                formData,
                getHeaders: host.getRequestHeaders,
            });
        } catch (error) {
            if (error instanceof CharacterWriteError) {
                throw new Error(`persistCharacterData: HTTP ${error.status}${error.message ? ` ${error.message}` : ''}`);
            }
            throw error;
        }
        await invalidateCharacterResource(character.avatar);
    }

    function persistCharacterDataDebounced(charId) {
        const key = String(charId);
        let fn = _persistCharacterDebounceMap.get(key);
        if (!fn) {
            fn = host.debounce(async () => {
                try {
                    await persistCharacterData(charId);
                } catch (error) {
                    console.error('[persistCharacterDataDebounced]', error);
                }
            }, host.getDefaultSaveEditTimeout());
            _persistCharacterDebounceMap.set(key, fn);
        }
        fn();
    }

    /**
     * Creates or edits a character based on the form data.
     * @param {Event} [e]
     */
    async function createOrEditCharacter(e) {
        const $ = getJQuery();
        const toastr = getToastr();
        const FormDataCtor = getFormData();
        const FileCtor = getFile();
        const CustomEventCtor = getCustomEvent();

        if (host.getIsCharacterDeletionInProgress()) {
            return;
        }

        $('#rm_info_avatar').html('');
        const formData = new FormDataCtor($('#form_create').get(0));
        formData.set('fav', String(host.getFavChChecked()));
        const isNewChat = typeof CustomEventCtor === 'function' && e instanceof CustomEventCtor && e.type === 'newChat';

        const rawFile = formData.get('avatar');
        if (typeof FileCtor === 'function' && rawFile instanceof FileCtor) {
            const convertedFile = await host.ensureImageFormatSupported(rawFile);
            formData.set('avatar', convertedFile);
        }

        if ($('#form_create').attr('actiontype') == 'createcharacter') {
            if (String($('#character_name_pole').val()).length === 0) {
                toastr.error(t`Name is required`);
                return;
            }
            if (host.getIsGroupGenerating() || host.getIsSendPress()) {
                toastr.error(t`Cannot create characters while generating. Stop the request and try again.`, t`Creation aborted`);
                return;
            }
            try {
                const createSave = host.getCreateSave();
                formData.delete('alternate_greetings');
                for (const value of createSave.alternate_greetings) {
                    formData.append('alternate_greetings', value);
                }

                formData.append('extensions', JSON.stringify(createSave.extensions));

                let avatarId;
                try {
                    ({ avatarKey: avatarId } = await createCharacterRequest({
                        body: formData,
                        isFormData: true,
                        crop: crop_data,
                        getHeaders: host.getRequestHeaders,
                    }));
                } catch (error) {
                    if (error instanceof CharacterWriteError) {
                        throw new Error(error.message ? `${error.status} ${error.message}` : `${error.status}`);
                    }
                    throw error;
                }

                $('#character_cross').trigger('click');
                const liveCreateSave = host.getCreateSave();
                const fields = [
                    { id: '#character_name_pole', callback: value => liveCreateSave.name = value },
                    { id: '#description_textarea', callback: value => liveCreateSave.description = value },
                    { id: '#creator_notes_textarea', callback: value => liveCreateSave.creator_notes = value },
                    { id: '#character_version_textarea', callback: value => liveCreateSave.character_version = value },
                    { id: '#post_history_instructions_textarea', callback: value => liveCreateSave.post_history_instructions = value },
                    { id: '#system_prompt_textarea', callback: value => liveCreateSave.system_prompt = value },
                    { id: '#tags_textarea', callback: value => liveCreateSave.tags = value },
                    { id: '#creator_textarea', callback: value => liveCreateSave.creator = value },
                    { id: '#personality_textarea', callback: value => liveCreateSave.personality = value },
                    { id: '#firstmessage_textarea', callback: value => liveCreateSave.first_message = value },
                    { id: '#talkativeness_slider', callback: value => liveCreateSave.talkativeness = value, defaultValue: host.getTalkativenessDefault() },
                    { id: '#scenario_pole', callback: value => liveCreateSave.scenario = value },
                    { id: '#depth_prompt_prompt', callback: value => liveCreateSave.depth_prompt_prompt = value },
                    { id: '#depth_prompt_depth', callback: value => liveCreateSave.depth_prompt_depth = value, defaultValue: host.getDepthPromptDepthDefault() },
                    { id: '#depth_prompt_role', callback: value => liveCreateSave.depth_prompt_role = value, defaultValue: host.getDepthPromptRoleDefault() },
                    { id: '#mes_example_textarea', callback: value => liveCreateSave.mes_example = value },
                    { id: '#character_json_data', callback: () => { } },
                    { id: '#alternate_greetings_template', callback: value => liveCreateSave.alternate_greetings = value, defaultValue: [] },
                    { id: '#character_world', callback: value => liveCreateSave.world = value },
                    { id: '#_character_extensions_fake', callback: () => { liveCreateSave.extensions = {}; } },
                ];

                fields.forEach(field => {
                    const fieldValue = field.defaultValue !== undefined ? field.defaultValue : '';
                    $(field.id).val(fieldValue);
                    field.callback && field.callback(fieldValue);
                });

                if (Array.isArray(liveCreateSave.extra_books) && liveCreateSave.extra_books.length > 0) {
                    const worldInfo = host.getWorldInfo();
                    const fileName = host.getCharaFilename(null, { manualAvatarKey: avatarId });
                    const charLore = worldInfo.charLore ?? [];
                    charLore.push({ name: fileName, extraBooks: liveCreateSave.extra_books });
                    Object.assign(worldInfo, { charLore });
                    host.saveSettingsDebounced();
                }
                liveCreateSave.extra_books = [];

                $('#character_popup-button-h3').text('Create character');

                liveCreateSave.avatar = null;

                $('#add_avatar_button').replaceWith(
                    $('#add_avatar_button').val('').clone(true),
                );

                let oldSelectedChar = null;
                const thisChid = host.getThisChid();
                if (thisChid !== undefined) {
                    oldSelectedChar = host.getCharacters()[thisChid].avatar;
                }

                console.log(`new avatar id: ${avatarId}`);
                host.createTagMapFromList('#tagList', avatarId);
                await host.getCharactersList();

                host.select_rm_info('char_create', avatarId, oldSelectedChar);

                crop_data = undefined;
            } catch (error) {
                console.error('Error creating character', error);
                toastr.error(t`Failed to create character: ${error?.message || error}`);
                throw error;
            }
        } else {
            try {
                const {
                    target: editTarget,
                    nextData,
                    canPatch,
                    alternateGreetings,
                    editingExtensions,
                } = planCharacterFormEdit({
                    characters: host.getCharacters(),
                    formData,
                    rawFile,
                    cropData: crop_data,
                    isEqual: host.lodash.isEqual,
                });

                if (canPatch) {
                    await persistCharacterData(editTarget.chid, { data: nextData });
                } else {
                    formData.delete('alternate_greetings');
                    for (const value of alternateGreetings) {
                        formData.append('alternate_greetings', value);
                    }

                    if (editingExtensions) {
                        formData.append('extensions', JSON.stringify(editingExtensions));
                    }

                    try {
                        await editCharacterRequest({
                            formData,
                            crop: crop_data,
                            getHeaders: host.getRequestHeaders,
                        });
                    } catch (error) {
                        if (error instanceof CharacterWriteError) {
                            throw new Error(error.message ? `${error.status} ${error.message}` : `${error.status}`);
                        }
                        throw error;
                    }
                }

                await host.getOneCharacter(editTarget.avatar, { preserveChat: true });
                host.favsToHotswap();

                $('#add_avatar_button').replaceWith(
                    $('#add_avatar_button').val('').clone(true),
                );
                $('#create_button').attr('value', 'Save');
                crop_data = undefined;
                const refreshedTarget = resolveCharacterFormEditTarget(host.getCharacters(), editTarget.avatar);
                const editedChid = refreshedTarget ? refreshedTarget.chid : editTarget.chid;
                await eventSource.emit(event_types.CHARACTER_EDITED, { detail: { id: editedChid, character: host.getCharacters()[editedChid] } });

                if (!host.getSelectedGroup() && String(host.getThisChid()) === String(editedChid)) {
                    await host.regenerateFirstCharacterMessageIfNeeded({ isNewChat });
                }
            } catch (error) {
                console.error('Failed to save character', error);
                toastr.error(t`Failed to save character: ${error?.message || error}`, t`Save failed`);
                throw error;
            }
        }
    }

    return {
        updateCharacterData,
        persistCharacterData,
        persistCharacterDataDebounced,
        createOrEditCharacter,
        read_avatar_load,
        openCharacterWorldPopup,
        openAlternateGreetings,
        addAlternateGreeting,
        syncCharacterFormFromData,
        persistCharacterDataLegacy,
    };
}
