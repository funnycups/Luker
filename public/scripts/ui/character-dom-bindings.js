// SPDX-License-Identifier: AGPL-3.0-or-later

import { DragAndDropHandler } from '../dragdrop.js';
import { event_types, eventSource } from '../events.js';
import { t, translate } from '../i18n.js';

/**
 * Creates the character DOM event bindings controller owning advanced popup
 * visibility state and the character export format popper.
 * Does not read `host` properties or query the DOM during construction.
 * @param {object} host Host dependency bridge
 */
export function createCharacterDomBindings(host) {
    let exportPopper = null;
    let isExportPopupOpen = false;
    let is_advanced_char_open = false;

    const getJQuery = () => host.$ ?? globalThis.$;
    const getDocument = () => host.document ?? globalThis.document;
    const getWindow = () => host.window ?? globalThis.window;
    const getHTMLInputElement = () => host.HTMLInputElement ?? globalThis.HTMLInputElement;
    const getURL = () => host.URL ?? globalThis.URL;
    const getToastr = () => host.toastr ?? globalThis.toastr;
    const scheduleTimeout = (fn, ms) => (host.setTimeout ? host.setTimeout(fn, ms) : globalThis.setTimeout(fn, ms));
    const fetchResource = (...args) => (host.fetch ? host.fetch(...args) : globalThis.fetch(...args));

    function cloneCharacterSnapshot(character) {
        if (!character || typeof character !== 'object') {
            return null;
        }
        if (typeof host.structuredClone === 'function') {
            return host.structuredClone(character);
        }
        if (typeof globalThis.structuredClone === 'function') {
            return globalThis.structuredClone(character);
        }
        return JSON.parse(JSON.stringify(character));
    }

    /**
     * Hides the character export format popup and updates its popper when open.
     */
    function closeExportPopupIfOpen() {
        if (!isExportPopupOpen) {
            return;
        }
        const $ = getJQuery();
        $('#export_format_popup').hide();
        isExportPopupOpen = false;
        exportPopper.update();
    }

    /**
     * Binds all character-domain DOM listeners and initializes the export
     * popper and character drag-and-drop handler.
     */
    function bindCharacterDomHandlers() {
        const $ = getJQuery();
        const doc = getDocument();

        exportPopper = host.Popper.createPopper(
            doc.getElementById('export_button'),
            doc.getElementById('export_format_popup'),
            { placement: 'left' },
        );

        //menu buttons setup

        $('#rm_button_settings').on('click', function () {
            host.setSelectedButton('settings');
            host.selectRightMenuWithAnimation('rm_api_block');
        });
        $('#rm_button_characters').on('click', function () {
            host.setSelectedButton('characters');
            host.select_rm_characters();
        });
        $('#rm_button_back').on('click', function () {
            host.setSelectedButton('characters');
            host.select_rm_characters();
        });
        $('#rm_button_create').on('click', function () {
            host.setSelectedButton('create');
            host.select_rm_create();
        });
        $('#rm_button_selected_ch').on('click', function () {
            const selectedGroup = host.getSelectedGroup();
            if (selectedGroup) {
                host.select_group_chats(selectedGroup, false);
            } else {
                host.setSelectedButton('character_edit');
                host.select_selected_character(host.getThisChid());
            }
            $('#character_search_bar').val('').trigger('input');
        });

        $(doc).on('click', '.character_select', async function () {
            const id = Number($(this).attr('data-chid'));
            await host.selectCharacterById(id);
        });

        $(doc).on('click', '.bogus_folder_select', function () {
            const tagId = $(this).attr('tagid');
            console.debug('Bogus folder clicked', tagId);
            host.chooseBogusFolder($(this), tagId);
        });

        $('#advanced_div').on('click', function () {
            if (!is_advanced_char_open) {
                is_advanced_char_open = true;
                $('#character_popup').css({ 'display': 'flex', 'opacity': 0.0 }).addClass('open');
                $('#character_popup').transition({
                    opacity: 1.0,
                    duration: host.getAnimationDuration(),
                    easing: host.getAnimationEasing(),
                });
            } else {
                is_advanced_char_open = false;
                $('#character_popup').css('display', 'none').removeClass('open');
            }
        });

        $('#character_cross').on('click', function () {
            is_advanced_char_open = false;
            const animationDuration = host.getAnimationDuration();
            $('#character_popup').transition({
                opacity: 0,
                duration: animationDuration,
                easing: host.getAnimationEasing(),
            });
            scheduleTimeout(function () { $('#character_popup').css('display', 'none'); }, animationDuration);
        });

        $('#character_popup_ok').on('click', function () {
            is_advanced_char_open = false;
            $('#character_popup').css('display', 'none');
        });

        $('#add_avatar_button').on('change', function () {
            const inputElement = /** @type {HTMLInputElement} */ (this);
            host.read_avatar_load(inputElement);
        });

        $('#form_create').on('submit', (e) => host.createOrEditCharacter(e.originalEvent));

        $('#delete_button').on('click', async function () {
            const thisChid = host.getThisChid();
            const characters = host.getCharacters();
            if (thisChid === undefined || !characters[thisChid]) {
                getToastr().warning('No character selected.');
                return;
            }

            let deleteChats = false;

            const confirm = await host.Popup.show.confirm(t`Delete the character?`, await host.renderTemplateAsync('deleteConfirm'), {
                onClose: () => { deleteChats = !!$('#del_char_checkbox').prop('checked'); },
            });
            if (!confirm) {
                return;
            }

            await host.deleteCharacter(host.getCharacters()[host.getThisChid()].avatar, { deleteChats: deleteChats });
        });

        //////// OPTIMIZED ALL CHAR CREATION/EDITING TEXTAREA LISTENERS ///////////////

        $('#character_name_pole').on('input', function () {
            if (host.getMenuType() == 'create') {
                host.getCreateSave().name = String($('#character_name_pole').val());
            }
        });

        const elementsToUpdate = {
            '#description_textarea': function () { host.getCreateSave().description = String($('#description_textarea').val()); },
            '#creator_notes_textarea': function () { host.getCreateSave().creator_notes = String($('#creator_notes_textarea').val()); },
            '#character_version_textarea': function () { host.getCreateSave().character_version = String($('#character_version_textarea').val()); },
            '#system_prompt_textarea': function () { host.getCreateSave().system_prompt = String($('#system_prompt_textarea').val()); },
            '#post_history_instructions_textarea': function () { host.getCreateSave().post_history_instructions = String($('#post_history_instructions_textarea').val()); },
            '#creator_textarea': function () { host.getCreateSave().creator = String($('#creator_textarea').val()); },
            '#tags_textarea': function () { host.getCreateSave().tags = String($('#tags_textarea').val()); },
            '#personality_textarea': function () { host.getCreateSave().personality = String($('#personality_textarea').val()); },
            '#scenario_pole': function () { host.getCreateSave().scenario = String($('#scenario_pole').val()); },
            '#mes_example_textarea': function () { host.getCreateSave().mes_example = String($('#mes_example_textarea').val()); },
            '#firstmessage_textarea': function () { host.getCreateSave().first_message = String($('#firstmessage_textarea').val()); },
            '#talkativeness_slider': function () { host.getCreateSave().talkativeness = Number($('#talkativeness_slider').val()); },
            '#depth_prompt_prompt': function () { host.getCreateSave().depth_prompt_prompt = String($('#depth_prompt_prompt').val()); },
            '#depth_prompt_depth': function () { host.getCreateSave().depth_prompt_depth = Number($('#depth_prompt_depth').val()); },
            '#depth_prompt_role': function () { host.getCreateSave().depth_prompt_role = String($('#depth_prompt_role').val()); },
        };

        Object.keys(elementsToUpdate).forEach(function (id) {
            $(id).on('input', function () {
                if (host.getMenuType() == 'create') {
                    elementsToUpdate[id]();
                } else {
                    host.saveCharacterDebounced();
                }
            });
        });

        $('#creator_notes_textarea').on('input', function () {
            const notes = String($('#creator_notes_textarea').val());
            const avatar = host.getMenuType() === 'create' ? '' : host.getCharacters()[host.getThisChid()]?.avatar;
            $('#creator_notes_spoiler').html(host.formatCreatorNotes(notes, avatar));
        });

        $('#favorite_button').on('click', function () {
            host.updateFavButtonState(!host.getFavChChecked());
            if (host.getMenuType() != 'create') {
                host.saveCharacterDebounced();
            }
        });

        // CardApp settings save handlers
        $('#card_app_enabled').on('change', function () {
            const menuType = host.getMenuType();
            const thisChid = host.getThisChid();
            const characters = host.getCharacters();
            if (menuType === 'create') {
                const createSave = host.getCreateSave();
                if (!createSave.extensions) createSave.extensions = {};
                if (!createSave.extensions.card_app) createSave.extensions.card_app = {};
                createSave.extensions.card_app.enabled = !!$(this).prop('checked');
            } else if (thisChid !== undefined && characters[thisChid]) {
                if (!characters[thisChid].data.extensions) characters[thisChid].data.extensions = {};
                if (!characters[thisChid].data.extensions.card_app) characters[thisChid].data.extensions.card_app = {};
                characters[thisChid].data.extensions.card_app.enabled = !!$(this).prop('checked');
                host.saveCharacterDebounced();
            }
        });
        $('#card_app_entry').on('input', function () {
            const entry = String($(this).val() || 'index.js').trim();
            const menuType = host.getMenuType();
            const thisChid = host.getThisChid();
            const characters = host.getCharacters();
            if (menuType === 'create') {
                const createSave = host.getCreateSave();
                if (!createSave.extensions) createSave.extensions = {};
                if (!createSave.extensions.card_app) createSave.extensions.card_app = {};
                createSave.extensions.card_app.entry = entry;
            } else if (thisChid !== undefined && characters[thisChid]) {
                if (!characters[thisChid].data.extensions) characters[thisChid].data.extensions = {};
                if (!characters[thisChid].data.extensions.card_app) characters[thisChid].data.extensions.card_app = {};
                characters[thisChid].data.extensions.card_app.entry = entry;
                host.saveCharacterDebounced();
            }
        });

        //**************************CHARACTER IMPORT EXPORT*************************//
        $('#character_import_button').on('click', function () {
            $('#character_import_file').trigger('click');
        });

        $('#character_import_file').on('change', async function (e) {
            $('#rm_info_avatar').html('');

            if (!(e.target instanceof getHTMLInputElement())) {
                return;
            }

            if (!e.target.files.length) {
                return;
            }

            const avatarFileNames = [];
            for (const file of e.target.files) {
                const avatarFileName = await host.importCharacter(file);
                if (avatarFileName !== undefined) {
                    avatarFileNames.push(avatarFileName);
                }
            }

            if (avatarFileNames.length > 0) {
                await host.importCharactersTags(avatarFileNames);
                host.selectImportedChar(avatarFileNames[avatarFileNames.length - 1]);
                for (const avatarFileName of avatarFileNames) {
                    await eventSource.emit(event_types.CHARACTER_IMPORTED, { avatar: avatarFileName });
                }
            }

            // Clear the file input value to allow re-uploading the same file
            e.target.value = '';
        });

        $('#export_button').on('click', function () {
            isExportPopupOpen = !isExportPopupOpen;
            $('#export_format_popup').toggle(isExportPopupOpen);
            exportPopper.update();
        });

        $(doc).on('click', '.export_format', async function () {
            const format = $(this).data('format');

            if (!format) {
                return;
            }

            $('#export_format_popup').hide();
            isExportPopupOpen = false;
            exportPopper.update();

            // Save before exporting. If save throws, createOrEditCharacter has
            // already toasted the cause — bail so we don't ship a stale snapshot.
            try {
                await host.createOrEditCharacter();
            } catch {
                return;
            }
            const body = { format, avatar_url: host.getCharacters()[host.getThisChid()].avatar };
            try {
                if (await host.confirmCharacterSkillsExport({ context: host.getContext(), characterFile: body.avatar_url, t: translate })) {
                    body.includeSkills = true;
                }
            } catch (err) {
                console.error('Failed to check character skills for export:', err);
                getToastr().error(t`Failed to bundle this character's skills. The card was exported without them.`);
            }

            const response = await fetchResource('/api/characters/export', {
                method: 'POST',
                headers: host.getRequestHeaders(),
                body: JSON.stringify(body),
            });

            if (response.ok) {
                const rawExportWarningHeader = response.headers.get('X-Luker-Export-Warning');
                try {
                    const warnings = host.describeCharacterExportWarnings(rawExportWarningHeader, t);
                    for (const message of warnings) {
                        getToastr().warning(message, t`Export warning`, { timeOut: 8000, extendedTimeOut: 12000 });
                    }
                } catch (err) {
                    console.error('Failed to parse character export warning header:', err, rawExportWarningHeader);
                    getToastr().warning(
                        String(err?.message || err),
                        t`Export warning`,
                        { timeOut: 8000, extendedTimeOut: 12000 },
                    );
                }
                const filename = host.getCharacters()[host.getThisChid()].avatar.replace('.png', `.${format}`);
                const blob = await response.blob();
                const UrlCtor = getURL();
                const a = doc.createElement('a');
                a.href = UrlCtor.createObjectURL(blob);
                a.setAttribute('download', filename);
                doc.body.appendChild(a);
                a.click();
                UrlCtor.revokeObjectURL(a.href);
                doc.body.removeChild(a);
            }
        });

        $('#rm_button_group_chats').on('click', function () {
            host.setSelectedButton('group_chats');
            host.select_group_chats(null, false);
        });

        $('#rm_button_back_from_group').on('click', function () {
            host.setSelectedButton('characters');
            host.select_rm_characters();
        });

        $('#dupe_button').on('click', async function () {
            await host.duplicateCharacter();
        });

        $(doc).on('click', '.open_alternate_greetings', function (...args) {
            return host.openAlternateGreetings.apply(this, args);
        });

        $('#char-management-dropdown').on('change', async (e) => {
            const targetElement = /** @type {HTMLSelectElement} */ (e.target);
            const target = $(targetElement.selectedOptions).attr('id');
            switch (target) {
                case 'set_character_world':
                    await host.openCharacterWorldPopup();
                    break;
                case 'set_chat_character_settings':
                    await host.setCharacterSettingsOverrides();
                    break;
                case 'renameCharButton':
                    await host.renameCharacter();
                    break;
                case 'import_character_info':
                    try {
                        await host.importEmbeddedWorldInfo();
                    } catch (error) {
                        console.error('Failed to import embedded World/Lorebook', error);
                        getToastr().error(String(error?.message || error), t`Failed to import World Info`);
                    }
                    break;
                case 'character_source': {
                    const source = host.getCharacterSource(host.getThisChid());
                    if (source && host.isValidUrl(source)) {
                        const url = new (getURL())(source);
                        const confirm = await host.Popup.show.confirm('Open Source', `<span>Do you want to open the link to ${url.hostname} in a new tab?</span><var>${url}</var>`);
                        if (confirm) {
                            getWindow().open(source, '_blank');
                        }
                    } else {
                        getToastr().info('This character doesn\'t seem to have a source.');
                    }
                } break;
                case 'replace_update': {
                    let onlineUrl = host.getCharacterSource(host.getThisChid());

                    async function captureReplaceContext(character) {
                        const snapshot = cloneCharacterSnapshot(character);
                        const avatar = String(snapshot?.avatar || character?.avatar || '').trim();
                        const bookName = String(snapshot?.data?.extensions?.world || '').trim();
                        let lorebookSnapshot = null;
                        if (bookName) {
                            try {
                                const response = await fetchResource('/api/worldinfo/get', {
                                    method: 'POST',
                                    headers: host.getRequestHeaders(),
                                    body: JSON.stringify({ name: bookName }),
                                    cache: 'no-cache',
                                });
                                if (response.ok) {
                                    const payload = await response.json();
                                    const entries = payload && typeof payload === 'object' && payload.entries && typeof payload.entries === 'object'
                                        ? payload.entries
                                        : {};
                                    lorebookSnapshot = {
                                        avatar,
                                        characterName: String(host.getCharacterName(snapshot) || ''),
                                        bookName,
                                        entries,
                                        capturedAt: Date.now(),
                                    };
                                }
                            } catch (error) {
                                console.warn('Failed to capture previous lorebook snapshot before replace', error);
                            }
                        }
                        return {
                            previousCharacter: snapshot,
                            previousAvatar: avatar,
                            previousDisplayName: host.getCharacterName(snapshot),
                            previousBookName: bookName,
                            previousLorebookSnapshot: lorebookSnapshot,
                            currentChatFile: String(character?.chat || ''),
                        };
                    }

                    const initialReplaceContext = await captureReplaceContext(host.getCharacters()[host.getThisChid()]);

                    async function finishCharacterReplacement(importedAvatar, replaceContext) {
                        const targetAvatar = String(importedAvatar || '').trim();
                        if (!targetAvatar) {
                            return;
                        }
                        const {
                            previousCharacter,
                            previousDisplayName,
                            previousLorebookSnapshot,
                            currentChatFile,
                        } = replaceContext;

                        // Suppress the legacy embedded-world alert upfront before
                        // any character refresh or selection runs; core's post-replace
                        // world book action registry owns this decision for replacements.
                        host.accountStorage.setItem(`AlertWI_${targetAvatar}`, 'true');

                        // Refresh the replaced card without invoking selectCharacterById
                        // or jumping the right drawer to the character list.
                        const refreshed = await host.getOneCharacter(targetAvatar, { preserveChat: true });
                        if (!refreshed) {
                            await host.loadCharacters({ selectActiveCharacter: false });
                        }

                        const importedCharacters = host.getCharacters();
                        const importedIndex = importedCharacters.findIndex(character => String(character?.avatar || '') === targetAvatar);
                        if (importedIndex >= 0) {
                            host.setCharacterId(importedIndex);
                            if (currentChatFile && !importedCharacters[importedIndex].chat) {
                                importedCharacters[importedIndex].chat = currentChatFile;
                            }
                        }

                        // The import keeps the old avatar filename so chats survive.
                        // When the incoming card carries a different display name,
                        // move the whole identity to that name before binding
                        // reconciliation and the single chat reload run.
                        let finalAvatar = targetAvatar;
                        const activeCharacters = host.getCharacters();
                        const importedCharacter = activeCharacters[host.getThisChid()]
                            || activeCharacters.find(character => String(character?.avatar || '') === targetAvatar);
                        if (importedCharacter) {
                            const incomingDisplayName = host.getCharacterName(importedCharacter);
                            if (incomingDisplayName && incomingDisplayName !== previousDisplayName) {
                                const renamedAvatar = await host.renameReplacedCharacter(targetAvatar, incomingDisplayName, previousDisplayName);
                                finalAvatar = renamedAvatar || importedCharacter.avatar;
                            } else if (refreshed) {
                                await host.printCharacters(false);
                            }
                        }

                        host.accountStorage.setItem(`AlertWI_${finalAvatar}`, 'true');

                        let replacedIndex = finalAvatar
                            ? host.getCharacters().findIndex(item => String(item?.avatar || '').trim() === finalAvatar)
                            : host.getThisChid();
                        if (replacedIndex >= 0) {
                            host.setCharacterId(replacedIndex);
                        }

                        // Fetch complete card fields before binding preservation so
                        // shallow entries under lazyLoadCharacters carry full
                        // extensions & character_book, while surviving a dropped
                        // /api/characters/get response.
                        let replacedCharacter = null;
                        if (finalAvatar) {
                            try {
                                const response = await fetchResource('/api/characters/get', {
                                    method: 'POST',
                                    headers: host.getRequestHeaders(),
                                    body: JSON.stringify({ avatar_url: finalAvatar }),
                                    cache: 'no-cache',
                                });
                                if (response.ok) {
                                    replacedCharacter = await response.json();
                                    replacedCharacter.name = host.DOMPurify.sanitize(host.getCharacterName(replacedCharacter));
                                    const currentCharacters = host.getCharacters();
                                    if (replacedIndex >= 0 && currentCharacters[replacedIndex]) {
                                        const liveChat = String(currentCharacters[replacedIndex]?.chat || currentChatFile || '');
                                        replacedCharacter.chat = liveChat || String(replacedCharacter.chat ?? '');
                                        currentCharacters[replacedIndex] = replacedCharacter;
                                    }
                                }
                            } catch (error) {
                                console.warn(`Failed to refresh character ${finalAvatar} for the replaced event; falling back to current data`, error);
                            }
                        }
                        if (!replacedCharacter) {
                            if (finalAvatar) {
                                await host.getOneCharacter(finalAvatar, { preserveChat: true });
                            }
                            const currentCharacters = host.getCharacters();
                            replacedIndex = finalAvatar
                                ? currentCharacters.findIndex(item => String(item?.avatar || '').trim() === finalAvatar)
                                : host.getThisChid();
                            replacedCharacter = replacedIndex >= 0
                                ? currentCharacters[replacedIndex]
                                : currentCharacters[host.getThisChid()];
                        }

                        const replacedIndexFinal = replacedIndex >= 0 ? replacedIndex : host.getThisChid();
                        const reconciledCharacters = host.getCharacters();
                        const reconciledCharacter = (replacedIndexFinal >= 0 ? reconciledCharacters[replacedIndexFinal] : null) || replacedCharacter;

                        if (host.getPowerUser().tag_import_setting !== host.tag_import_setting.NONE && reconciledCharacter) {
                            await host.importTags(reconciledCharacter);
                        }

                        if (reconciledCharacter && replacedIndexFinal >= 0) {
                            await host.handlePostReplaceBindings({
                                characterId: replacedIndexFinal,
                                previousCharacter,
                                newCharacter: reconciledCharacter,
                            });
                        }

                        const chatFile = String(host.getCharacters()[host.getThisChid()]?.chat || currentChatFile || '');
                        await host.openCharacterChat(chatFile, { skipSwitchGuard: true });

                        if (!reconciledCharacter) {
                            return;
                        }

                        try {
                            const finalCharacters = host.getCharacters();
                            const finalIndex = finalAvatar
                                ? finalCharacters.findIndex(item => String(item?.avatar || '').trim() === finalAvatar)
                                : replacedIndexFinal;
                            const targetIndex = finalIndex >= 0 ? finalIndex : replacedIndexFinal;
                            const liveCharacter = (targetIndex >= 0 ? finalCharacters[targetIndex] : null) || reconciledCharacter;
                            await host.handlePostReplaceWorldBook({
                                characterId: targetIndex,
                                previousCharacter,
                                newCharacter: liveCharacter,
                                previousLorebookSnapshot,
                            });
                            const emittedCharacters = host.getCharacters();
                            await eventSource.emit(event_types.CHARACTER_REPLACED, {
                                detail: {
                                    id: targetIndex,
                                    character: (targetIndex >= 0 ? emittedCharacters[targetIndex] : null) || liveCharacter,
                                    previousCharacter,
                                    previousLorebookSnapshot,
                                    source: 'replace_update',
                                },
                            });
                        } catch (error) {
                            console.warn('Failed to emit character replaced event', error);
                        }
                    }

                    const POPUP_RESULT_URL = host.POPUP_RESULT.CUSTOM1;
                    const POPUP_RESULT_FILE = host.POPUP_RESULT.CUSTOM2;
                    const result = await host.Popup.show.confirm(t`Replace Character`,
                        `<p>${t`Choose a new character card to replace this character with.`}</p>` +
                        `<p>${t`You can also replace this character with the one from the online source.`}${onlineUrl ? `<br />This character was downloaded from: <var>${onlineUrl}</var>` : ''}</p>` +
                        `<p>${t`All chats, assets and group memberships will be preserved. Local bindings on this card (presets, personas, orchestration, memory graph, CardApp) are kept. If the new card brings conflicting bindings, you will be asked.`}<br />${t`Proceed?`}</p>`,
                        {
                            okButton: false,
                            customButtons: [{
                                text: t`Replace with URL`,
                                result: POPUP_RESULT_URL,
                                classes: ['popup-button-ok'],
                            }, {
                                text: t`Replace with File`,
                                result: POPUP_RESULT_FILE,
                                classes: ['popup-button-ok'],
                            }],
                            defaultResult: onlineUrl ? POPUP_RESULT_URL : POPUP_RESULT_FILE,
                        });

                    switch (result) {
                        case POPUP_RESULT_FILE: {
                            async function uploadReplacementCard(event) {
                                const file = event.target.files[0];
                                // Clear the input up front: a kept value makes re-selecting
                                // the same card fire no change event, so the retry dies silently.
                                event.target.value = '';
                                if (!file) {
                                    return;
                                }

                                try {
                                    const liveCharacter = host.getCharacters()[host.getThisChid()];
                                    const replaceContext = (liveCharacter && String(liveCharacter.avatar || '').trim() === initialReplaceContext.previousAvatar)
                                        ? initialReplaceContext
                                        : await captureReplaceContext(liveCharacter);
                                    const data = new Map();
                                    data.set(file, replaceContext.previousAvatar);
                                    const importedAvatars = await host.processDroppedFiles([file], data, {
                                        preserveChat: replaceContext.currentChatFile,
                                        replaceMode: true,
                                    });
                                    await finishCharacterReplacement(importedAvatars?.[0] || '', replaceContext);
                                } catch (error) {
                                    console.error('Failed to replace the character card', error);
                                    getToastr().error('Failed to replace the character card.', 'Something went wrong');
                                }
                            }
                            $('#character_replace_file').off('change').on('change', uploadReplacementCard).trigger('click');
                            break;
                        }
                        case POPUP_RESULT_URL: {
                            const inputUrl = await host.Popup.show.input(t`Replace Character from URL`,
                                `<p>${t`Enter the URL of the character card to replace this character with.`}</p>` +
                                (onlineUrl ? `<p>${t`This character was downloaded from: <var>${onlineUrl}</var>`}</p>` : ''),
                                onlineUrl);
                            if (!inputUrl) {
                                break;
                            }
                            onlineUrl = inputUrl;
                            const importedAvatar = await host.importFromExternalUrl(onlineUrl, {
                                preserveFileName: initialReplaceContext.previousAvatar,
                                preserveChat: initialReplaceContext.currentChatFile,
                                replaceMode: true,
                            });
                            await finishCharacterReplacement(importedAvatar || '', initialReplaceContext);
                            break;
                        }
                    }
                } break;
                case 'import_tags': {
                    await host.importTags(host.getCharacters()[host.getThisChid()], { importSetting: host.tag_import_setting.ASK });
                } break;
                case 'bind_character_chat_completion_preset': {
                    await host.bindCurrentChatCompletionPresetToCharacter(host.getThisChid());
                } break;
                case 'manage_character_bound_presets': {
                    // Grab the character through the context accessor so its proxy-wrapping
                    // matches what `context.characters.indexOf(character)` will compare against
                    // inside Layer 1's persist path. A raw `characters[this_chid]` reference
                    // misses that indexOf and Layer 1 throws.
                    const ctx = host.getContext();
                    await host.openManageBoundPresetsDialog(ctx.characters?.[host.getThisChid()]);
                } break;
                case 'clear_character_chat_completion_preset': {
                    await host.clearCharacterBoundChatCompletionPreset(host.getThisChid());
                } break;
                default:
                    await eventSource.emit(event_types.CHARACTER_MANAGEMENT_DROPDOWN, target);
            }
            $('#char-management-dropdown').prop('selectedIndex', 0);
        });

        $(doc).on('click', '.external_import_button, #external_import_button', async () => {
            const html = await host.renderTemplateAsync('importCharacters');
            const input = await host.callGenericPopup(html, host.POPUP_TYPE.INPUT, '', { allowVerticalScrolling: true, wider: true, okButton: $('#popup_template').attr('popup-button-import'), rows: 4 });

            if (!input) {
                console.debug('Custom content import cancelled');
                return;
            }

            // break input into one input per line
            const inputs = String(input).split('\n').map(x => x.trim()).filter(x => x.length > 0);

            for (const url of inputs) {
                await host.importFromExternalUrl(url);
            }
        });

        host.setCharDragDropHandler(new DragAndDropHandler('body', async (files, event) => {
            if (!files.length) {
                await host.importFromURL(event.originalEvent.dataTransfer.items, files);
            }
            await host.processDroppedFiles(files);
        }, { noAnimation: true }));

        $('#charListGridToggle').on('click', async () => {
            host.doCharListDisplaySwitch();
        });

        $('#hideCharPanelAvatarButton').on('click', () => {
            $('#avatar-and-name-block').slideToggle();
        });

        $(doc).on('click', '.open_characters_library', async function () {
            await host.loadCharacters();
            await eventSource.emit(event_types.OPEN_CHARACTER_LIBRARY);
        });
    }

    return {
        bindCharacterDomHandlers,
        closeExportPopupIfOpen,
    };
}
