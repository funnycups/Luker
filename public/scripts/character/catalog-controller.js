// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    CharacterWriteError,
    duplicateCharacterRequest,
} from './api-client.js';
import {
    buildBoundLorebooksPromptHtml,
    executeDeleteCharactersFlow,
} from './delete-character-flow.js';
import { executeCharacterRename } from './rename-character-flow.js';
import {
    invalidateCharacterResource,
    loadCharacterResource,
} from './resource-read.js';
import { event_types, eventSource } from '../events.js';
import { settleChatChanged } from '../floor-state.js';
import { t } from '../i18n.js';
import { showUndoToast } from '../undo-toast.js';
import {
    characters,
    create_save,
    default_avatar,
    depth_prompt_depth_default,
    depth_prompt_role_default,
    per_page_default,
    setFavChChecked,
    setIsCharacterDeletionInProgress,
    talkativeness_default,
    this_chid,
} from '../state/character-catalog-store.js';
import {
    active_character,
    active_group,
    chat,
    chat_metadata,
    name1,
    name2,
    neutralCharacterName,
    setChatLoading,
    setChatMetadata,
    setThisEditMesId,
    systemUserName,
} from '../state/chat-session-store.js';
import { isGenerationInFlight } from '../state/generation-runtime-store.js';
import {
    menu_type,
    selected_button,
    setSelectedButton,
} from '../state/ui-shell-store.js';

/**
 * Converts a character object to its display entity representation.
 * @param {object} character
 * @param {string|number} id
 */
export function characterToEntity(character, id) {
    return { item: character, id, type: 'character' };
}

/**
 * Converts a group object to its display entity representation.
 * @param {object} group
 */
export function groupToEntity(group) {
    return { item: group, id: group.id, type: 'group' };
}

/**
 * Converts a tag object to its display entity representation.
 * @param {object} tag
 */
export function tagToEntity(tag) {
    return { item: structuredClone(tag), id: tag.id, type: 'tag', entities: [] };
}

/**
 * Creates the controller managing the character catalog, selection, entity listing,
 * import/export helpers, duplication, rename, deletion, and chat scenario overrides.
 * Does not read `host` properties or query the DOM during construction.
 * @param {object} host Host dependency bridge
 */
export function createCharacterCatalogController(host) {
    let importFlashTimeout;
    let saveCharactersPage = 0;

    function releaseChatTransition(expectedEpoch = undefined) {
        if (host.endChatTransition?.(expectedEpoch)) {
            setChatLoading(false);
            return true;
        }
        return false;
    }

    /**
     * Switches the currently selected character to the one with the given ID.
     * @param {number|string} id Character array index
     * @param {object} [options]
     * @param {boolean} [options.switchMenu=true]
     * @param {boolean} [options.skipSwitchGuard=false]
     * @returns {Promise<boolean>}
     */
    async function selectCharacterById(id, { switchMenu = true, skipSwitchGuard = false } = {}) {
        if (characters[id] === undefined) {
            return false;
        }

        if (host.shouldBlockChatSwitchWhileSaving()) {
            globalThis.toastr.info(t`Please wait until the chat is saved before switching characters.`, t`Your chat is still saving...`);
            return false;
        }

        const thisChid = this_chid;
        const selectedGroup = host.getSelectedGroup();
        const inTempChat = !selectedGroup && thisChid === undefined && name2 === neutralCharacterName;
        const isLeavingActiveChat = Boolean(selectedGroup)
            || (thisChid !== undefined && String(thisChid) !== String(id))
            || inTempChat;

        let activeTransitionEpoch = null;
        let enteredLoadChat = false;
        try {
            if (isLeavingActiveChat) {
                const wasSuperseded = host.watchChatOpens?.();
                const guardPromise = host.confirmChatSwitchGuard({ skipConfirmation: skipSwitchGuard });
                const confirmed = await guardPromise;
                const bumpedEpoch = guardPromise?.getBumpedEpoch?.() ?? null;
                if (bumpedEpoch !== null) {
                    activeTransitionEpoch = bumpedEpoch;
                }
                if (!confirmed || wasSuperseded?.()) {
                    return false;
                }
                if (characters[id] === undefined) {
                    return false;
                }
            }

            if (host.getSelectedGroup() || String(this_chid) !== String(id)) {
                const isOpenOutdated = host.startChatOpen?.();
                if (typeof host.flushPendingSettingsSave === 'function') {
                    const flushEpoch = host.getChatTransitionEpoch();
                    await host.flushPendingSettingsSave();
                    if (isOpenOutdated?.() || host.getChatTransitionEpoch() !== flushEpoch || characters[id] === undefined) {
                        return false;
                    }
                }
                host.cancelDebounce(host.getSaveCharacterDebounced());
                $('#avatar_url_pole').val('');
                host.setCharacterId(undefined);
                host.setCharacterName('');
                host.resetSelectedGroup();
                const clearPromise = host.clearChat({ clearData: true });
                const fallbackClearEpoch = host.getChatTransitionEpoch();
                const resolvedClearEpoch = await clearPromise;
                const clearEpoch = resolvedClearEpoch !== undefined ? resolvedClearEpoch : fallbackClearEpoch;
                if (clearEpoch !== null && clearEpoch !== undefined) {
                    activeTransitionEpoch = clearEpoch;
                }
                if (
                    isOpenOutdated?.()
                    || clearEpoch === null
                    || host.getChatTransitionEpoch() !== clearEpoch
                    || characters[id] === undefined
                ) {
                    return false;
                }
                host.cancelTtsPlay();
                setThisEditMesId(undefined);
                setSelectedButton('character_edit');
                host.setCharacterId(id);
                host.beginChatTransition();
                activeTransitionEpoch = host.getChatTransitionEpoch();
                setChatMetadata({});
                enteredLoadChat = true;
                await host.loadChat();
                if (isOpenOutdated?.() || host.isChatLoadFailed?.()) {
                    return false;
                }
                const switchedAvatar = String(characters[this_chid]?.avatar || characters[id]?.avatar || '').trim();
                if (switchedAvatar) {
                    const wasAlreadyActive = !active_group && active_character === switchedAvatar;
                    host.setActiveCharacter?.(switchedAvatar);
                    if (!wasAlreadyActive) {
                        host.saveSettingsDebounced?.();
                    }
                }
                return true;
            } else {
                if (activeTransitionEpoch !== null && activeTransitionEpoch !== undefined) {
                    releaseChatTransition(activeTransitionEpoch);
                    activeTransitionEpoch = null;
                }
                const targetAvatar = String(characters[id]?.avatar || '');
                const clickEpoch = host.getChatTransitionEpoch();
                await unshallowCharacter(this_chid);
                const currentChid = this_chid;
                if (host.getChatTransitionEpoch() !== clickEpoch
                    || String(currentChid) !== String(id)
                    || String(characters[currentChid]?.avatar || '') !== targetAvatar) {
                    return false;
                }
                switchMenu && setSelectedButton('character_edit');
                select_selected_character(currentChid, { switchMenu });
                if (targetAvatar && (active_group || active_character !== targetAvatar)) {
                    host.setActiveCharacter?.(targetAvatar);
                    host.saveSettingsDebounced?.();
                }
                return true;
            }
        } finally {
            if (!enteredLoadChat && activeTransitionEpoch !== null && activeTransitionEpoch !== undefined) {
                releaseChatTransition(activeTransitionEpoch);
            }
        }
    }

    function getBackBlock() {
        return $('#bogus_folder_back_template .bogus_folder_select').clone();
    }

    async function getEmptyBlock() {
        const icons = ['fa-dragon', 'fa-otter', 'fa-kiwi-bird', 'fa-crow', 'fa-frog'];
        const texts = [t`Here be dragons`, t`Otterly empty`, t`Kiwibunga`, t`Pump-a-Rum`, t`Croak it`];
        const roll = new Date().getMinutes() % icons.length;
        const params = {
            text: texts[roll],
            icon: icons[roll],
        };
        const emptyBlock = await host.renderTemplateAsync('emptyBlock', params);
        return $(emptyBlock);
    }

    async function getHiddenBlock(hidden) {
        const params = {
            text: (hidden > 1 ? t`${hidden} characters hidden.` : t`${hidden} character hidden.`),
        };
        const hiddenBlock = await host.renderTemplateAsync('hiddenBlock', params);
        return $(hiddenBlock);
    }

    function getCharacterBlock(item, id) {
        const powerUser = host.getPowerUser();
        const itemName = host.getCharacterName(item);
        const isFavorite = host.isCharacterFavorite(item);
        let thisAvatar = default_avatar;
        if (item.avatar != 'none') {
            thisAvatar = host.getThumbnailUrl('avatar', item.avatar);
        }
        const template = $('#character_template .character_select').clone();
        template.attr({ 'data-chid': id, 'id': `CharID${id}` });
        template.find('img').attr('src', thisAvatar).attr('alt', itemName);
        template.find('.avatar').attr('title', `[Character] ${itemName}\nFile: ${item.avatar}`);
        template.find('.ch_name').text(itemName).attr('title', `[Character] ${itemName}`);
        if (powerUser.show_card_avatar_urls) {
            template.find('.ch_avatar_url').text(item.avatar);
        }
        template.find('.ch_fav_icon').css('display', 'none');
        template.toggleClass('is_fav', isFavorite);
        template.find('.ch_fav').val(String(isFavorite));

        const isAssistant = item.avatar === host.getPermanentAssistantAvatar();
        if (!isAssistant) {
            template.find('.ch_assistant').remove();
        }

        const description = host.getCharacterCreatorNotes(item);
        if (description) {
            template.find('.ch_description').text(description);
        } else {
            template.find('.ch_description').hide();
        }

        const auxFieldName = powerUser.aux_field || 'character_version';
        const auxFieldValue = (item.data && item.data[auxFieldName]) || '';
        if (auxFieldValue) {
            template.find('.character_version').text(auxFieldValue);
        } else {
            template.find('.character_version').hide();
        }

        const tagsElement = template.find('.tags');
        host.printTagList(tagsElement, { forEntityOrKey: id, tagOptions: { isCharacterList: true } });

        return template;
    }

    /**
     * Prints the global character list, optionally doing a full refresh.
     * @param {boolean} [fullRefresh=false]
     */
    async function printCharacters(fullRefresh = false) {
        const accountStorage = host.getAccountStorage();
        const storageKey = 'Characters_PerPage';
        const listId = '#rm_print_characters_block';

        let currentScrollTop = $(listId).scrollTop();

        if (fullRefresh) {
            saveCharactersPage = 0;
            currentScrollTop = 0;
            await host.delay(1);
        }

        verifyCharactersSearchSortRule();

        host.printTagFilters(host.tag_filter_type.character);
        host.printTagFilters(host.tag_filter_type.group_members_list);
        host.printTagFilters(host.tag_filter_type.group_candidates_list);

        host.applyTagsOnCharacterSelect();
        host.applyTagsOnGroupSelect();

        const entities = getEntitiesList({ doFilter: true });

        const pageSize = Number(accountStorage.getItem(storageKey)) || per_page_default;
        const sizeChangerOptions = [10, 25, 50, 100, 250, 500, 1000];
        $('#rm_print_characters_pagination').pagination({
            dataSource: entities,
            pageSize,
            pageRange: 1,
            pageNumber: saveCharactersPage || 1,
            position: 'top',
            showPageNumbers: false,
            showSizeChanger: true,
            prevText: '<',
            nextText: '>',
            formatNavigator: host.PAGINATION_TEMPLATE,
            formatSizeChanger: host.renderPaginationDropdown(pageSize, sizeChangerOptions),
            showNavigator: true,
            callback: async function (data) {
                const $list = $(listId);
                $list.empty();
                const fragment = document.createDocumentFragment();
                const appendToFragment = (node) => {
                    if (!node) return;
                    if (typeof node.each === 'function') {
                        node.each((_, el) => fragment.appendChild(el));
                    } else if (node instanceof Node) {
                        fragment.appendChild(node);
                    }
                };
                if (host.getPowerUser().bogus_folders && host.isBogusFolderOpen()) {
                    appendToFragment(getBackBlock());
                }
                if (!data.length) {
                    const emptyBlock = await getEmptyBlock();
                    appendToFragment(emptyBlock);
                }
                let displayCount = 0;
                for (const i of data) {
                    switch (i.type) {
                        case 'character':
                            appendToFragment(getCharacterBlock(i.item, i.id));
                            displayCount++;
                            break;
                        case 'group':
                            appendToFragment(host.getGroupBlock(i.item));
                            displayCount++;
                            break;
                        case 'tag':
                            appendToFragment(host.getTagBlock(i.item, i.entities, i.hidden, i.isUseless));
                            break;
                    }
                }

                const hidden = (characters.length + host.getGroups().length) - displayCount;
                if (hidden > 0 && host.getEntitiesFilter().hasAnyFilter()) {
                    const hiddenBlock = await getHiddenBlock(hidden);
                    appendToFragment(hiddenBlock);
                }
                $list.append(fragment);
                host.localizePagination($('#rm_print_characters_pagination'));

                eventSource.emit(event_types.CHARACTER_PAGE_LOADED);
            },
            afterSizeSelectorChange: function (e, size) {
                accountStorage.setItem(storageKey, e.target.value);
                host.paginationDropdownChangeHandler(e, size);
            },
            afterPaging: function (e) {
                saveCharactersPage = e;
            },
            afterRender: function () {
                $(listId).scrollTop(currentScrollTop);
            },
        });

        host.favsToHotswap();
        host.updatePersonaConnectionsAvatarList();
    }

    function verifyCharactersSearchSortRule() {
        const powerUser = host.getPowerUser();
        const searchTerm = host.getEntitiesFilter().getFilterData(host.FILTER_TYPES.SEARCH);
        const searchOption = $('#character_sort_order option[data-field="search"]');
        const selector = $('#character_sort_order');
        const isHidden = searchOption.attr('hidden') !== undefined;

        if (searchTerm && isHidden) {
            searchOption.removeAttr('hidden');
            searchOption.prop('selected', true);
            host.flashHighlight(selector);
        }
        if (!searchTerm && !isHidden) {
            searchOption.attr('hidden', '');
            $(`#character_sort_order option[data-order="${powerUser.sort_order}"][data-field="${powerUser.sort_field}"]`).prop('selected', true);
        }
    }

    /**
     * Builds the full list of display entities with optional filtering and sorting.
     * @param {object} [options]
     * @param {boolean} [options.doFilter=false]
     * @param {boolean} [options.doSort=true]
     * @returns {Array<object>}
     */
    function getEntitiesList({ doFilter = false, doSort = true } = {}) {
        const powerUser = host.getPowerUser();
        const entitiesFilter = host.getEntitiesFilter();
        const FILTER_TYPES = host.FILTER_TYPES;
        const FILTER_STATES = host.FILTER_STATES;

        let entities = [
            ...characters.map((item, index) => characterToEntity(item, index)),
            ...host.getGroups().map(item => groupToEntity(item)),
            ...(powerUser.bogus_folders ? host.getTags().filter(host.isBogusFolder).sort(host.compareTagsForSort).map(item => tagToEntity(item)) : []),
        ];

        if (doFilter) {
            entities = host.filterByTagState(entities);
        }

        for (const entity of entities) {
            if (entity.type === 'tag') {
                let subEntities = host.filterByTagState(entities, { subForEntity: entity, filterHidden: false });
                const subCount = subEntities.length;
                subEntities = host.filterByTagState(entities, { subForEntity: entity });
                if (doFilter) {
                    subEntities = entitiesFilter.applyFilters(subEntities, {
                        clearScoreCache: false,
                        tempOverrides: { [FILTER_TYPES.FOLDER]: FILTER_STATES.UNDEFINED },
                        clearFuzzySearchCaches: false,
                    });
                }
                if (doSort) {
                    host.sortEntitiesList(subEntities, false);
                }
                entity.entities = subEntities;
                entity.hidden = subCount - subEntities.length;
            }
        }

        if (doFilter) {
            const beforeFinalEntities = host.filterByTagState(entities, { globalDisplayFilters: true });
            entities = entitiesFilter.applyFilters(beforeFinalEntities, { clearFuzzySearchCaches: false });

            if (host.isFilterState(entitiesFilter.getFilterData(FILTER_TYPES.FOLDER), FILTER_STATES.SELECTED)
                && entities.filter(x => x.type == 'tag').length == 0) {
                entities = entitiesFilter.applyFilters(beforeFinalEntities, {
                    tempOverrides: { [FILTER_TYPES.FOLDER]: FILTER_STATES.UNDEFINED },
                    clearFuzzySearchCaches: false,
                });
            }
        }

        const nonTagEntitiesCount = entities.filter(entity => entity.type !== 'tag').length;
        for (const entity of entities) {
            if (entity.type === 'tag') {
                if (entity.entities?.length == nonTagEntitiesCount) entity.isUseless = true;
            }
        }

        if (doSort) {
            host.sortEntitiesList(entities, false);
        }
        entitiesFilter.clearFuzzySearchCaches();
        return entities;
    }

    async function refreshCharacterEntry(avatarUrl, { preserveChat = false } = {}) {
        let getData;
        try {
            getData = await loadCharacterResource(avatarUrl);
        } catch (error) {
            console.error(`Failed to refresh character ${avatarUrl}:`, error);
            return {
                ok: false,
                detail: String(error?.detail || error?.message || error || 'resource read failed'),
                error,
            };
        }

        getData.name = host.DOMPurify.sanitize(host.getCharacterName(getData));
        getData.chat = String(getData.chat ?? '');

        const indexOf = characters.findIndex(x => x.avatar === avatarUrl);

        if (indexOf !== -1) {
            const existingChat = characters[indexOf]?.chat;
            const isActiveSoloCharacter = !host.getSelectedGroup() && this_chid !== undefined && String(this_chid) === String(indexOf);
            // The open chat is the client's to change. A refresh asked for before another chat was opened
            // would bring back the chat that was open before, and the next save would write into it.
            if (existingChat && (!getData.chat || preserveChat || isActiveSoloCharacter)) {
                getData.chat = existingChat;
            }
            characters[indexOf] = getData;
            return { ok: true, character: getData };
        } else {
            console.error(`Character ${avatarUrl} not found in the list during in-place refresh.`);
            return { ok: false, detail: `character "${avatarUrl}" is no longer in the catalog` };
        }
    }

    async function getOneCharacter(avatarUrl, { preserveChat = false } = {}) {
        const result = await refreshCharacterEntry(avatarUrl, { preserveChat });
        return result.ok;
    }

    function getCharacterSource(chId = this_chid) {
        const character = characters[chId];

        if (!character) {
            return '';
        }

        const chubId = characters[chId]?.data?.extensions?.chub?.full_path;
        if (chubId) {
            return `https://chub.ai/characters/${chubId}`;
        }

        const pygmalionId = characters[chId]?.data?.extensions?.pygmalion_id;
        if (pygmalionId) {
            return `https://pygmalion.chat/${pygmalionId}`;
        }

        const githubRepo = characters[chId]?.data?.extensions?.github_repo;
        if (githubRepo) {
            return `https://github.com/${githubRepo}`;
        }

        const sourceUrl = characters[chId]?.data?.extensions?.source_url;
        if (sourceUrl) {
            return sourceUrl;
        }

        const risuId = characters[chId]?.data?.extensions?.risuai?.source;
        if (Array.isArray(risuId) && risuId.length && typeof risuId[0] === 'string' && risuId[0].startsWith('risurealm:')) {
            const realmId = risuId[0].split(':')[1];
            return `https://realm.risuai.net/character/${realmId}`;
        }

        const perchanceSlug = characters[chId]?.data?.extensions?.perchance_data?.slug;
        if (perchanceSlug) {
            return `https://perchance.org/ai-character-chat?data=${perchanceSlug}`;
        }

        return '';
    }

    function sanitizeDefaultChatPrefix(rawName) {
        const cleaned = host.DOMPurify.sanitize(String(rawName ?? ''), { ALLOWED_TAGS: [] }).trim();
        return cleaned || neutralCharacterName;
    }

    async function getCharacters({ selectActiveCharacter = true } = {}) {
        const primedCharacterPayload = host.consumePrimedCharactersSnapshot();

        let getData = Array.isArray(primedCharacterPayload) ? primedCharacterPayload : null;

        if (!getData) {
            const response = await globalThis.fetch('/api/characters/all', {
                method: 'POST',
                headers: host.getRequestHeaders(),
                body: JSON.stringify({}),
            });

            if (!response.ok) {
                console.error('Failed to fetch characters:', response.statusText);
                const errorData = await response.json().catch(() => null);
                if (errorData?.overflow) {
                    await host.Popup.show.text(
                        t`Character data length limit reached`,
                        t`To resolve this, set "performance.lazyLoadCharacters" to "true" in config.yaml and restart the server.`,
                    );
                }
                return;
            }

            getData = await response.json();
        }

        if (Array.isArray(getData)) {
            const currentChid = this_chid;
            const previousAvatar = currentChid !== undefined ? characters[currentChid]?.avatar : null;
            const liveChats = new Map();
            for (const character of characters) {
                if (character?.avatar && character.chat) {
                    liveChats.set(character.avatar, character.chat);
                }
            }
            characters.splice(0, characters.length);
            for (let i = 0; i < getData.length; i++) {
                characters[i] = getData[i];
                characters[i].name = host.DOMPurify.sanitize(host.getCharacterName(characters[i]));

                if (!characters[i].chat) {
                    characters[i].chat = `${sanitizeDefaultChatPrefix(host.getCharacterName(characters[i]))} - ${host.humanizedDateTime()}`;
                }

                const liveChat = liveChats.get(characters[i].avatar);
                if (liveChat) {
                    characters[i].chat = liveChat;
                }

                characters[i].chat = String(characters[i].chat);
            }

            if (previousAvatar) {
                const newCharacterId = characters.findIndex(x => x.avatar === previousAvatar);
                if (newCharacterId >= 0) {
                    host.setCharacterId(newCharacterId);
                    if (selectActiveCharacter) {
                        await selectCharacterById(newCharacterId, { switchMenu: false });
                    }
                } else {
                    await host.Popup.show.text(
                        t`ERROR: The active character is no longer available.`,
                        t`The page will be refreshed to prevent data loss. Press "OK" to continue.`,
                    );
                    return window.location.reload();
                }
            }

            await host.loadGroups();
            await printCharacters(true);
        }
    }

    /**
     * Duplicates a character.
     * @param {object} [options={}]
     * @param {string|null} [options.avatar=null]
     * @param {boolean} [options.silent=false]
     * @returns {Promise<string>}
     */
    async function duplicateCharacter({ avatar = null, silent = false } = {}) {
        const thisChid = this_chid;

        let targetAvatar;
        if (avatar) {
            const character = characters.find(c => c.avatar === avatar);
            if (!character) {
                globalThis.toastr.warning(t`Character not found: ${avatar}`);
                return '';
            }
            targetAvatar = avatar;
        } else {
            if (thisChid === undefined || !characters[thisChid]) {
                globalThis.toastr.warning(t`You must first select a character to duplicate!`);
                return '';
            }
            targetAvatar = characters[thisChid].avatar;
        }

        if (!silent) {
            const confirmMessage = $(await host.renderTemplateAsync('duplicateConfirm'));
            const confirm = await host.callGenericPopup(confirmMessage, host.POPUP_TYPE.CONFIRM);

            if (!confirm) {
                console.log('User cancelled duplication');
                return '';
            }
        }

        let data;
        try {
            ({ data } = await duplicateCharacterRequest({
                avatarUrl: targetAvatar,
                getHeaders: host.getRequestHeaders,
            }));
        } catch (error) {
            if (error instanceof CharacterWriteError && error.isReadOnly) {
                globalThis.toastr.error(t`Storage is currently read-only.`);
            } else {
                globalThis.toastr.error(t`Failed to duplicate character`);
            }
            console.error('Failed to duplicate character:', error);
            return '';
        }

        globalThis.toastr.success(t`Character Duplicated`);
        await eventSource.emit(event_types.CHARACTER_DUPLICATED, { oldAvatar: targetAvatar, newAvatar: data.path });
        await getCharacters();

        return data.path;
    }

    /**
     * Renames the currently selected character.
     * @param {string|null} [name=null]
     * @param {object} [options]
     * @param {boolean} [options.silent=false]
     * @param {boolean|null} [options.renameChats=null]
     * @returns {Promise<boolean>}
     */
    async function renameCharacter(name = null, { silent = false, renameChats = null } = {}) {
        const thisChid = this_chid;

        if (!name && silent) {
            globalThis.toastr.warning(t`No character name provided.`, t`Rename Character`);
            return false;
        }
        if (thisChid === undefined) {
            globalThis.toastr.warning(t`No character selected.`, t`Rename Character`);
            return false;
        }

        const characterId = thisChid;
        const currentCharacterName = host.getCharacterName(characters[characterId]);
        const newValue = name || await host.callGenericPopup('<h3>' + t`New name:` + '</h3>', host.POPUP_TYPE.INPUT, currentCharacterName);

        if (!newValue) {
            globalThis.toastr.warning(t`No character name provided.`, t`Rename Character`);
            return false;
        }
        if (newValue === currentCharacterName) {
            globalThis.toastr.info(t`Same character name provided, so name did not change.`, t`Rename Character`);
            return false;
        }

        try {
            await performCharacterRename(characterId, newValue, {
                silent,
                renameChats,
            });
        } catch (error) {
            console.error('Renaming character error:', error);
            const detail = String(error?.message || error || '');
            if (!silent) {
                await host.Popup.show.text(
                    t`Rename Character`,
                    `<p>${t`Something went wrong. The page will be reloaded.`}</p>`
                    + (detail ? `<pre style="white-space:pre-wrap;text-align:left;font-size:0.85em;opacity:0.85;max-height:40vh;overflow:auto">${host.escapeHtml(detail)}</pre>` : ''),
                );
            } else {
                globalThis.toastr.error(detail || t`Something went wrong. The page will be reloaded.`, t`Rename Character`);
            }
            window.location.reload();
            return false;
        }

        return true;
    }

    async function performCharacterRename(characterId, newValue, { silent = false, renameChats = null, previousDisplayName = '', renameChatFiles = false, deferSelection = false } = {}) {
        return executeCharacterRename(
            characterId,
            newValue,
            { silent, renameChats, previousDisplayName, renameChatFiles, deferSelection },
            {
                get characters() { return characters; },
                getCharacterName: host.getCharacterName,
                sanitizeDisplayName: (value) => host.DOMPurify.sanitize(value),
                getRequestHeaders: host.getRequestHeaders,
                flushPendingSettingsSave: host.flushPendingSettingsSave,
                reconcileServerSettingsDelta: host.reconcileServerSettingsDelta,
                renameGroupMember: host.renameGroupMember,
                accountStorage: host.getAccountStorage(),
                invalidateCharacterResource,
                invalidatePresetStateCache: host.invalidatePresetStateCache,
                eventSource,
                event_types,
                toastr: globalThis.toastr,
                Popup: host.Popup,
                POPUP_RESULT: host.POPUP_RESULT,
                t,
                setCharacterId: host.setCharacterId,
                printCharacters,
                selectCharacterById,
                updateSelectedChatPole: (chatName) => $('#selected_chat_pole').val(chatName),
                delay: host.delay,
                getThisChid: () => this_chid,
            },
        );
    }

    function buildAvatarList(block, entities, { templateId = 'inline_avatar_template', empty = true, interactable = false, highlightFavs = true } = {}) {
        if (empty) {
            block.empty();
        }

        const fragment = document.createDocumentFragment();
        for (const entity of entities) {
            const id = entity.id;
            const avatarTemplate = $(`#${templateId} .avatar`).clone();

            let thisAvatar = default_avatar;
            if (entity.item.avatar !== undefined && entity.item.avatar != 'none') {
                thisAvatar = host.getThumbnailUrl('avatar', entity.item.avatar);
            }

            avatarTemplate.attr('data-type', entity.type);
            avatarTemplate.attr('data-chid', id);
            const itemName = host.getCharacterName(entity.item);
            avatarTemplate.find('img').attr('src', thisAvatar).attr('alt', itemName);
            avatarTemplate.attr('title', `[Character] ${itemName}\nFile: ${entity.item.avatar}`);
            if (highlightFavs) {
                const isFavorite = host.isCharacterFavorite(entity.item);
                avatarTemplate.toggleClass('is_fav', isFavorite);
                avatarTemplate.find('.ch_fav').val(String(isFavorite));
            }

            if (entity.type === 'group') {
                const grpTemplate = host.getGroupAvatar(entity.item);

                avatarTemplate.addClass(grpTemplate.attr('class'));
                avatarTemplate.empty();
                avatarTemplate.append(grpTemplate.children());
                avatarTemplate.attr({ 'data-grid': id, 'data-chid': null });
                avatarTemplate.attr('title', `[Group] ${entity.item.name}`);
            } else if (entity.type === 'persona') {
                avatarTemplate.attr({ 'data-pid': id, 'data-chid': null });
                avatarTemplate.find('img').attr('src', host.getThumbnailUrl('persona', entity.item.avatar));
                avatarTemplate.attr('title', `[Persona] ${entity.item.name}\nFile: ${entity.item.avatar}`);
            }

            if (interactable) {
                avatarTemplate.addClass(host.INTERACTABLE_CONTROL_CLASS);
                avatarTemplate.toggleClass('character_select', entity.type === 'character');
                avatarTemplate.toggleClass('group_select', entity.type === 'group');
            }

            avatarTemplate.each((_, el) => fragment.appendChild(el));
        }
        block.append(fragment);
    }

    async function unshallowCharacter(characterId) {
        if (characterId === undefined || characterId === null) {
            console.debug('Undefined character cannot be unshallowed');
            return;
        }

        const character = characters[characterId];
        if (!character) {
            console.debug('Character not found:', characterId);
            return;
        }

        if (!character.shallow) {
            return;
        }

        const avatar = character.avatar;
        if (!avatar) {
            const message = `Cannot hydrate character at index ${characterId}: missing avatar filename.`;
            globalThis.toastr?.error?.(message);
            const error = new Error(message);
            error.hydrationToastShown = true;
            throw error;
        }

        const refreshed = await refreshCharacterEntry(avatar, { preserveChat: true });
        const latest = characters.find(item => item?.avatar === avatar) ?? characters[characterId];
        if (!refreshed.ok || !latest || latest.shallow === true) {
            const detail = refreshed.detail || 'character card remained unhydrated';
            const message = `Failed to load character "${avatar}": ${detail}`;
            globalThis.toastr?.error?.(message);
            const error = new Error(message);
            error.hydrationToastShown = true;
            if (refreshed.error) {
                error.cause = refreshed.error;
            }
            throw error;
        }
    }

    function select_rm_info(type, charId, previousCharId = null) {
        if (!type) {
            globalThis.toastr.error(t`Invalid process (no 'type')`);
            return;
        }
        let displayName;
        if (type !== 'group_create') {
            displayName = String(charId).replace('.png', '');
        }

        if (type === 'char_delete') {
            globalThis.toastr.warning(t`Character Deleted: ${displayName}`, '', { escapeHtml: true });
        }
        if (type === 'char_create') {
            globalThis.toastr.success(t`Character Created: ${displayName}`, '', { escapeHtml: true });
        }
        if (type === 'group_create') {
            globalThis.toastr.success(t`Group Created`);
        }
        if (type === 'group_delete') {
            globalThis.toastr.warning(t`Group Deleted`);
        }
        if (type === 'char_import') {
            globalThis.toastr.success(t`Character Imported: ${displayName}`, '', { escapeHtml: true });
        }

        host.selectRightMenuWithAnimation('rm_characters_block');

        clearTimeout(importFlashTimeout);
        importFlashTimeout = setTimeout(function () {
            const accountStorage = host.getAccountStorage();
            if (type === 'char_import' || type === 'char_create' || type === 'char_import_no_toast') {
                const avatarFileName = charId;
                const charData = getEntitiesList({ doFilter: true });
                const charIndex = charData.findIndex((x) => x?.item?.avatar?.startsWith(avatarFileName));

                if (charIndex === -1) {
                    console.log(`Could not find character ${charId} in the list`);
                    return;
                }

                try {
                    const perPage = Number(accountStorage.getItem('Characters_PerPage')) || per_page_default;
                    const page = Math.floor(charIndex / perPage) + 1;
                    const selector = `#rm_print_characters_block [title*="${avatarFileName}"]`;
                    $('#rm_print_characters_pagination').pagination('go', page);

                    host.waitUntilCondition(() => document.querySelector(selector) !== null).then(() => {
                        const element = $(selector).parent();

                        if (element.length === 0) {
                            console.log(`Could not find element for character ${charId}`);
                            return;
                        }

                        const scrollOffset = element.offset().top - element.parent().offset().top;
                        element.parent().scrollTop(scrollOffset);
                        host.flashHighlight(element, 5000);
                    });
                } catch (e) {
                    console.error(e);
                }
            }

            if (type === 'group_create') {
                const charData = getEntitiesList({ doFilter: true });
                const charIndex = charData.findIndex((x) => String(x?.item?.id) === String(charId));

                if (charIndex === -1) {
                    console.log(`Could not find group ${charId} in the list`);
                    return;
                }

                const perPage = Number(accountStorage.getItem('Characters_PerPage')) || per_page_default;
                const page = Math.floor(charIndex / perPage) + 1;
                $('#rm_print_characters_pagination').pagination('go', page);
                const escapedId = globalThis.CSS?.escape ? globalThis.CSS.escape(String(charId)) : String(charId).replace(/"/g, '\\"');
                const selector = `#rm_print_characters_block [data-grid="${escapedId}"]`;
                host.waitUntilCondition(() => document.querySelector(selector) !== null).then(() => {
                    const element = $(selector);
                    const scrollOffset = element.offset().top - element.parent().offset().top;
                    element.parent().scrollTop(scrollOffset);
                    host.flashHighlight(element, 5000);
                }).catch((e) => {
                    console.error(e);
                });
            }
        }, 250);

        if (previousCharId) {
            const newId = characters.findIndex((x) => x.avatar == previousCharId);
            if (newId >= 0) {
                host.setCharacterId(newId);
            }
        }
    }

    function select_selected_character(chid, { switchMenu = true } = {}) {
        const character = characters[chid];
        const selectedGroup = host.getSelectedGroup();

        select_rm_create({ switchMenu });
        switchMenu && host.setMenuType('character_edit');
        $('#delete_button').css('display', 'flex');
        $('#export_button').css('display', 'flex');

        $('#rm_button_back').css('display', 'none');
        $('#create_button').attr('value', 'Save');
        $('#dupe_button').show();
        $('#create_button_label').css('display', 'none');
        $('#char_connections_button').show();

        $('#set_chat_character_settings').toggle(!selectedGroup);

        if (!selectedGroup) {
            $('#rm_button_selected_ch').children('h2').text(host.getCharacterName(character));
        }

        $('#add_avatar_button').val('');

        $('#character_popup-button-h3').text(host.getCharacterName(character));
        $('#character_name_pole').val(host.getCharacterName(character));
        $('#description_textarea').val(host.getCharacterDescription(character));
        $('#character_world').val(host.getCharacterWorld(character));
        $('#creator_notes_textarea').val(host.getCharacterCreatorNotes(character));
        $('#creator_notes_spoiler').html(host.formatCreatorNotes(host.getCharacterCreatorNotes(character), character.avatar));
        $('#character_version_textarea').val(host.getCharacterVersion(character));
        $('#system_prompt_textarea').val(host.getCharacterSystemPrompt(character));
        $('#post_history_instructions_textarea').val(host.getCharacterPostHistoryInstructions(character));
        $('#tags_textarea').val(host.getCharacterTags(character).join(', '));
        $('#creator_textarea').val(host.getCharacterCreator(character));
        $('#character_version_textarea').val(host.getCharacterVersion(character));
        $('#personality_textarea').val(host.getCharacterPersonality(character));
        $('#firstmessage_textarea').val(host.getCharacterFirstMessage(character));
        $('#scenario_pole').val(host.getCharacterScenario(character));
        $('#depth_prompt_prompt').val(host.getCharacterDepthPromptPrompt(character));
        $('#depth_prompt_depth').val(host.getCharacterDepthPromptDepth(character) ?? depth_prompt_depth_default);
        $('#depth_prompt_role').val(host.getCharacterDepthPromptRole(character) ?? depth_prompt_role_default);
        $('#talkativeness_slider').val(host.getCharacterTalkativeness(character) ?? talkativeness_default);
        $('#mes_example_textarea').val(host.getCharacterMesExample(character));

        const cardAppConfig = character.data?.extensions?.card_app;
        $('#card_app_enabled').prop('checked', !!cardAppConfig?.enabled);
        $('#card_app_entry').val(cardAppConfig?.entry || 'index.js');

        $('#selected_chat_pole').val(character.chat);
        $('#create_date_pole').val(host.timestampToMoment(character.create_date).toISOString());
        $('#avatar_url_pole').val(character.avatar);
        $('#chat_import_avatar_url').val(character.avatar);
        $('#chat_import_character_name').val(host.getCharacterName(character));
        $('#character_json_data').val(character.json_data);

        updateFavButtonState(host.isCharacterFavorite(character));

        const avatarUrl = character.avatar != 'none' ? host.getThumbnailUrl('avatar', character.avatar) : default_avatar;
        $('#avatar_load_preview').attr('src', avatarUrl);
        $('.open_alternate_greetings').data('chid', chid);
        $('#set_character_world').data('chid', chid);
        host.setWorldInfoButtonClass(chid);
        host.checkEmbeddedWorld(chid);

        $('#name_div').removeClass('displayBlock');
        $('#name_div').addClass('displayNone');
        $('#renameCharButton').css('display', '');

        $('#form_create').attr('actiontype', 'editcharacter');
        $('.form_create_bottom_buttons_block .chat_lorebook_button').show();

        const externalMediaState = host.isExternalMediaAllowed();
        $('#character_open_media_overrides').toggle(!selectedGroup);
        $('#character_media_allowed_icon').toggle(externalMediaState);
        $('#character_media_forbidden_icon').toggle(!externalMediaState);

        $('#character_source').attr('disabled', !getCharacterSource(chid) ? '' : null);

        eventSource.emit(event_types.CHARACTER_EDITOR_OPENED, chid);

        host.saveSettingsDebounced();
    }

    function select_rm_create({ switchMenu = true } = {}) {
        const createSave = create_save;

        switchMenu && host.setMenuType('create');

        if (selected_button == 'create' && createSave.avatar) {
            const addAvatarInput = $('#add_avatar_button').get(0);
            addAvatarInput.files = createSave.avatar;
            host.read_avatar_load(addAvatarInput);
        }

        switchMenu && host.selectRightMenuWithAnimation('rm_ch_create_block');

        $('#set_chat_character_settings').hide();
        $('#delete_button_div').css('display', 'none');
        $('#delete_button').css('display', 'none');
        $('#export_button').css('display', 'none');
        $('#create_button_label').css('display', '');
        $('#create_button').attr('value', 'Create');
        $('#dupe_button').hide();
        $('#char_connections_button').hide();

        $('#rm_button_back').css('display', '');
        $('#character_import_button').css('display', '');
        $('#character_popup-button-h3').text('Create character');
        $('#character_name_pole').val(createSave.name);
        $('#description_textarea').val(createSave.description);
        $('#character_world').val(createSave.world);
        $('#creator_notes_textarea').val(createSave.creator_notes);
        $('#creator_notes_spoiler').html(host.formatCreatorNotes(createSave.creator_notes, ''));
        $('#post_history_instructions_textarea').val(createSave.post_history_instructions);
        $('#system_prompt_textarea').val(createSave.system_prompt);
        $('#tags_textarea').val(createSave.tags);
        $('#creator_textarea').val(createSave.creator);
        $('#character_version_textarea').val(createSave.character_version);
        $('#personality_textarea').val(createSave.personality);
        $('#firstmessage_textarea').val(createSave.first_message);
        $('#talkativeness_slider').val(createSave.talkativeness);
        $('#scenario_pole').val(createSave.scenario);
        $('#depth_prompt_prompt').val(createSave.depth_prompt_prompt);
        $('#depth_prompt_depth').val(createSave.depth_prompt_depth);
        $('#depth_prompt_role').val(createSave.depth_prompt_role);
        $('#mes_example_textarea').val(createSave.mes_example);
        $('#avatar_url_pole').val('');
        $('#character_json_data').val('');
        $('#avatar_div').css('display', 'flex');
        $('#avatar_load_preview').attr('src', default_avatar);
        $('#renameCharButton').css('display', 'none');
        $('#name_div').removeClass('displayNone');
        $('#name_div').addClass('displayBlock');
        $('.open_alternate_greetings').data('chid', -1);
        $('#set_character_world').data('chid', -1);
        host.setWorldInfoButtonClass(undefined, !!createSave.world);
        updateFavButtonState(false);
        host.checkEmbeddedWorld();

        $('#form_create').attr('actiontype', 'createcharacter');
        $('.form_create_bottom_buttons_block .chat_lorebook_button').hide();
        $('#character_open_media_overrides').hide();
    }

    function select_rm_characters() {
        const doFullRefresh = menu_type === 'characters';
        host.setMenuType('characters');
        host.selectRightMenuWithAnimation('rm_characters_block');
        printCharacters(doFullRefresh);
    }

    function updateFavButtonState(state) {
        setFavChChecked(state);
        $('#fav_checkbox').prop('checked', state);
        $('#favorite_button').toggleClass('fav_on', state);
        $('#favorite_button').toggleClass('fav_off', !state);
    }

    async function setCharacterSettingsOverrides() {
        const selectedGroup = host.getSelectedGroup();
        const thisChid = this_chid;

        if (!selectedGroup && (thisChid === undefined || !characters[thisChid])) {
            console.warn('setCharacterSettingsOverrides() -- no selected group or character');
            return;
        }

        const chatMetadata = chat_metadata;
        const scenarioOverrideValue = chatMetadata.scenario || '';
        const exampleMessagesValue = chatMetadata.mes_example || '';
        const systemPromptValue = chatMetadata.system_prompt || '';
        const isGroup = !!selectedGroup;

        const $template = $(await host.renderTemplateAsync('scenarioOverride'));
        $template.find('[data-group="true"]').toggle(isGroup);
        $template.find('[data-character="true"]').toggle(!isGroup);
        const pendingChanges = {
            scenario: scenarioOverrideValue,
            examples: exampleMessagesValue,
            system_prompt: systemPromptValue,
        };

        const $scenario = $template.find('.chat_scenario');
        $scenario.val(scenarioOverrideValue).on('input', function () {
            pendingChanges.scenario = String($(this).val());
        });
        const $examples = $template.find('.chat_examples');
        $examples.val(exampleMessagesValue).on('input', function () {
            pendingChanges.examples = String($(this).val());
        });
        const $systemPrompt = $template.find('.chat_system_prompt');
        $systemPrompt.val(systemPromptValue).on('input', function () {
            pendingChanges.system_prompt = String($(this).val());
        });

        $template.find('.remove_scenario_override').on('click', async function () {
            const confirm = await host.Popup.show.confirm(
                t`Are you sure you want to remove all overrides?`,
                t`This action cannot be undone.`,
            );
            if (!confirm) {
                return;
            }

            $scenario.val('');
            pendingChanges.scenario = '';
            $examples.val('');
            pendingChanges.examples = '';
            $systemPrompt.val('');
            pendingChanges.system_prompt = '';
        });

        await host.callGenericPopup($template, host.POPUP_TYPE.TEXT, '', {
            wide: true,
            large: true,
            allowVerticalScrolling: true,
        });

        const liveChatMetadata = chat_metadata;
        liveChatMetadata.scenario = pendingChanges.scenario;
        liveChatMetadata.mes_example = pendingChanges.examples;
        liveChatMetadata.system_prompt = pendingChanges.system_prompt;
        await host.saveMetadata();
    }

    /**
     * Imports supported files dropped into the app window.
     * @param {File[]} files
     * @param {Map<File, string>} [data]
     * @param {object} [options]
     * @param {string} [options.preserveChat='']
     * @param {boolean} [options.replaceMode=false]
     * @returns {Promise<string[]>}
     */
    async function processDroppedFiles(files, data = new Map(), { preserveChat = '', replaceMode = false } = {}) {
        const allowedMimeTypes = [
            'application/json',
            'image/png',
            'application/yaml',
            'application/x-yaml',
            'text/yaml',
            'text/x-yaml',
        ];

        const allowedExtensions = [
            'charx',
            'byaf',
        ];

        const avatarFileNames = [];
        for (const file of files) {
            const extension = file.name.split('.').pop().toLowerCase();
            if (allowedMimeTypes.some(x => file.type.startsWith(x)) || allowedExtensions.includes(extension)) {
                const preservedName = data instanceof Map && data.get(file);
                const avatarFileName = await importCharacter(file, { preserveFileName: preservedName, preserveChat });
                if (avatarFileName !== undefined) {
                    avatarFileNames.push(avatarFileName);
                }
            } else {
                globalThis.toastr.warning(t`Unsupported file type: ` + file.name);
            }
        }

        if (!replaceMode && avatarFileNames.length > 0) {
            await importCharactersTags(avatarFileNames);
            selectImportedChar(avatarFileNames[avatarFileNames.length - 1]);
            for (const avatarFileName of avatarFileNames) {
                await eventSource.emit(event_types.CHARACTER_IMPORTED, { avatar: avatarFileName });
            }
        }

        return avatarFileNames;
    }

    async function importCharactersTags(avatarFileNames) {
        await getCharacters();
        for (let i = 0; i < avatarFileNames.length; i++) {
            if (host.getPowerUser().tag_import_setting !== host.tag_import_setting.NONE) {
                const importedCharacter = characters.find(character => character.avatar === avatarFileNames[i]);
                await host.importTags(importedCharacter);
            }
        }
    }

    function selectImportedChar(charId) {
        const thisChid = this_chid;
        let oldSelectedChar = null;
        if (thisChid !== undefined) {
            oldSelectedChar = characters[thisChid].avatar;
        }
        select_rm_info('char_import_no_toast', charId, oldSelectedChar);
    }

    async function importCharacter(file, { preserveFileName = '', importTags = false, suppressToast = false, preserveChat = '' } = {}) {
        if (isGenerationInFlight()) {
            globalThis.toastr.error(t`Cannot import characters while generating. Stop the request and try again.`, t`Import aborted`);
            throw new Error('Cannot import character while generating');
        }

        const ext = file.name.match(/\.(\w+)$/);
        if (!ext || !(['json', 'png', 'yaml', 'yml', 'charx', 'byaf'].includes(ext[1].toLowerCase()))) {
            return;
        }

        const exists = preserveFileName ? characters.find(character => character.avatar === preserveFileName) : undefined;

        const format = ext[1].toLowerCase();
        $('#character_import_file_type').val(format);
        const formData = new FormData();
        formData.append('avatar', file);
        formData.append('file_type', format);
        formData.append('user_name', name1);
        if (preserveFileName) formData.append('preserved_name', preserveFileName);
        if (preserveFileName && preserveChat) formData.append('preserved_chat', String(preserveChat));

        try {
            const result = await globalThis.fetch('/api/characters/import', {
                method: 'POST',
                body: formData,
                headers: host.getRequestHeaders({ omitContentType: true }),
                cache: 'no-cache',
            });

            if (!result.ok) {
                throw new Error(`Failed to import character: ${result.statusText}`);
            }

            const data = await result.json();

            if (data.error) {
                throw new Error(`Server returned an error: ${data.error}`);
            }

            if (data.file_name !== undefined) {
                const avatarFileName = `${data.file_name}.png`;
                await invalidateCharacterResource(avatarFileName);

                if (exists) {
                    host.bumpThumbnailVersion?.('avatar', avatarFileName);
                    if (this_chid !== undefined) {
                        await globalThis.fetch(`/thumbnail?type=avatar&file=${encodeURIComponent(avatarFileName)}`, { cache: 'reload' });
                    }
                }

                $('#character_search_bar').val('').trigger('input');

                if (exists) {
                    if (!suppressToast) {
                        globalThis.toastr.success(t`Character Replaced: ${String(data.file_name).replace('.png', '')}`);
                    }
                } else {
                    if (!suppressToast) {
                        globalThis.toastr.success(t`Character Created: ${String(data.file_name).replace('.png', '')}`);
                    }
                }
                if (importTags) {
                    await importCharactersTags([avatarFileName]);
                    selectImportedChar(data.file_name);
                    await eventSource.emit(event_types.CHARACTER_IMPORTED, { avatar: avatarFileName });
                }
                return avatarFileName;
            }
        } catch (error) {
            console.error('Error importing character', error);
            globalThis.toastr.error(t`The file is likely invalid or corrupted.`, t`Could not import character`);
        }
    }

    async function importFromURL(items, files) {
        for (const item of items) {
            if (item.type === 'text/uri-list') {
                const uriList = await new Promise((resolve) => {
                    item.getAsString((list) => { resolve(list); });
                });
                const uris = uriList.split('\n').filter(uri => uri.trim() !== '');
                try {
                    for (const uri of uris) {
                        const request = await globalThis.fetch(uri);
                        if (!request.ok) {
                            throw new Error(`HTTP ${request.status}${request.statusText ? ` ${request.statusText}` : ''}`);
                        }
                        const data = await request.blob();
                        const fileName = request.headers.get('Content-Disposition')?.split('filename=')[1]?.replace(/"/g, '') || uri.split('/').pop() || 'file.png';
                        const file = new File([data], fileName, { type: data.type });
                        files.push(file);
                    }
                } catch (error) {
                    console.error('Failed to import from URL', error);
                    globalThis.toastr?.error?.(
                        t`URL import failed: ${String(error?.message || error)}`,
                        t`Could not import character`,
                    );
                }
            }
        }
    }

    function doCharListDisplaySwitch() {
        const powerUser = host.getPowerUser();
        powerUser.charListGrid = !powerUser.charListGrid;
        document.body.classList.toggle('charListGrid', powerUser.charListGrid);
        host.saveSettingsDebounced();
    }

    async function handleDeleteCharacter(thisChid, deleteChats) {
        if (!characters[thisChid]) {
            return;
        }

        await deleteCharacter(characters[thisChid].avatar, { deleteChats });
    }

    async function deleteCharacter(characterKey, { deleteChats = true, mediaPrompt = true } = {}) {
        return await executeDeleteCharactersFlow({
            get characters() { return characters; },
            get groups() { return host.getGroups(); },
            getThisChid: () => this_chid,
            setCharacterId: host.setCharacterId,
            setCharacterName: host.setCharacterName,
            setActiveCharacter: host.setActiveCharacter,
            resetSelectedGroup: host.resetSelectedGroup,
            getSelectedGroup: host.getSelectedGroup,
            refreshActiveGroupMembers: host.refreshActiveGroupMembers,
            selectGroupMenu: host.selectGroupMenu,
            getName2: () => name2,
            getNeutralCharacterName: () => neutralCharacterName,
            confirmChatSwitchGuard: host.confirmChatSwitchGuard,
            releaseChatTransition,
            waitForChatSwitchAvailability: host.waitForChatSwitchAvailability,
            confirmTempChatClose: async () => Boolean(await host.Popup.show.confirm(
                t`You are currently in a temporary chat.`,
                t`Deleting this character will close the chat and you will lose any unsaved messages. Do you want to proceed?`,
            )),
            cancelSaveCharacterDebounced: () => host.cancelDebounce(host.getSaveCharacterDebounced()),
            setDeletionInProgress: (flag) => { setIsCharacterDeletionInProgress(Boolean(flag)); },
            fetchMediaDeletionCandidates: host.fetchMediaDeletionCandidates,
            promptMediaDeletion: host.promptMediaDeletion,
            promptBoundLorebooksDeletion: async (entries) => {
                const promptHtml = buildBoundLorebooksPromptHtml(entries, {
                    escapeHtml: (value) => host.DOMPurify.sanitize(String(value ?? '')),
                    t,
                });
                const decision = await host.callGenericPopup(promptHtml, host.POPUP_TYPE.CONFIRM);
                return decision === host.POPUP_RESULT.AFFIRMATIVE;
            },
            flushPendingSettingsSave: host.flushPendingSettingsSave,
            getRequestHeaders: host.getRequestHeaders,
            fetch: (...args) => globalThis.fetch(...args),
            reconcileServerSettingsDelta: host.reconcileServerSettingsDelta,
            syncAfterLorebooksMutated: host.syncAfterBatchLorebooksMutated,
            invalidateCharacterResource,
            accountStorage: host.getAccountStorage(),
            getCharacterName: host.getCharacterName,
            sanitizeCharacterName: (rawName) => host.DOMPurify.sanitize(String(rawName ?? '')),
            buildDefaultChatName: (charObj) => `${sanitizeDefaultChatPrefix(host.getCharacterName(charObj))} - ${host.humanizedDateTime()}`,
            notifyInfoCharDelete: (name) => select_rm_info('char_delete', name),
            teardownActiveChatUI: async () => {
                const isOpenOutdated = host.startChatOpen?.();
                let activeTransitionEpoch = null;
                let teardownSettled = false;
                try {
                    const clearPromise = host.clearChat({ clearData: true });
                    const fallbackClearEpoch = host.getChatTransitionEpoch();
                    const resolvedClearEpoch = await clearPromise;
                    const clearEpoch = resolvedClearEpoch !== undefined ? resolvedClearEpoch : fallbackClearEpoch;
                    if (clearEpoch !== null && clearEpoch !== undefined) {
                        activeTransitionEpoch = clearEpoch;
                    }
                    if (
                        isOpenOutdated?.()
                        || (clearEpoch !== null && clearEpoch !== undefined && host.getChatTransitionEpoch() !== clearEpoch)
                    ) {
                        return;
                    }
                    $('#character_cross').trigger('click');
                    $('#avatar_url_pole').val('');
                    host.setCharacterId(undefined);
                    host.setCharacterName(systemUserName);
                    host.setActiveCharacter(null);
                    host.resetSelectedGroup();
                    setThisEditMesId(undefined);
                    const liveChat = chat;
                    liveChat.splice(0, liveChat.length, ...host.getSafetyChat());
                    host.beginChatTransition();
                    const teardownEpoch = host.getChatTransitionEpoch();
                    activeTransitionEpoch = teardownEpoch;
                    setChatMetadata({});
                    releaseChatTransition(teardownEpoch);
                    teardownSettled = true;
                    $(document.getElementById('rm_button_selected_ch')).children('h2').text('');
                    setSelectedButton('characters');
                    host.setMenuType('characters');
                    host.selectRightMenuWithAnimation('rm_characters_block');
                    await host.maybeApplyCharacterBoundPreset();
                    if (isOpenOutdated?.() || host.getChatTransitionEpoch() !== teardownEpoch) return;
                    await host.printMessages();
                    if (isOpenOutdated?.() || host.getChatTransitionEpoch() !== teardownEpoch) return;
                    await printCharacters(false);
                    if (isOpenOutdated?.() || host.getChatTransitionEpoch() !== teardownEpoch) return;
                    await settleChatChanged();
                    if (isOpenOutdated?.() || host.getChatTransitionEpoch() !== teardownEpoch) return;
                    await eventSource.emit(event_types.CHAT_CHANGED, host.getCurrentChatId());
                } finally {
                    if (!teardownSettled && activeTransitionEpoch !== null && activeTransitionEpoch !== undefined) {
                        releaseChatTransition(activeTransitionEpoch);
                    }
                }
            },
            printCharacters,
            selectCharacterById,
            showUndoToast,
            emitEvent: (type, payload) => eventSource.emit(type, payload),
            eventTypes: event_types,
            toastr: globalThis.toastr,
            t,
        }, characterKey, { deleteChats, mediaPrompt });
    }

    return {
        selectCharacterById,
        printCharacters,
        characterToEntity,
        groupToEntity,
        tagToEntity,
        getEntitiesList,
        getOneCharacter,
        getCharacterSource,
        getCharacters,
        duplicateCharacter,
        renameCharacter,
        buildAvatarList,
        unshallowCharacter,
        select_rm_info,
        select_selected_character,
        setCharacterSettingsOverrides,
        processDroppedFiles,
        handleDeleteCharacter,
        deleteCharacter,
        sanitizeDefaultChatPrefix,
        select_rm_create,
        select_rm_characters,
        updateFavButtonState,
        performCharacterRename,
        importCharactersTags,
        selectImportedChar,
        importCharacter,
        importFromURL,
        doCharListDisplaySwitch,
    };
}
