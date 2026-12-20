import { Fuse, lodash } from '../lib.js';

import {
    amount_gen,
    buildObjectPatchOperationsAsync,
    characters,
    cloneAsJsonWire,
    eventSource,
    event_types,
    getRequestHeaders,
    koboldai_setting_names,
    koboldai_settings,
    main_api,
    max_context,
    nai_settings,
    novelai_setting_names,
    novelai_settings,
    online_status,
    requestAsyncDiffForNextSettingsSave,
    reconcileServerSettingsDelta,
    flushPendingSettingsSave,
    saveSettings,
    saveSettingsDebounced,
    this_chid,
} from '../script.js';
import { groups, selected_group } from './group-chats.js';
import { t } from './i18n.js';
import { instruct_presets } from './instruct-mode.js';
import { ensureKoboldPresetHydrated, kai_settings } from './kai-settings.js';
import { convertNovelPreset, ensureNovelPresetHydrated } from './nai-settings.js';
import { applyPresetBodyChangesToSettings, captureCharacterBoundSettingsSave, ensureOpenAIPresetHydrated, persistCapturedCharacterBoundSettings, getActiveCardBoundGhostSnapshot, getChatCompletionPreset, getPresetApplicationPromise, maybeApplyCharacterBoundPreset, oai_settings, openai_setting_names, openai_settings } from './openai.js';
import { decodeCardBoundOptionValue } from './lib/preset-ref-codec.js';
import {
    ensureBuiltinPresetLoaded,
    getBuiltinPresetSync,
    isAnyBuiltinPresetRefSyntax,
    isCurrentPresetSentinel,
} from './lib/builtin-presets.js';
import { readCharacterBoundStateRaw, renameCharacterBoundPreset } from './character/presets.js';
import { createPresetLineage } from './character/preset-mutation.js';
import { getContext } from './st-context.js';
import { persistPreset } from './preset-persistence.js';
import { deletePresetsBatch } from './presets/batch-delete-client.js';
import { readPresetDocument } from './named-resource-read.js';
import { invalidateResourceReadsByPrefix } from './resource-read.js';
import { createIdempotencyHeaders } from './lib/idempotency.js';
import { commitTrashToken, restoreTrashToken } from './lib/trash-client.js';
import { BULK_RESOURCE_READ_CONCURRENCY, mapWithConcurrency } from './util/concurrent-map.js';
import { peekPresetSlot, removeLazyPresetSlot, setPresetSlotHydrated } from './util/lazy-preset-slots.js';
import {
    clearPresetDeleted,
    getTrackedPresetApplicationPromise,
    lookupPresetInRawList,
    markPresetDeleted,
    synthesizeCardBoundPresetList,
} from './util/preset-hydration.js';
import { POPUP_RESULT, POPUP_TYPE, Popup } from './popup.js';
import { context_presets, getContextSettings, power_user } from './power-user.js';
import { reasoning_templates } from './reasoning.js';
import { SlashCommand } from './slash-commands/SlashCommand.js';
import { ARGUMENT_TYPE, SlashCommandArgument } from './slash-commands/SlashCommandArgument.js';
import { enumIcons } from './slash-commands/SlashCommandCommonEnumsProvider.js';
import { SlashCommandEnumValue, enumTypes } from './slash-commands/SlashCommandEnumValue.js';
import { SlashCommandParser } from './slash-commands/SlashCommandParser.js';
import { checkForSystemPromptInInstructTemplate, system_prompts } from './sysprompt.js';
import { renderTemplateAsync } from './templates.js';
import {
    ensureTextGenPresetHydrated,
    textgenerationwebui_settings as textgen_settings,
    textgenerationwebui_preset_names,
    textgenerationwebui_presets,
} from './textgen-settings.js';
import { areLookupNamesEqual, download, ensurePlainObject, equalsIgnoreCaseAndAccents, findCanonicalNameInList, getSanitizedFilename, parseJsonFile, waitUntilCondition } from './utils.js';
import {
    PRESET_LINKED_LOREBOOK_KEY,
    createPresetLinkedLorebookPayload,
    getPresetLinkedLorebookFromExtensions,
    importPresetLinkedLorebookPayload,
    loadWorldInfo,
    maybeDeleteLinkedLorebookForPresetDeletion,
    updateWorldInfoList,
    world_names,
} from './world-info.js';
import { showUndoToast } from './undo-toast.js';
import { initActionableSingleSelect } from './select2-actionable-single.js';
import { buildBulkDeleteConfirmBody } from './select2-multiselect.js';
import { downloadTextFilesAsZip } from './zip-export.js';

const presetManagers = {};
const presetExtensionWrites = new WeakMap();
const presetExtensionLineage = createPresetLineage();
const PRESET_LOREBOOK_BINDABLE_APIS = new Set(['kobold', 'novel', 'openai', 'textgenerationwebui']);

function shouldShowPresetLinkedLorebookButton(apiId) {
    return PRESET_LOREBOOK_BINDABLE_APIS.has(String(apiId || '').trim());
}

function ensurePresetLinkedLorebookButton(apiId) {
    if (!shouldShowPresetLinkedLorebookButton(apiId)) {
        return;
    }

    if ($(`[data-preset-manager-linked-lorebook="${apiId}"]`).length) {
        return;
    }

    const $anchor = $(`[data-preset-manager-restore="${apiId}"], [data-preset-manager-new="${apiId}"], [data-preset-manager-update="${apiId}"], [data-preset-manager-rename="${apiId}"]`).last();
    if (!$anchor.length) {
        return;
    }

    const title = t`Manage linked World/Lorebook`;
    const tagName = String($anchor.prop('tagName') || '').toUpperCase();
    let $button;

    if (tagName === 'I') {
        $button = $('<i />')
            .addClass('menu_button fa-solid fa-link')
            .attr('title', title);
    } else {
        $button = $('<div />')
            .addClass('menu_button menu_button_icon')
            .attr('title', title)
            .append($('<i />').addClass('fa-solid fa-link'));
        if ($anchor.hasClass('margin0')) {
            $button.addClass('margin0');
        }
    }

    $button
        .attr('data-i18n', '[title]Manage linked World/Lorebook')
        .attr('data-preset-manager-linked-lorebook', apiId);
    $anchor.after($button);
}

function ensurePresetEmbeddedRegexImportButton(apiId) {
    if ($(`[data-preset-manager-reimport-regex="${apiId}"]`).length) {
        return;
    }

    const $anchor = $(`[data-preset-manager-linked-lorebook="${apiId}"], [data-preset-manager-restore="${apiId}"], [data-preset-manager-new="${apiId}"], [data-preset-manager-update="${apiId}"], [data-preset-manager-rename="${apiId}"]`).last();
    if (!$anchor.length) {
        return;
    }

    const title = t`Import embedded regex scripts`;
    const tagName = String($anchor.prop('tagName') || '').toUpperCase();
    let $button;

    if (tagName === 'I') {
        $button = $('<i />')
            .addClass('menu_button fa-solid fa-file-import')
            .attr('title', title);
    } else {
        $button = $('<div />')
            .addClass('menu_button menu_button_icon')
            .attr('title', title)
            .append($('<i />').addClass('fa-solid fa-file-import'));
        if ($anchor.hasClass('margin0')) {
            $button.addClass('margin0');
        }
    }

    $button
        .attr('data-i18n', '[title]Import embedded regex scripts')
        .attr('data-preset-manager-reimport-regex', apiId);
    $anchor.after($button);
}

async function promptLorebookNameToBind(worldNames, defaultName = '') {
    const names = Array.isArray(worldNames) ? worldNames : [];
    if (!names.length) {
        return '';
    }

    const selectedName = names.includes(defaultName) ? defaultName : names[0];
    const $container = $('<div class="flex-container flexFlowColumn gap8"></div>');
    const $label = $('<div></div>').text(t`Select a World/Lorebook to link with this preset.`);
    const $select = $('<select class="text_pole width100p"></select>');
    for (const name of names) {
        const $option = $('<option></option>').val(name).text(name);
        if (name === selectedName) {
            $option.prop('selected', true);
        }
        $select.append($option);
    }
    $container.append($label, $select);

    const popup = new Popup($container, POPUP_TYPE.CONFIRM, '', {
        okButton: t`Link`,
        cancelButton: t`Cancel`,
        leftAlign: true,
    });
    const result = await popup.show();
    if (result !== POPUP_RESULT.AFFIRMATIVE) {
        return '';
    }

    return String($select.val() || '').trim();
}

async function managePresetLinkedLorebook(apiId) {
    const presetManager = getPresetManager(apiId);
    if (!presetManager) {
        console.warn(`Preset Manager not found for API: ${apiId}`);
        return;
    }

    const presetName = String(presetManager.getSelectedPresetName() || '').trim();
    if (!presetName) {
        toastr.warning(t`No preset selected.`);
        return;
    }

    const extensions = ensurePlainObject(presetManager.readPresetExtensionField({ name: presetName, path: '' }) || {});
    const payload = getPresetLinkedLorebookFromExtensions(extensions);

    if (payload) {
        const existing = world_names?.includes(payload.name) ? await loadWorldInfo(payload.name) : null;
        const canImport = !(existing && (await buildObjectPatchOperationsAsync(existing, payload.data)).length === 0);
        const header = t`This preset has a linked World/Lorebook.`;
        const body = `${t`Preset`}: <code>${presetName}</code><br>${t`Linked World/Lorebook`}: <code>${payload.name}</code><br><br>${t`Import and activate it now?`}`;
        const action = await Popup.show.confirm(header, body, {
            okButton: canImport ? t`Import` : false,
            cancelButton: t`Close`,
            customButtons: [
                {
                    text: t`Unlink`,
                    result: POPUP_RESULT.CUSTOM1,
                },
            ],
        });
        if (canImport && action === POPUP_RESULT.AFFIRMATIVE) {
            const imported = await importPresetLinkedLorebookPayload(payload);
            if (imported) {
                toastr.success(t`Imported and activated linked World/Lorebook from preset.`);
            } else {
                toastr.error(t`Failed to import linked World/Lorebook from preset.`);
            }
            return;
        }

        if (action !== POPUP_RESULT.CUSTOM1) {
            return;
        }

        const shouldUnlink = await Popup.show.confirm(
            t`Unlink linked World/Lorebook?`,
            `${t`Preset`}: <code>${presetName}</code><br>${t`Linked World/Lorebook`}: <code>${payload.name}</code>`,
            {
                okButton: t`Unlink`,
                cancelButton: t`Keep`,
            },
        );
        if (shouldUnlink !== POPUP_RESULT.AFFIRMATIVE) {
            return;
        }

        const nextExtensions = structuredClone(extensions);
        delete nextExtensions[PRESET_LINKED_LOREBOOK_KEY];
        await presetManager.writePresetExtensionField({ name: presetName, path: '', value: nextExtensions });
        toastr.success(t`Linked World/Lorebook removed from preset.`);
        return;
    }

    await updateWorldInfoList();
    const worldNames = Array.isArray(world_names) ? [...world_names] : [];
    if (!worldNames.length) {
        toastr.info(t`No World/Lorebook available to link.`);
        return;
    }

    const worldName = await promptLorebookNameToBind(worldNames, worldNames[0]);
    if (!worldName) {
        return;
    }

    const data = await loadWorldInfo(worldName);
    if (!data) {
        toastr.error(t`Failed to load the selected World/Lorebook.`);
        return;
    }

    const nextExtensions = structuredClone(extensions);
    nextExtensions[PRESET_LINKED_LOREBOOK_KEY] = createPresetLinkedLorebookPayload(worldName, data);
    await presetManager.writePresetExtensionField({ name: presetName, path: '', value: nextExtensions });
    toastr.success(t`Linked World/Lorebook saved to the current preset.`);
}

/**
 * Automatically select a preset for current API based on character or group name.
 * Resolves only after the selected preset has finished applying.
 * @returns {Promise<void>}
 */
export async function autoSelectPreset() {
    const presetManager = getPresetManager();

    if (!presetManager) {
        console.debug(`Preset Manager not found for API: ${main_api}`);
        return;
    }

    if (main_api === 'openai' && !selected_group) {
        const lukerExtensions = characters?.[this_chid]?.data?.extensions?.luker;
        const hasExplicitCharacterPresetConfig = lukerExtensions && typeof lukerExtensions === 'object'
            && Object.prototype.hasOwnProperty.call(lukerExtensions, 'chat_completion_preset');
        const rawBoundPreset = hasExplicitCharacterPresetConfig ? lukerExtensions.chat_completion_preset : undefined;
        const boundPresetName = typeof rawBoundPreset === 'string'
            ? rawBoundPreset.trim()
            : String(rawBoundPreset?.defaultPresetName || rawBoundPreset?.name || '').trim();

        if (hasExplicitCharacterPresetConfig) {
            if (boundPresetName) {
                console.debug('Skipping OpenAI preset auto-selection because the current character has an explicit bound preset.');
            } else {
                console.debug('Skipping OpenAI preset auto-selection because the current character explicitly cleared character-bound preset selection.');
            }
            return;
        }
    }

    const name = selected_group ? groups.find(x => x.id == selected_group)?.name : characters[this_chid]?.name;

    if (!name) {
        console.debug(`Preset candidate not found for API: ${main_api}`);
        return;
    }

    const preset = presetManager.findPreset(name);
    const selectedPreset = presetManager.getSelectedPreset();

    if (preset === selectedPreset) {
        console.debug(`Preset already selected for API: ${main_api}, name: ${name}`);
        return;
    }

    if (preset !== undefined && preset !== null) {
        console.log(`Preset found for API: ${main_api}, name: ${name}`);
        await presetManager.selectPreset(preset);
    }
}

/**
 * Gets a preset manager by API id.
 * @param {string} apiId API id
 * @returns {PresetManager} Preset manager
 */
export function getPresetManager(apiId = '') {
    if (apiId === 'koboldhorde') {
        apiId = 'kobold';
    }
    if (!apiId) {
        apiId = main_api == 'koboldhorde' ? 'kobold' : main_api;
    }

    if (!Object.keys(presetManagers).includes(apiId)) {
        return null;
    }

    return presetManagers[apiId];
}

/**
 * Persists preset extension changes back into the active character-bound OpenAI preset snapshot.
 * This keeps character-bound preset payloads in sync when extensions such as preset regex scripts mutate.
 *
 * @param {object} options
 * @param {object} options.target
 * @param {string|Array<string|number>} options.path
 * @param {any} options.value
 * @returns {Promise<void>}
 */
async function syncCharacterBoundOpenAIPresetExtensionField({ target, path, value }) {
    return persistCapturedCharacterBoundSettings(target.captured, { path, value });
}

/**
 * Registers preset managers for all select elements with data-preset-manager-for attribute.
 */
function registerPresetManagers() {
    $('select[data-preset-manager-for]').each((_, e) => {
        if (e instanceof HTMLSelectElement && !e.dataset.lukerAsyncDiffBound) {
            e.dataset.lukerAsyncDiffBound = '1';
            e.addEventListener('change', () => {
                requestAsyncDiffForNextSettingsSave();
            }, { capture: true });
        }

        const forData = String($(e).data('preset-manager-for') || '');
        const apiIds = forData.split(',').map((apiId) => String(apiId || '').trim()).filter(Boolean);
        let primaryManager = null;

        for (const apiId of apiIds) {
            console.debug(`Registering preset manager for API: ${apiId}`);
            presetManagers[apiId] = new PresetManager($(e), apiId);
            ensurePresetLinkedLorebookButton(apiId);
            ensurePresetEmbeddedRegexImportButton(apiId);
            primaryManager ??= presetManagers[apiId];
        }

        if (primaryManager && e instanceof HTMLSelectElement && !e.dataset.lukerActionableSingleSelectBound) {
            e.dataset.lukerActionableSingleSelectBound = '1';
            initActionableSingleSelect($(e), {
                searchInputPlaceholder: t`Search...`,
                deleteButtonTitle: primaryManager.isAdvancedFormatting() ? t`Delete template` : t`Delete preset`,
                canDelete: ({ text, element }) => primaryManager.canDeletePreset(text, element),
                onDelete: async ({ text, element }) => {
                    await primaryManager.deletePresetInteractive(text, element);
                },
                onBulkDelete: async (items) => {
                    await primaryManager.deletePresetsInteractive(items.map((item) => item.text));
                },
                bulkDeleteButtonTitle: primaryManager.isAdvancedFormatting() ? t`Delete template` : t`Delete preset`,
                onBulkExport: async (items) => {
                    try {
                        await primaryManager.exportPresetsAsZip(items.map((item) => item.text));
                    } catch (error) {
                        console.error('Failed to export presets', error);
                        toastr.error(String(error?.message || error), t`Failed to export presets`);
                    }
                },
                bulkExportButtonTitle: t`Export`,
                selectAllTitle: t`Select all`,
                selectedLabel: t`Selected`,
                select2Options: {
                    width: '100%',
                },
                presetGroupCallbacks: {
                    getGroups: () => primaryManager.getPresetGroups(),
                    getGroupForPreset: (name) => primaryManager.getGroupForPreset(name),
                    getGroupDepth: (groupId) => primaryManager.getGroupDepth(groupId),
                    rebuild: () => {
                        primaryManager.rebuildSelectWithGroups();
                    },
                    createGroup: async (name, parentId) => {
                        const id = primaryManager.createPresetGroup(name, parentId || null);
                        return id;
                    },
                    renameGroup: async (groupId, newName) => {
                        primaryManager.renamePresetGroup(groupId, newName);
                    },
                    deleteGroup: async (groupId) => {
                        primaryManager.deletePresetGroup(groupId);
                    },
                    addToGroup: async (presetName, groupId) => {
                        primaryManager.addPresetToGroup(presetName, groupId);
                    },
                    removeFromGroup: async (presetName) => {
                        primaryManager.removePresetFromGroup(presetName);
                    },
                },
            });
        }
    });
}


class PresetManager {
    constructor(select, apiId) {
        this.select = select;
        this.apiId = apiId;
    }

    static masterSections = {
        'instruct': {
            name: 'Instruct Template',
            getData: () => {
                const manager = getPresetManager('instruct');
                const name = manager.getSelectedPresetName();
                return manager.getPresetSettings(name);
            },
            setData: (data) => {
                const manager = getPresetManager('instruct');
                const name = data.name;
                return manager.savePreset(name, data);
            },
            isValid: (data) => PresetManager.isPossiblyInstructData(data),
        },
        'context': {
            name: 'Context Template',
            getData: () => {
                const manager = getPresetManager('context');
                const name = manager.getSelectedPresetName();
                return manager.getPresetSettings(name);
            },
            setData: (data) => {
                const manager = getPresetManager('context');
                const name = data.name;
                return manager.savePreset(name, data);
            },
            isValid: (data) => PresetManager.isPossiblyContextData(data),
        },
        'sysprompt': {
            name: 'System Prompt',
            getData: () => {
                const manager = getPresetManager('sysprompt');
                const name = manager.getSelectedPresetName();
                return manager.getPresetSettings(name);
            },
            setData: (data) => {
                const manager = getPresetManager('sysprompt');
                const name = data.name;
                return manager.savePreset(name, data);
            },
            isValid: (data) => PresetManager.isPossiblySystemPromptData(data),
        },
        'preset': {
            name: 'Text Completion Preset',
            getData: () => {
                const manager = getPresetManager('textgenerationwebui');
                const name = manager.getSelectedPresetName();
                const data = manager.getPresetSettings(name);
                data.name = name;
                return data;
            },
            setData: (data) => {
                const manager = getPresetManager('textgenerationwebui');
                const name = data.name;
                return manager.savePreset(name, data);
            },
            isValid: (data) => PresetManager.isPossiblyTextCompletionData(data),
        },
        'reasoning': {
            name: 'Reasoning Formatting',
            getData: () => {
                const manager = getPresetManager('reasoning');
                const name = manager.getSelectedPresetName();
                return manager.getPresetSettings(name);
            },
            setData: (data) => {
                const manager = getPresetManager('reasoning');
                const name = data.name;
                return manager.savePreset(name, data);
            },
            isValid: (data) => PresetManager.isPossiblyReasoningData(data),
        },
        'srw': {
            name: 'Start Reply With',
            getData: () => {
                return {
                    value: power_user.user_prompt_bias ?? '',
                    show: power_user.show_user_prompt_bias ?? false,
                };
            },
            setData: (data) => {
                power_user.user_prompt_bias = data.value ?? '';
                power_user.show_user_prompt_bias = data.show ?? false;
                $('#start_reply_with').val(power_user.user_prompt_bias);
                $('#chat-show-reply-prefix-checkbox').prop('checked', power_user.show_user_prompt_bias);
                return saveSettingsDebounced();
            },
            isValid: (data) => PresetManager.isPossiblyStartReplyWithData(data),
        },
    };

    static isPossiblyInstructData(data) {
        const instructProps = ['name', 'input_sequence', 'output_sequence'];
        return data && instructProps.every(prop => Object.keys(data).includes(prop));
    }

    static isPossiblyContextData(data) {
        const contextProps = ['name', 'story_string'];
        return data && contextProps.every(prop => Object.keys(data).includes(prop));
    }

    static isPossiblySystemPromptData(data) {
        const sysPromptProps = ['name', 'content'];
        return data && sysPromptProps.every(prop => Object.keys(data).includes(prop));
    }

    static isPossiblyTextCompletionData(data) {
        const textCompletionProps = ['temp', 'top_k', 'top_p', 'rep_pen'];
        return data && textCompletionProps.every(prop => Object.keys(data).includes(prop));
    }

    static isPossiblyReasoningData(data) {
        const reasoningProps = ['name', 'prefix', 'suffix', 'separator'];
        return data && reasoningProps.every(prop => Object.keys(data).includes(prop));
    }

    static isPossiblyStartReplyWithData(data) {
        return data && 'value' in data && 'show' in data;
    }

    /**
     * Imports master settings from JSON data.
     * @param {object} data Data to import
     * @param {string} fileName File name
     * @returns {Promise<void>}
     */
    static async performMasterImport(data, fileName) {
        if (!data || typeof data !== 'object') {
            toastr.error(t`Invalid data provided for master import`);
            return;
        }

        // Check for legacy file imports
        // 1. Instruct Template
        if (this.isPossiblyInstructData(data)) {
            toastr.info(t`Importing instruct template...`, t`Instruct template detected`);
            return await getPresetManager('instruct').savePreset(data.name, data);
        }

        // 2. Context Template
        if (this.isPossiblyContextData(data)) {
            toastr.info(t`Importing as context template...`, t`Context template detected`);
            return await getPresetManager('context').savePreset(data.name, data);
        }

        // 3. System Prompt
        if (this.isPossiblySystemPromptData(data)) {
            toastr.info(t`Importing as system prompt...`, t`System prompt detected`);
            return await getPresetManager('sysprompt').savePreset(data.name, data);
        }

        // 4. Text Completion settings
        if (this.isPossiblyTextCompletionData(data)) {
            toastr.info(t`Importing as settings preset...`, t`Text Completion settings detected`);
            return await getPresetManager('textgenerationwebui').savePreset(fileName, data);
        }

        // 5. Reasoning Template
        if (this.isPossiblyReasoningData(data)) {
            toastr.info(t`Importing as reasoning template...`, t`Reasoning template detected`);
            return await getPresetManager('reasoning').savePreset(data.name, data);
        }

        const validSections = [];
        for (const [key, section] of Object.entries(this.masterSections)) {
            if (key in data && section.isValid(data[key])) {
                validSections.push(key);
            }
        }

        if (validSections.length === 0) {
            toastr.error(t`No valid sections found in imported data`);
            return;
        }

        const sectionNames = validSections.reduce((acc, key) => {
            acc[key] = { key: key, name: this.masterSections[key].name, preset: data[key]?.name || '' };
            return acc;
        }, {});

        const html = $(await renderTemplateAsync('masterImport', { sections: sectionNames }));
        const popup = new Popup(html, POPUP_TYPE.CONFIRM, '', {
            okButton: t`Import`,
            cancelButton: t`Cancel`,
        });

        const result = await popup.show();

        // Import cancelled
        if (result !== POPUP_RESULT.AFFIRMATIVE) {
            return;
        }

        const importedSections = [];
        const confirmedSections = html.find('input:checked').map((_, el) => el instanceof HTMLInputElement && el.value).get();

        if (confirmedSections.length === 0) {
            toastr.info(t`No sections selected for import`);
            return;
        }

        for (const section of confirmedSections) {
            const sectionData = data[section];
            const masterSection = this.masterSections[section];
            if (sectionData && masterSection) {
                await masterSection.setData(sectionData);
                importedSections.push(masterSection.name);
            }
        }

        toastr.success(t`Imported ${importedSections.length} settings: ${importedSections.join(', ')}`);
    }

    /**
     * Exports master settings to JSON data.
     * @returns {Promise<string>} JSON data
     */
    static async performMasterExport() {
        const sectionNames = Object.entries(this.masterSections).reduce((acc, [key, section]) => {
            acc[key] = { key: key, name: section.name, checked: !['preset', 'srw'].includes(key) };
            return acc;
        }, {});
        const html = $(await renderTemplateAsync('masterExport', { sections: sectionNames }));

        const popup = new Popup(html, POPUP_TYPE.CONFIRM, '', {
            okButton: t`Export`,
            cancelButton: t`Cancel`,
        });

        const result = await popup.show();

        // Export cancelled
        if (result !== POPUP_RESULT.AFFIRMATIVE) {
            return;
        }

        const confirmedSections = html.find('input:checked').map((_, el) => el instanceof HTMLInputElement && el.value).get();
        const data = {};

        if (confirmedSections.length === 0) {
            toastr.info(t`No sections selected for export`);
            return;
        }

        for (const section of confirmedSections) {
            const masterSection = this.masterSections[section];
            if (masterSection) {
                data[section] = masterSection.getData();
            }
        }

        return JSON.stringify(data, null, 4);
    }

    /**
     * Gets all preset names.
     * @returns {string[]} List of preset names
     */
    getAllPresets() {
        return Array.from(new Set(
            $(this.select)
                .find('option')
                .filter((_, el) => el.dataset?.presetGroupHeader !== 'true')
                .map((_, el) => String(el.text ?? '').replace(/^[\u00A0]+/, ''))
                .toArray()
                .filter(Boolean),
        ));
    }

    /**
     * Resolves a preset name to the canonical name currently present in the UI.
     * @param {string} name
     * @returns {string}
     */
    resolvePresetName(name) {
        return findCanonicalNameInList(this.getAllPresets(), name) || String(name || '').trim();
    }

    /**
     * Finds a preset option element by name and origin.
     * Defaults to global options so card-bound ghost options prepended at the
     * top of `#settings_preset_openai` never shadow same-name global presets.
     * @param {string} name Preset name
     * @param {{ origin?: 'global' | 'character' | 'any' | { kind: 'global' } | { kind: 'character', avatar?: string } }} [options]
     * @returns {HTMLOptionElement | null}
     */
    _findPresetOptionElement(name, { origin = 'global' } = {}) {
        const originKind = typeof origin === 'string' ? origin : (origin?.kind || 'global');
        const requiredAvatar = typeof origin === 'object' && origin?.kind === 'character'
            ? String(origin.avatar || '').trim()
            : '';
        const matchingOptions = $(this.select).find('option').filter(function () {
            if (this.dataset?.presetGroupHeader === 'true') {
                return false;
            }
            const isCardBound = this.getAttribute('data-luker-char-bound') === '1';
            if (originKind === 'global' && isCardBound) {
                return false;
            }
            if (originKind === 'character') {
                if (!isCardBound) {
                    return false;
                }
                if (requiredAvatar) {
                    const decoded = decodeCardBoundOptionValue(String(this.value ?? ''));
                    if (decoded?.avatar !== requiredAvatar) {
                        return false;
                    }
                }
            }
            return true;
        });

        const optionNames = matchingOptions
            .map((_, el) => String(el.textContent ?? '').replace(/^[\u00A0]+/, '').trim())
            .toArray()
            .filter(Boolean);
        const canonical = findCanonicalNameInList(optionNames, name) || String(name || '').trim();
        if (!canonical) {
            return null;
        }
        return matchingOptions.filter(function () {
            const cleanText = String(this.textContent ?? '').replace(/^[\u00A0]+/, '').trim();
            return cleanText === canonical;
        }).get(0) ?? null;
    }

    /**
     * Finds a preset by name.
     * @param {string} name Preset name
     * @param {{ origin?: 'global' | 'character' | 'any' | { kind: 'global' } | { kind: 'character', avatar?: string } }} [options]
     * @returns {any} Preset value
     */
    findPreset(name, options = {}) {
        const option = this._findPresetOptionElement(name, options);
        return option ? option.value : undefined;
    }

    /**
     * Returns the origin descriptor of the currently selected preset option.
     * @returns {{ kind: 'global' } | { kind: 'character', avatar: string }}
     */
    getSelectedPresetOrigin() {
        if (this.apiId === 'openai') {
            const selectedOpt = $(this.select).find('option:selected');
            if (selectedOpt.attr?.('data-luker-char-bound') === '1') {
                const decoded = decodeCardBoundOptionValue(String(selectedOpt.val() ?? ''));
                if (decoded?.avatar) {
                    return { kind: 'character', avatar: decoded.avatar };
                }
            }
        }
        return { kind: 'global' };
    }

    /**
     * Gets the selected preset value.
     *
     * For card-bound ghost `<option>`s the raw `.val()` is an opaque
     * encoded sentinel (`__luker_card__::<enc(avatar)>::<enc(name)>`)
     * that upstream third-party consumers cannot dereference —
     * `presets[Number(sentinel)]` is `presets[NaN]`. To preserve the
     * upstream contract ("selected value is an index into
     * `getPresetList().presets`"), we look up the synthesized index
     * that `getPresetList()` injects for the active ghost body and
     * return it as a numeric-string. Non-ghost selections are unchanged.
     * @returns {any} Selected preset value
     */
    getSelectedPreset() {
        const $sel = $(this.select);
        const selectedOpt = $sel.find('option:selected');
        if (this.apiId === 'openai' && selectedOpt.attr?.('data-luker-char-bound') === '1') {
            const ghost = getActiveCardBoundGhostSnapshot();
            if (ghost) {
                const { preset_names } = this.getPresetList();
                const idx = preset_names?.[ghost.name];
                if (Number.isInteger(idx)) return String(idx);
            }
        }
        return selectedOpt.val();
    }

    /**
     * Gets the selected preset name.
     * @returns {string} Selected preset name
     */
    getSelectedPresetName() {
        return $(this.select).find('option:selected').text();
    }

    /**
     * Returns true if the provided preset can be deleted from the UI.
     * @param {string} name
     * @param {HTMLOptionElement|null} [optionElement]
     * @returns {boolean}
     */
    canDeletePreset(name, optionElement = null) {
        if (optionElement instanceof HTMLOptionElement && optionElement.dataset?.presetGroupHeader === 'true') {
            return false;
        }

        const resolvedName = this.resolvePresetName(name);
        if (!resolvedName) {
            return false;
        }

        const resolvedOptionElement = optionElement instanceof HTMLOptionElement
            ? optionElement
            : this._findPresetOptionElement(resolvedName, { origin: 'global' });

        if (!(resolvedOptionElement instanceof HTMLOptionElement)) {
            return false;
        }

        if (this.apiId === 'openai' && resolvedOptionElement.getAttribute('data-luker-char-bound') === '1') {
            return false;
        }

        const value = String(resolvedOptionElement.value ?? '');

        return Boolean(value) && value !== 'gui';
    }

    /**
     * Selects a preset by option value.
     * The returned promise resolves when the preset is fully applied. Chat Completion presets
     * apply asynchronously after the change event, so callers that run follow-up commands
     * (e.g. /preset followed by /api) must await it to avoid overriding their own changes.
     * @param {string} value Preset option value
     * @returns {Promise<void>}
     */
    async selectPreset(value) {
        const option = $(this.select).filter(function () {
            return $(this).val() === value;
        });
        option.prop('selected', true);
        $(this.select).val(value).trigger('change');
        if (this.apiId === 'openai') {
            await getPresetApplicationPromise();
        } else {
            await getTrackedPresetApplicationPromise(this.apiId);
        }
    }

    /**
     * Updates the preset select element with the current API presets.
     * @param {object} [options] Options for saving the preset
     * @param {boolean} [options.skipUpdate=false] If true, skips updating the preset list after saving.
     */
    async updatePreset(option = { skipUpdate: false }) {
        const selected = $(this.select).find('option:selected');
        console.log(selected);

        if (selected.val() == 'gui') {
            toastr.info(t`Cannot update GUI preset`);
            return;
        }

        const name = selected.text();
        await this.savePreset(name, undefined, option);

        const successToast = !this.isAdvancedFormatting() ? t`Preset updated` : t`Template updated`;
        toastr.success(successToast);
    }

    /**
     * Saves the currently selected preset with a new name.
     */
    async savePresetAs() {
        const inputValue = this.getSelectedPresetName();
        const popupText = !this.isAdvancedFormatting() ? '<h4>' + t`Hint: Use a character/group name to bind preset to a specific chat.` + '</h4>' : '';
        const headerText = !this.isAdvancedFormatting() ? t`Preset name:` : t`Template name:`;
        const name = await Popup.show.input(headerText, popupText, inputValue);
        if (!name) {
            console.log('Preset name not provided');
            return;
        }

        await this.savePreset(name);

        const successToast = !this.isAdvancedFormatting() ? t`Preset saved` : t`Template saved`;
        toastr.success(successToast);
    }

    /**
     * Resolve whether a save should land on the active character-card preset
     * slot.
     *
     * The selected ghost body is the live object exposed by
     * `getPresetList()`, so identity is the reliable signal for "this is the
     * active card-bound preset". A detached body under the same name is
     * treated as the global path, which makes `savePreset(name, copy)`
     * usable for creating or updating a global preset with that name even when
     * an active card-bound preset shares the name. Non-selected card
     * slots also stay on the global path; promoting a slot to the global
     * library is a legitimate operation, so a name alone cannot imply a card
     * write.
     *
     * @param {string} name
     * @param {object|undefined} settings
     * @returns {{character: object, name: string, ghostValue: string} | null}
     */
    resolveCharacterBoundSaveTarget(name, settings) {
        if (this.apiId !== 'openai') {
            return null;
        }
        const requestedName = String(name || '').trim();
        if (!requestedName) {
            return null;
        }

        const ghost = getActiveCardBoundGhostSnapshot();
        if (!ghost || !areLookupNamesEqual(ghost.name, requestedName)) {
            return null;
        }
        if (settings != null && settings !== ghost.body) {
            // Detached body + selected card-bound name: global path. This is
            // the collision / save-as case.
            return null;
        }

        const ctx = getContext();
        const avatar = decodeCardBoundOptionValue(ghost.ghostValue)?.avatar;
        const character = avatar ? ctx.characters?.find?.(c => c && c.avatar === avatar) : null;
        if (!character) {
            throw new Error(`savePreset: character not found for card-bound preset '${requestedName}'`);
        }
        return { character, name: ghost.name, ghostValue: ghost.ghostValue };
    }

    /**
     * Saves a preset with the given name and settings.
     *
     * When the active OpenAI preset is a card-bound ghost and `name` matches
     * it, the body is written to the character card instead of the global
     * preset library. Passing the live body from `getPresetList()` (or
     * omitting `settings`) targets the card; a detached body targets the
     * global path.
     *
     * @param {string} name Name of the preset to save
     * @param {object} [settings] Settings to save as the preset. If not provided, uses the current preset settings.
     * @param {object} [options] Options for saving the preset
     * @param {boolean} [options.skipUpdate=false] If true, skips updating the preset list after saving.
     * @param {boolean} [options.select=true] If true, the freshly saved preset becomes the active one when the list updates.
     */
    async savePreset(name, settings, { skipUpdate = false, select = true } = {}) {
        if (settings !== undefined && (!settings || typeof settings !== 'object' || Array.isArray(settings) || settings._summary === true)) {
            const receivedType = settings === null
                ? 'null'
                : (Array.isArray(settings) ? 'array' : (settings?._summary === true ? 'unhydrated summary stub' : typeof settings));
            const errorMessage = `Cannot save preset "${name}": settings payload must be a hydrated object (received ${receivedType})`;
            console.error(errorMessage);
            throw new Error(errorMessage);
        }

        if (this.apiId === 'instruct' && settings) {
            await checkForSystemPromptInInstructTemplate(name, settings);
        }

        if (this.apiId === 'novel' && settings) {
            settings = convertNovelPreset(settings);
        }

        const preset = settings === undefined ? this.getPresetSettings(name) : settings;

        const characterBoundTarget = this.resolveCharacterBoundSaveTarget(name, settings);
        if (characterBoundTarget) {
            const target = captureCharacterBoundSettingsSave(oai_settings);
            if (!target || target.ghostValue !== characterBoundTarget.ghostValue) {
                throw new Error('Character-bound preset target changed before save');
            }
            target.body = cloneAsJsonWire(preset);
            await persistCapturedCharacterBoundSettings(target);
            const selected = getActiveCardBoundGhostSnapshot();
            if (characters[target.id] === target.character && Number(this_chid) === target.id
                && selected?.ghostValue === target.ghostValue && selected.body === target.cached.body) {
                applyPresetBodyChangesToSettings(target.before, target.body);
                // Card slot was already persisted above; pass cardPresetOwner so
                // SETTINGS_UPDATED does not trigger a second card write.
                const outcome = await saveSettings(0, { cardPresetOwner: { source: {} } });
                if (!outcome?.ok && outcome?.status !== 'deferred') throw new Error(`Character-bound preset settings save ${outcome?.status}`);
            }
            return;
        }

        const saveResult = await persistPreset({
            apiId: this.apiId,
            name,
            preset,
        });

        if (!saveResult.ok) {
            toastr.error(t`Check the server connection and reload the page to prevent data loss.`, t`Preset could not be saved`);
            console.error('Preset could not be saved', saveResult.response);
            throw new Error('Preset could not be saved');
        }

        const data = saveResult.data || { name };
        name = data.name;

        if (skipUpdate) {
            console.debug(`Preset ${name} saved, but not updating the list`);
            return;
        }

        this.updateList(name, preset, { select });
    }

    /**
     * Renames the currently selected preset atomically via `/api/presets/rename`.
     * @param {string} newName New name for the preset
     */
    async renamePreset(newName) {
        const oldName = this.getSelectedPresetName();
        if (!oldName || !newName || equalsIgnoreCaseAndAccents(oldName, newName)) {
            throw new Error('New name must be different from old name');
        }
        let errorToasted = false;
        try {
            const headers = createIdempotencyHeaders(getRequestHeaders());
            await flushPendingSettingsSave();

            const response = await fetch('/api/presets/rename', {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    apiId: this.apiId,
                    oldName,
                    newName,
                }),
                cache: 'no-cache',
            });

            if (!response.ok) {
                const errPayload = await response.json().catch(() => null);
                if (response.status === 503 || errPayload?.error === 'storage_read_only') {
                    toastr.error(t`Storage is currently read-only.`);
                } else if (
                    response.status === 409
                    || errPayload?.code === 'rename_target_exists'
                    || errPayload?.code === 'preset_state_rename_collision'
                ) {
                    toastr.error(t`A preset with that name already exists.`);
                } else {
                    toastr.error(t`Check the server connection and reload the page to prevent data loss.`, t`Preset could not be renamed`);
                }
                errorToasted = true;
                throw new Error(errPayload?.error || `Preset rename failed (${response.status})`);
            }

            const result = await response.json();
            const canonicalOldName = result.oldName || oldName;
            const canonicalNewName = result.newName || newName;

            markPresetDeleted(this.apiId, canonicalOldName);
            clearPresetDeleted(this.apiId, canonicalNewName);

            reconcileServerSettingsDelta(result.settingsDelta?.operations || []);
            invalidateResourceReadsByPrefix('/api/presets/');

            const { preset_names, presets, settings } = this.getPresetListRaw();
            const isAdvanced = this.isAdvancedFormatting();
            const $targetOption = $(this.select).find('option').filter(function () {
                if (this.dataset?.presetGroupHeader === 'true') {
                    return false;
                }
                if (this.getAttribute('data-luker-char-bound') === '1') {
                    return false;
                }
                return areLookupNamesEqual(String($(this).text() || '').replace(/^[\u00A0]+/, ''), canonicalOldName);
            }).first();

            if (this.isKeyedApi()) {
                if (!isAdvanced) {
                    const nameIdx = preset_names.indexOf(canonicalOldName);
                    if (nameIdx !== -1) {
                        preset_names[nameIdx] = canonicalNewName;
                    }
                    if (nameIdx !== -1 && presets[nameIdx] && typeof presets[nameIdx] === 'object' && ('name' in presets[nameIdx] || presets[nameIdx]._summary === true)) {
                        presets[nameIdx].name = canonicalNewName;
                    }
                } else {
                    const presetIdx = presets.findIndex((p) => p && typeof p === 'object' && p.name === canonicalOldName);
                    if (presetIdx !== -1 && presets[presetIdx]) {
                        presets[presetIdx].name = canonicalNewName;
                    }
                }
                if ($targetOption.length) {
                    $targetOption.val(canonicalNewName).text(canonicalNewName);
                }
                $(this.select).val(canonicalNewName);
            } else {
                const idx = preset_names[canonicalOldName];
                if (idx !== undefined) {
                    delete preset_names[canonicalOldName];
                    preset_names[canonicalNewName] = idx;
                    if (presets[idx] && typeof presets[idx] === 'object' && ('name' in presets[idx] || presets[idx]._summary === true)) {
                        presets[idx].name = canonicalNewName;
                    }
                }
                if ($targetOption.length) {
                    $targetOption.text(canonicalNewName);
                }
                if (idx !== undefined) {
                    $(this.select).val(String(idx));
                }
            }

            if (this.apiId === 'openai' && settings) {
                if (settings.preset_settings_openai === canonicalOldName) {
                    settings.preset_settings_openai = canonicalNewName;
                }
                if (settings.global_preset_settings_openai === canonicalOldName) {
                    settings.global_preset_settings_openai = canonicalNewName;
                }
            } else if (this.apiId === 'novel' && settings?.preset_settings_novel === canonicalOldName) {
                settings.preset_settings_novel = canonicalNewName;
            } else if ((this.apiId === 'kobold' || this.apiId === 'koboldhorde') && settings?.preset_settings === canonicalOldName) {
                settings.preset_settings = canonicalNewName;
            } else if ((this.apiId === 'textgenerationwebui' || this.apiId === 'context' || this.apiId === 'instruct') && settings?.preset === canonicalOldName) {
                settings.preset = canonicalNewName;
            } else if ((this.apiId === 'sysprompt' || this.apiId === 'reasoning') && settings?.name === canonicalOldName) {
                settings.name = canonicalNewName;
            }

            this.updatePresetNameInGroups(canonicalOldName, canonicalNewName);
            this.rebuildSelectWithGroups();
            return { oldName: canonicalOldName, newName: canonicalNewName };
        } catch (error) {
            if (!errorToasted) {
                toastr.error(t`Check the server connection and reload the page to prevent data loss.`, t`Preset could not be renamed`);
            }
            console.error('Preset could not be renamed', error);
            throw new Error('Preset could not be renamed');
        }
    }

    /**
     * Gets the raw underlying preset list references (no ghost-row
     * synthesis). Internal writers and internal reads that must go
     * against the module-level arrays use this — `getPresetList()`
     * synthesizes a card-bound row into fresh shallow copies, so
     * writing through those copies would silently drop mutations.
     *
     * Public consumers (third-party extensions, `getContext()` clients)
     * should keep using `getPresetList()` to get the synth.
     * @param {string} [api]
     * @returns {{presets: any[], preset_names: object, settings: object}}
     */
    getPresetListRaw(api) {
        let presets = [];
        let preset_names = {};
        let settings = {};

        if (api === undefined) api = this.apiId;

        switch (api) {
            case 'koboldhorde':
            case 'kobold':
                presets = koboldai_settings;
                preset_names = koboldai_setting_names;
                settings = kai_settings;
                break;
            case 'novel':
                presets = novelai_settings;
                preset_names = novelai_setting_names;
                settings = nai_settings;
                break;
            case 'textgenerationwebui':
                presets = textgenerationwebui_presets;
                preset_names = textgenerationwebui_preset_names;
                settings = textgen_settings;
                break;
            case 'openai':
                presets = openai_settings;
                preset_names = openai_setting_names;
                settings = oai_settings;
                break;
            case 'context':
                presets = context_presets;
                preset_names = context_presets.map(x => x.name);
                settings = power_user.context;
                break;
            case 'instruct':
                presets = instruct_presets;
                preset_names = instruct_presets.map(x => x.name);
                settings = power_user.instruct;
                break;
            case 'sysprompt':
                presets = system_prompts;
                preset_names = system_prompts.map(x => x.name);
                settings = power_user.sysprompt;
                break;
            case 'reasoning':
                presets = reasoning_templates;
                preset_names = reasoning_templates.map(x => x.name);
                settings = power_user.reasoning;
                break;
            default:
                console.warn(`Unknown API ID ${api}`);
        }

        return { presets, preset_names, settings };
    }

    /**
     * Gets a list of presets for the API.
     *
     * For `openai` with an active card-bound ghost `<option>`, a
     * synthesized working row is appended so upstream third-party
     * consumers that read `presets[preset_names[name]]` or
     * `presets[Number(getSelectedPreset())]` to look up the active
     * preset body resolve to the card body instead of `undefined`.
     * Without this row those consumers silently drop their per-preset
     * state whenever a card-bound preset is active.
     *
     * The synthesized row's `body` is the live runtime body, not a
     * copy. Upstream consumers may mutate `presets[i]` in place; the
     * mutation stays in memory and `savePreset(name, body)` persists it
     * to the character card. Returning a copy here would make those
     * writes disappear without an error.
     *
     * Semantics:
     *   - Only applies to `openai` — no other API has ghost options.
     *   - Same-name collision (a global preset already carries this name)
     *     always prefers the active card-bound `ghost.body` at that index
     *     in the returned shallow copy, whether the global slot is `null`
     *     or already hydrated. Callers reading the active preset therefore
     *     receive the active card-bound preset consistently before and
     *     after background preload, while internal global writers keep
     *     using `getPresetListRaw()` and detached `savePreset(name, copy)`
     *     still targets the global preset store.
     *   - Returned `presets` array and `preset_names` object are
     *     fresh shallow copies (only when synthesis occurs) so adding
     *     or replacing entries cannot mutate the upstream
     *     `openai_settings` / `openai_setting_names` arrays. The ghost
     *     body itself is shared by design. Internal readers that only
     *     need `settings` must use `getPresetListRaw()` instead.
     * @param {string} [api] API ID. If not specified, uses the current API ID.
     * @returns {{presets: any[], preset_names: object, settings: object}}
     */
    getPresetList(api) {
        const raw = this.getPresetListRaw(api);
        const resolvedApi = api === undefined ? this.apiId : api;

        if (resolvedApi === 'openai') {
            return synthesizeCardBoundPresetList(raw, getActiveCardBoundGhostSnapshot());
        }

        return raw;
    }

    /**
     * Returns true if the API is keyed, meaning it uses a name to identify presets.
     */
    isKeyedApi() {
        return this.apiId == 'textgenerationwebui' || this.isAdvancedFormatting();
    }

    /**
     * Returns true if the API is from Advanced Formatting group.
     */
    isAdvancedFormatting() {
        return ['context', 'instruct', 'sysprompt', 'reasoning'].includes(this.apiId);
    }

    /**
     * Updates the preset list with a new or existing preset.
     * @param {string} name Name of the preset
     * @param {object} preset Preset object
     */
    updateList(name, preset, { select = true } = {}) {
        clearPresetDeleted(this.apiId, name);
        // MUST go against the raw arrays — `getPresetList()` returns
        // fresh shallow copies of the arrays and name map when a
        // card-bound ghost is active, so pushing/replacing entries
        // through those copies would silently drop the write and leave
        // the underlying `openai_settings` / `openai_setting_names`
        // out of date. The ghost body itself is live; only the
        // collection containers are copies. See `getPresetList()` JSDoc.
        const { presets, preset_names } = this.getPresetListRaw();
        const presetExists = this.isKeyedApi() ? preset_names.includes(name) : Object.keys(preset_names).includes(name);

        // Detach the cached preset body from the caller's reference. Some callers
        // (notably the openai PresetManager path) pass the live runtime settings
        // object directly; storing that reference would let subsequent in-place
        // mutations (e.g. switching to another preset and writing its values into
        // oai_settings) silently corrupt this preset's cached copy and make
        // switch-back read stale fields.
        const storedPreset = preset && typeof preset === 'object'
            ? structuredClone(preset)
            : preset;

        if (presetExists) {
            if (this.isKeyedApi()) {
                presets[preset_names.indexOf(name)] = storedPreset;
                if (select) {
                    $(this.select).find(`option[value="${name}"]`).prop('selected', true);
                    $(this.select).val(name).trigger('change');
                }
            } else {
                const value = preset_names[name];
                presets[value] = storedPreset;
                if (select) {
                    $(this.select).find(`option[value="${value}"]`).prop('selected', true);
                    $(this.select).val(value).trigger('change');
                }
            }
        } else {
            presets.push(storedPreset);
            const value = presets.length - 1;

            if (this.isKeyedApi()) {
                preset_names[value] = name;
                const option = $('<option></option>', { value: name, text: name, selected: select });
                $(this.select).append(option);
                if (select) {
                    $(this.select).val(name).trigger('change');
                }
            } else {
                preset_names[name] = value;
                const option = $('<option></option>', { value: value, text: name, selected: select });
                $(this.select).append(option);
                if (select) {
                    $(this.select).val(value).trigger('change');
                }
            }
        }

        this.rebuildSelectWithGroups();
        if (!select && event_types.PRESET_GROUPS_CHANGED) {
            void eventSource.emit(event_types.PRESET_GROUPS_CHANGED, { apiId: this.apiId, name });
        }
    }

    /**
     * Gets the preset settings for the given name.
     * @param {string} name Name of the preset
     * @returns {object} Preset settings object for the given name
     */
    getPresetSettings(name) {
        function getSettingsByApiId(apiId) {
            switch (apiId) {
                case 'koboldhorde':
                case 'kobold':
                    return kai_settings;
                case 'novel':
                    return nai_settings;
                case 'textgenerationwebui':
                    return textgen_settings;
                case 'openai':
                    return getChatCompletionPreset(oai_settings, { includeConnectionFields: false });
                case 'context': {
                    const context_preset = getContextSettings();
                    context_preset.name = name || power_user.context.preset;
                    return context_preset;
                }
                case 'instruct': {
                    const instruct_preset = structuredClone(power_user.instruct);
                    instruct_preset.name = name || power_user.instruct.preset;
                    return instruct_preset;
                }
                case 'sysprompt': {
                    const sysprompt_preset = structuredClone(power_user.sysprompt);
                    sysprompt_preset.name = name || power_user.sysprompt.preset;
                    return sysprompt_preset;
                }
                case 'reasoning': {
                    const reasoning_preset = structuredClone(power_user.reasoning);
                    reasoning_preset.name = name || power_user.reasoning.preset;
                    return reasoning_preset;
                }
                default:
                    console.warn(`Unknown API ID ${apiId}`);
                    return {};
            }
        }

        const filteredKeys = [
            'api_server',
            'preset',
            'streaming',
            'truncation_length',
            'n',
            'streaming_url',
            'stopping_strings',
            'can_use_tokenization',
            'can_use_streaming',
            'preset_settings_novel',
            'preset_settings',
            'streaming_novel',
            'nai_preamble',
            'model_novel',
            'streaming_kobold',
            'enabled',
            'bind_to_context',
            'seed',
            'legacy_api',
            'mancer_model',
            'togetherai_model',
            'ollama_model',
            'vllm_model',
            'aphrodite_model',
            'llamacpp_model',
            'server_urls',
            'type',
            'custom_model',
            'chat_completion_custom_models',
            'bypass_status_check',
            'infermaticai_model',
            'dreamgen_model',
            'openrouter_model',
            'featherless_model',
            'max_tokens_second',
            'openrouter_providers',
            'openrouter_quantizations',
            'openrouter_allow_fallbacks',
            'tabby_model',
            'derived',
            'generic_model',
            'include_reasoning',
            'global_banned_tokens',
            'send_banned_tokens',

            // Reasoning exclusions
            'auto_parse',
            'add_to_prompts',
            'auto_expand',
            'show_hidden',
            'max_additions',
        ];
        /** @type {Record<string, any>} */
        const settings = Object.assign({}, getSettingsByApiId(this.apiId));

        for (const key of filteredKeys) {
            if (Object.hasOwn(settings, key)) {
                delete settings[key];
            }
        }

        if (!this.isAdvancedFormatting() && this.apiId !== 'openai') {
            settings.genamt = amount_gen;
            settings.max_length = max_context;
        }

        return settings;
    }

    /**
     * Ensures a single preset's full body is hydrated in memory, fetching only
     * that preset from disk on demand when its slot is still `null` or a lazy
     * summary placeholder (`_summary: true`).
     *
     * @param {string} name Preset name
     * @param {{ signal?: AbortSignal }} [options]
     * @returns {Promise<any>} Hydrated preset body, or null if not found
     */
    async ensurePresetHydrated(name, { signal } = {}) {
        if (this.apiId === 'openai') {
            if (isCurrentPresetSentinel(name)) {
                return null;
            }
            if (isAnyBuiltinPresetRefSyntax(name)) {
                return await ensureBuiltinPresetLoaded(name, { signal });
            }
        }

        const resolvedName = this.resolvePresetName(name);
        if (!resolvedName) {
            return null;
        }

        if (this.apiId === 'openai') {
            const raw = this.getPresetListRaw('openai');
            const canonicalGlobal = findCanonicalNameInList(Object.keys(raw.preset_names || {}), resolvedName) || resolvedName;
            if (!Object.prototype.hasOwnProperty.call(raw.preset_names || {}, canonicalGlobal)) {
                return null;
            }
            return await ensureOpenAIPresetHydrated(canonicalGlobal, { signal });
        }

        if (this.apiId === 'kobold' || this.apiId === 'koboldhorde') {
            if (resolvedName === 'gui') {
                return null;
            }
            const raw = this.getPresetListRaw('kobold');
            if (!Object.prototype.hasOwnProperty.call(raw.preset_names || {}, resolvedName)) {
                return null;
            }
            return await ensureKoboldPresetHydrated(resolvedName, { signal });
        }

        if (this.apiId === 'novel') {
            const raw = this.getPresetListRaw('novel');
            if (!Object.prototype.hasOwnProperty.call(raw.preset_names || {}, resolvedName)) {
                return null;
            }
            return await ensureNovelPresetHydrated(resolvedName, { signal });
        }

        if (this.apiId === 'textgenerationwebui') {
            const raw = this.getPresetListRaw('textgenerationwebui');
            if (!Array.isArray(raw.preset_names) || !raw.preset_names.includes(resolvedName)) {
                return null;
            }
            return await ensureTextGenPresetHydrated(resolvedName, { signal });
        }

        const raw = this.getPresetListRaw();
        if (!Array.isArray(raw.preset_names)) {
            return null;
        }
        const index = raw.preset_names.indexOf(resolvedName);
        if (index === -1) {
            return null;
        }
        const existing = raw.presets[index];
        if (existing && typeof existing === 'object' && existing._summary !== true) {
            return existing;
        }

        const fetched = await readPresetDocument(this.apiId, resolvedName, { signal });
        if (!fetched || typeof fetched !== 'object' || Array.isArray(fetched)) {
            throw new Error(`Preset "${this.apiId}/${resolvedName}" payload is not a JSON object`);
        }
        const stamped = typeof fetched.name === 'string' && fetched.name
            ? fetched
            : { ...fetched, name: resolvedName };
        const latestRaw = this.getPresetListRaw();
        const latestIndex = Array.isArray(latestRaw.preset_names)
            ? latestRaw.preset_names.indexOf(resolvedName)
            : -1;
        if (latestIndex !== -1) {
            const latestEntry = latestRaw.presets[latestIndex];
            if (!latestEntry || latestEntry._summary === true) {
                latestRaw.presets[latestIndex] = stamped;
            }
            return latestRaw.presets[latestIndex];
        }
        return stamped;
    }

    /**
     * Retrieves a completion preset by name.
     * @param {string} name Name of the preset to retrieve
     * @returns {any} Preset object if found, otherwise undefined
     */
    getCompletionPresetByName(name) {
        if (this.apiId === 'openai') {
            if (isCurrentPresetSentinel(name)) {
                return undefined;
            }
            if (isAnyBuiltinPresetRefSyntax(name)) {
                return getBuiltinPresetSync(name);
            }
        }
        // Retrieve a completion preset by name. Return undefined if not found.
        let { presets, preset_names } = this.getPresetList();
        let preset;
        const resolvedName = Array.isArray(preset_names)
            ? (findCanonicalNameInList(preset_names, name) || String(name || '').trim())
            : (findCanonicalNameInList(Object.keys(preset_names || {}), name) || String(name || '').trim());

        // Some APIs use an array of names, others use an object of {name: index}
        if (Array.isArray(preset_names)) {  // array of names
            if (preset_names.includes(resolvedName)) {
                preset = presets[preset_names.indexOf(resolvedName)];
            }
        } else {  // object of {names: index}
            if (preset_names[resolvedName] !== undefined) {
                preset = presets[preset_names[resolvedName]];
            }
        }

        if (preset === undefined) {
            console.error(`Preset ${name} not found`);
        }

        // if the preset isn't found, returns undefined
        return preset;
    }

    /**
     * Retrieves the stored global preset body by name, bypassing any active
     * card-bound ghost synthesis.
     * @param {string} [name]
     * @returns {any}
     */
    getStoredPreset(name) {
        if (this.apiId === 'openai' && isAnyBuiltinPresetRefSyntax(name)) {
            return getBuiltinPresetSync(name);
        }
        const requestedName = (this.apiId === 'openai' && isCurrentPresetSentinel(name)) ? '' : name;
        const raw = this.getPresetListRaw();
        const candidate = String(requestedName || this.getSelectedPresetName() || '').trim();
        if (!candidate) {
            return undefined;
        }
        const rawNameList = Array.isArray(raw.preset_names)
            ? raw.preset_names
            : Object.keys(raw.preset_names || {});
        const presetName = findCanonicalNameInList(rawNameList, candidate) || candidate;

        if (this.isKeyedApi()) {
            const index = Array.isArray(raw.preset_names) ? raw.preset_names.indexOf(presetName) : -1;
            return index !== -1 ? structuredClone(raw.presets[index]) : undefined;
        }

        const index = raw.preset_names?.[presetName];
        return index !== undefined ? structuredClone(raw.presets[index]) : undefined;
    }

    /**
     * Exports the named presets as a zip of JSON files.
     * @param {string[]} names Preset names to export
     * @returns {Promise<void>}
     */
    async exportPresetsAsZip(names) {
        const uniqueNames = [...new Set((Array.isArray(names) ? names : [])
            .map((name) => String(name || '').trim())
            .filter(Boolean))];
        const files = [];
        const missing = [];

        await mapWithConcurrency(uniqueNames, BULK_RESOURCE_READ_CONCURRENCY, async (name) => {
            try {
                await this.ensurePresetHydrated(name);
            } catch (error) {
                if (error?.status !== 404) {
                    throw error;
                }
            }
        }, { abortOnError: true });

        for (const name of uniqueNames) {
            const preset = this.getStoredPreset(name);
            if (!preset || preset._summary === true) {
                missing.push(name);
                continue;
            }

            files.push({
                name: `${name}.json`,
                content: JSON.stringify(preset, null, 4),
            });
        }

        if (missing.length) {
            throw new Error(`Preset data not found: ${missing.join(', ')}`);
        }

        const zipName = this.isAdvancedFormatting() ? 'templates.zip' : 'presets.zip';
        await downloadTextFilesAsZip(files, zipName);
    }

    /**
     * Removes deleted preset entries from client-side caches, groups, and `<select>`,
     * switching to a fallback preset at most once if the active preset was removed.
     * @param {string[]} deletedNames
     * @param {{ switchPresets?: boolean }} [options]
     */
    _removeDeletedPresetsFromLocalState(deletedNames, { switchPresets = false } = {}) {
        const { preset_names, presets } = this.getPresetListRaw();
        const isAdvanced = this.isAdvancedFormatting();

        for (const nameToDelete of deletedNames) {
            markPresetDeleted(this.apiId, nameToDelete);
            if (this.isKeyedApi()) {
                $(this.select).find('option').filter(function () {
                    if (this.dataset?.presetGroupHeader === 'true') {
                        return false;
                    }
                    return $(this).val() === nameToDelete || $(this).text() === nameToDelete;
                }).remove();

                if (isAdvanced) {
                    const idx = presets.findIndex((item) => item && typeof item === 'object' && item.name === nameToDelete);
                    if (idx !== -1) {
                        removeLazyPresetSlot(presets, idx);
                    }
                } else {
                    const index = preset_names.indexOf(nameToDelete);
                    if (index !== -1) {
                        preset_names.splice(index, 1);
                        removeLazyPresetSlot(presets, index);
                    }
                }
            } else {
                const index = preset_names[nameToDelete];
                if (index !== undefined) {
                    $(this.select).find(`option[value="${index}"]`).remove();
                    delete preset_names[nameToDelete];
                    if (Number.isInteger(index)) {
                        setPresetSlotHydrated(presets, index, undefined);
                    }
                } else {
                    $(this.select).find('option').filter(function () {
                        if (this.dataset?.presetGroupHeader === 'true') {
                            return false;
                        }
                        if (this.getAttribute('data-luker-char-bound') === '1') {
                            return false;
                        }
                        return $(this).text() === nameToDelete;
                    }).remove();
                }
            }

            this.removeDeletedPresetFromGroups(nameToDelete);
        }

        if (switchPresets) {
            const { preset_names: remainingMap, presets: remainingPresets } = this.getPresetListRaw();
            if (this.isKeyedApi()) {
                const remainingNames = isAdvanced
                    ? remainingPresets.map((item) => item?.name).filter(Boolean)
                    : remainingMap.filter(Boolean);
                if (remainingNames.length) {
                    $(this.select).val(String(remainingNames[0])).trigger('change');
                }
            } else if (Object.keys(remainingMap).length) {
                const nextPresetName = Object.keys(remainingMap)[0];
                const newValue = remainingMap[nextPresetName];
                // `.val()` updates the select's selectedness; setting the
                // `selected` attribute alone can leave the picker and the applied
                // runtime settings disagreeing about which preset is active.
                $(this.select).val(String(newValue)).trigger('change');
            }
        }

        this.rebuildSelectWithGroups();
    }

    /**
     * Captures only lightweight linked-lorebook metadata (never the full preset body)
     * before atomic deletion so `maybeDeleteLinkedLorebookForPresetDeletion` can prompt on commit.
     * @param {string[]} names
     * @returns {Promise<Map<string, object>>}
     */
    async _collectLinkedLorebookExtensions(names) {
        /** @type {Map<string, object>} */
        const byName = new Map();
        if (!shouldShowPresetLinkedLorebookButton(this.apiId)) {
            return byName;
        }
        for (const resolvedName of names) {
            try {
                await this.ensurePresetHydrated(resolvedName);
            } catch (error) {
                console.warn(`Could not hydrate preset "${resolvedName}" before delete`, error);
            }
            const linkedLorebook = this.readPresetExtensionField({
                name: resolvedName,
                path: PRESET_LINKED_LOREBOOK_KEY,
                origin: { kind: 'global' },
            });
            if (linkedLorebook && typeof linkedLorebook === 'object') {
                byName.set(resolvedName, {
                    [PRESET_LINKED_LOREBOOK_KEY]: cloneAsJsonWire(linkedLorebook),
                });
            }
        }
        return byName;
    }

    /**
     * Deletes a preset by name (non-undoable). If not provided, deletes the currently selected preset.
     * @param {string} [name] Name of the preset to delete.
     * @returns {Promise<boolean|undefined>} Whether the server accepted the delete
     */
    async deletePreset(name) {
        const resolvedName = name ? this.resolvePresetName(name) : this.getSelectedPresetName();
        const value = name ? (this.isKeyedApi() ? this.findPreset(resolvedName) : resolvedName) : this.getSelectedPreset();
        const nameToDelete = resolvedName || this.getSelectedPresetName();

        if (value == 'gui') {
            toastr.info(t`Cannot delete GUI preset`);
            return;
        }

        const isCharBoundSelected = this.apiId === 'openai'
            && $(this.select).find('option:selected').attr('data-luker-char-bound') === '1';
        const switchPresets = !isCharBoundSelected && (!name || areLookupNamesEqual(this.getSelectedPresetName(), nameToDelete));

        const { ok, deleted: deletedNames } = await deletePresetsBatch({
            apiId: this.apiId,
            names: [nameToDelete],
            undoable: false,
            getHeaders: getRequestHeaders,
            flushPendingSettingsSave,
            reconcileServerSettingsDelta,
            invalidateResourceReadsByPrefix,
        });

        if (!ok || !deletedNames.length) {
            return false;
        }

        this._removeDeletedPresetsFromLocalState(deletedNames, { switchPresets });

        return true;
    }

    /**
     * Shared atomic batch-delete flow for interactive single & bulk preset deletion.
     * @param {string[]} resolvedNames
     * @param {{ single: boolean }} options
     * @returns {Promise<boolean>}
     */
    async _deletePresetsBatchInteractive(resolvedNames, { single }) {
        const linkedExtensionsByName = await this._collectLinkedLorebookExtensions(resolvedNames);
        const activeBeforeDelete = this.getSelectedPresetName();
        const isCharBoundSelected = this.apiId === 'openai'
            && $(this.select).find('option:selected').attr('data-luker-char-bound') === '1';

        const {
            ok,
            isReadOnly,
            deleted: deletedNames,
            failed: failedItems,
            undoToken,
        } = await deletePresetsBatch({
            apiId: this.apiId,
            names: resolvedNames,
            undoable: true,
            getHeaders: getRequestHeaders,
            flushPendingSettingsSave,
            reconcileServerSettingsDelta,
            invalidateResourceReadsByPrefix,
        });

        if (!ok) {
            if (isReadOnly) {
                toastr.error(t`Storage is currently read-only.`);
            } else {
                const warningToast = !this.isAdvancedFormatting() ? t`Preset was not deleted from server` : t`Template was not deleted from server`;
                toastr.warning(warningToast);
            }
            return false;
        }

        if (!single && failedItems.length) {
            const failedToast = !this.isAdvancedFormatting() ? t`Some presets could not be deleted` : t`Some templates could not be deleted`;
            toastr.warning(failedItems.map((item) => item.name).filter(Boolean).join(', '), failedToast);
        }

        if (!deletedNames.length) {
            if (single || !failedItems.length) {
                const warningToast = !this.isAdvancedFormatting() ? t`Preset was not deleted from server` : t`Template was not deleted from server`;
                toastr.warning(warningToast);
            }
            return false;
        }

        const activeWasDeleted = !isCharBoundSelected
            && Boolean(activeBeforeDelete && deletedNames.some((n) => areLookupNamesEqual(n, activeBeforeDelete)));
        this._removeDeletedPresetsFromLocalState(deletedNames, { switchPresets: activeWasDeleted });

        const successToast = single
            ? (!this.isAdvancedFormatting() ? t`Preset deleted` : t`Template deleted`)
            : (!this.isAdvancedFormatting() ? t`Presets deleted` : t`Templates deleted`);
        const restoreErrorToast = !this.isAdvancedFormatting() ? t`Failed to restore preset.` : t`Failed to restore template.`;

        if (!undoToken) {
            toastr.success(successToast);
            for (const deletedName of deletedNames) {
                await eventSource.emit(event_types.PRESET_DELETED, { apiId: this.apiId, name: deletedName });
                await maybeDeleteLinkedLorebookForPresetDeletion({
                    presetName: deletedName,
                    extensions: linkedExtensionsByName.get(deletedName) ?? null,
                });
            }
            return true;
        }

        showUndoToast({
            message: successToast,
            onUndo: async () => {
                try {
                    await flushPendingSettingsSave();
                    const restoreResult = await restoreTrashToken(undoToken, { getRequestHeaders });
                    reconcileServerSettingsDelta(restoreResult.settingsDelta?.operations || []);
                    invalidateResourceReadsByPrefix('/api/presets/');

                    const restoredRecords = Array.isArray(restoreResult.restored?.repoRecords)
                        ? restoreResult.restored.repoRecords.filter((rec) => rec?.kind === 'preset' && rec?.name)
                        : deletedNames.map((name) => ({ name }));
                    const restoredNames = restoredRecords.map((rec) => rec.name);

                    for (const restoredName of restoredNames) {
                        const restoredDoc = await readPresetDocument(this.apiId, restoredName);
                        if (restoredDoc) {
                            const shouldSelect = activeWasDeleted
                                ? (restoredNames.length === 1 || areLookupNamesEqual(restoredName, activeBeforeDelete))
                                : false;
                            this.updateList(restoredName, restoredDoc, { select: shouldSelect });
                        }
                    }
                    this.rebuildSelectWithGroups();
                    this.emitPresetGroupsChanged();
                } catch (error) {
                    console.error('Failed to restore deleted preset', error);
                    if (error?.status === 409 || error?.code === 'restore_collision') {
                        const conflictName = String(error?.conflicts?.[0]?.target || error?.conflicts?.[0]?.name || '');
                        toastr.error(
                            conflictName
                                ? t`Cannot undo deletion because ${conflictName} already exists.`
                                : t`Cannot undo deletion because a target with the same name already exists.`,
                        );
                    } else if (error?.status === 404 || error?.code === 'trash_not_found') {
                        toastr.error(t`Undo window expired or deleted data is no longer available.`);
                    } else if (error?.status === 503 || error?.code === 'storage_read_only') {
                        toastr.error(t`Storage is currently read-only.`);
                    } else {
                        toastr.error(restoreErrorToast);
                    }
                }
            },
            onCommit: async () => {
                try {
                    await commitTrashToken(undoToken, { getRequestHeaders });
                } catch (error) {
                    console.warn('Failed to commit deleted preset trash token', error);
                }
                for (const deletedName of deletedNames) {
                    await eventSource.emit(event_types.PRESET_DELETED, { apiId: this.apiId, name: deletedName });
                    await maybeDeleteLinkedLorebookForPresetDeletion({
                        presetName: deletedName,
                        extensions: linkedExtensionsByName.get(deletedName) ?? null,
                    });
                }
            },
        });

        return true;
    }

    /**
     * Prompts for confirmation, deletes a preset atomically, and wires server-trash undo.
     * @param {string} [name]
     * @param {HTMLOptionElement|null} [optionElement]
     * @returns {Promise<boolean>}
     */
    async deletePresetInteractive(name, optionElement = null) {
        const hasExplicitName = Boolean(String(name ?? '').trim());
        const resolvedName = this.resolvePresetName(hasExplicitName ? name : this.getSelectedPresetName());
        const targetOptionElement = optionElement instanceof HTMLOptionElement
            ? optionElement
            : (hasExplicitName ? null : ($(this.select).find('option:selected').get(0) ?? null));
        if (!this.canDeletePreset(resolvedName, targetOptionElement)) {
            return false;
        }

        const headerText = !this.isAdvancedFormatting() ? t`Delete this preset?` : t`Delete this template?`;
        const confirm = await Popup.show.confirm(headerText, t`This action is irreversible and your current settings will be overwritten.`);
        if (!confirm) {
            return false;
        }

        return await this._deletePresetsBatchInteractive([resolvedName], { single: true });
    }

    /**
     * Prompts for confirmation once, deletes every named preset atomically, and wires one
     * server-trash undo for the whole batch.
     * @param {string[]} names Preset names
     * @returns {Promise<boolean>} Whether anything was deleted
     */
    async deletePresetsInteractive(names) {
        const resolvedNames = Array.from(new Set((Array.isArray(names) ? names : [])
            .map((name) => this.resolvePresetName(name))
            .filter((name) => this.canDeletePreset(name))));
        if (!resolvedNames.length) {
            return false;
        }

        const headerText = !this.isAdvancedFormatting() ? t`Delete the selected presets?` : t`Delete the selected templates?`;
        const confirm = await Popup.show.confirm(headerText, `${buildBulkDeleteConfirmBody(resolvedNames)}<br><br>${t`This action is irreversible!`}`);
        if (!confirm) {
            return false;
        }

        return await this._deletePresetsBatchInteractive(resolvedNames, { single: false });
    }

    /**
     * Retrieves the default preset for the API from the server.
     * @param {string} name Name of the preset to restore
     * @returns {Promise<any>} Default preset object, or undefined if the request fails
     */
    async getDefaultPreset(name) {
        const response = await fetch('/api/presets/restore', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ name, apiId: this.apiId }),
        });

        if (!response.ok) {
            const errorToast = !this.isAdvancedFormatting() ? t`Failed to restore default preset` : t`Failed to restore default template`;
            toastr.error(errorToast);
            return;
        }

        return await response.json();
    }

    /**
     * Reads a preset extension field from the preset.
     * @param {object} options
     * @param {string} [options.name] Name of the preset. If not provided, uses the currently selected preset name.
     * @param {string|Array<string|number>} options.path Path to the preset extension field, e.g. 'myextension.data'. An empty string reads the entire extensions object.
     * @param {{ kind?: string, avatar?: string } | null} [options.origin] Explicit preset origin (`global` or `character`).
     * @return {any} The value of the preset extension field, or null if not found.
     */
    readPresetExtensionField({ name, path, origin = null }) {
        const raw = this.getPresetListRaw();
        const { settings } = raw;
        const selectedName = this.getSelectedPresetName();
        const selectedOrigin = this.getSelectedPresetOrigin();

        if (origin?.kind === 'character') {
            const avatar = String(origin.avatar || '').trim();
            const targetName = String(name || selectedName || '').trim();
            if (!avatar || !targetName) {
                return null;
            }
            if (settings
                && selectedOrigin.kind === 'character'
                && selectedOrigin.avatar === avatar
                && areLookupNamesEqual(selectedName, targetName)) {
                const settingsExtensions = ensurePlainObject(settings.extensions || {});
                return path ? lodash.get(settingsExtensions, path, null) : settingsExtensions;
            }
            const ctx = getContext();
            const character = ctx.characters?.find?.(c => c && c.avatar === avatar);
            const slot = character
                ? readCharacterBoundStateRaw(character)?.presets?.find(p => areLookupNamesEqual(p?.name, targetName))
                : null;
            if (!slot?.preset || typeof slot.preset !== 'object') {
                return null;
            }
            const cardExtensions = ensurePlainObject(slot.preset.extensions || {});
            return path ? lodash.get(cardExtensions, path, null) : cardExtensions;
        }

        if (origin?.kind === 'global') {
            const rawNames = Array.isArray(raw.preset_names)
                ? raw.preset_names
                : Object.keys(raw.preset_names || {});
            const candidate = String(name || (selectedOrigin.kind === 'global' ? selectedName : '') || '').trim();
            const presetName = findCanonicalNameInList(rawNames, candidate) || candidate;
            if (!presetName) {
                return null;
            }
            if (settings && selectedOrigin.kind === 'global' && areLookupNamesEqual(selectedName, presetName)) {
                const settingsExtensions = ensurePlainObject(settings.extensions || {});
                return path ? lodash.get(settingsExtensions, path, null) : settingsExtensions;
            }
            const preset = lookupPresetInRawList(raw, presetName);
            if (!preset || preset._summary === true) {
                return null;
            }
            const presetExtensions = ensurePlainObject(preset.extensions || {});
            return path ? lodash.get(presetExtensions, path, null) : presetExtensions;
        }

        const presetName = this.resolvePresetName(name || selectedName);

        // Read from settings if the selected preset is the same as the provided name
        if (settings && areLookupNamesEqual(selectedName, presetName)) {
            const settingsExtensions = ensurePlainObject(settings.extensions || {});
            return path ? lodash.get(settingsExtensions, path, null) : settingsExtensions;
        }

        // Otherwise, read from the preset by name
        const preset = this.getCompletionPresetByName(presetName);
        if (!preset || preset._summary === true) {
            return null;
        }

        const presetExtensions = ensurePlainObject(preset.extensions || {});
        const value = path ? lodash.get(presetExtensions, path, null) : presetExtensions;
        return value;
    }

    /**
     * Writes a value to a preset extension field.
     * @param {object} options
     * @param {string} [options.name] Name of the preset. If not provided, uses the currently selected preset name.
     * @param {string|Array<string|number>} options.path Path to the preset extension field, e.g. 'myextension.data'. An empty string replaces the extensions object; an empty array changes no field.
     * @param {any} options.value Value to write to the preset extension field.
     * @param {{ kind?: string, avatar?: string } | null} [options.origin] Explicit preset origin (`global` or `character`).
     * @return {Promise<void>} Resolves after all applicable settings, global preset and card writes acknowledge success.
     * Rejects on a failed stage. Earlier acknowledged storage changes remain saved.
     * Captured values and acknowledged read caches use the settings JSON-wire representation.
     */
    async writePresetExtensionField({ name, path, value, origin = null }) {
        const { settings, presets, preset_names } = this.getPresetListRaw();
        const selectedName = this.getSelectedPresetName();
        const selectedOption = $(this.select).find('option:selected');
        const selectedIsCardBound = this.apiId === 'openai'
            && selectedOption.attr('data-luker-char-bound') === '1';
        const selectedCardRef = selectedIsCardBound
            ? decodeCardBoundOptionValue(String(selectedOption.val() ?? ''))
            : null;

        // Capture consumer-owned arguments before any prerequisite yields.
        path = Array.isArray(path) ? path.slice() : path;
        value = cloneAsJsonWire(value);

        // Explicit character-origin target: handle both active and inactive card-bound slots
        // without ever touching the global preset store.
        if (origin?.kind === 'character') {
            const avatar = String(origin.avatar || '').trim();
            const targetName = String(name || selectedName || '').trim();
            if (this.apiId !== 'openai' || !avatar || !targetName) {
                throw new Error('Character-bound preset target is unavailable');
            }
            const ctx = getContext();
            const targetId = Array.isArray(ctx.characters)
                ? ctx.characters.findIndex(c => c && c.avatar === avatar)
                : -1;
            const targetCharacter = targetId >= 0 ? ctx.characters[targetId] : null;
            const targetBoundState = targetCharacter ? readCharacterBoundStateRaw(targetCharacter) : null;
            const targetSlot = targetBoundState?.presets?.find(preset => areLookupNamesEqual(preset?.name, targetName));
            if (!targetCharacter || !targetSlot) {
                throw new Error('Character-bound preset target is unavailable');
            }

            const isSelectedExactCard = Boolean(
                selectedIsCardBound
                && selectedCardRef?.avatar === avatar
                && areLookupNamesEqual(selectedCardRef.name, targetSlot.name),
            );
            if (!isSelectedExactCard) {
                const ok = await ctx.writeExtensionField(targetId, 'luker', current => {
                    const binding = readCharacterBoundStateRaw({ data: { extensions: { luker: current } } });
                    const idx = binding.presets.findIndex(preset => preset.name === targetSlot.name);
                    if (idx < 0) throw new Error('Character-bound preset no longer exists');
                    const nextPreset = cloneAsJsonWire(binding.presets[idx].preset);
                    if (path) {
                        nextPreset.extensions = ensurePlainObject(nextPreset.extensions || {});
                        lodash.set(nextPreset.extensions, path, structuredClone(value));
                    } else {
                        nextPreset.extensions = structuredClone(value);
                    }
                    const nextPresets = binding.presets.slice();
                    nextPresets[idx] = { ...nextPresets[idx], preset: cloneAsJsonWire(nextPreset) };
                    return { ...current, chat_completion_preset: { presets: nextPresets, defaultPresetName: binding.defaultPresetName } };
                });
                if (!ok) throw new Error('Failed to save character-bound preset extensions');
                return;
            }
        }

        const rawNames = Array.isArray(preset_names) ? preset_names : Object.keys(preset_names || {});
        const presetName = origin?.kind === 'global'
            ? (findCanonicalNameInList(rawNames, String(name || selectedName || '').trim()) || String(name || selectedName || '').trim())
            : this.resolvePresetName(name || selectedName);
        const isCharacterBoundOpenAIPreset = origin?.kind === 'global'
            ? false
            : (this.apiId === 'openai'
                && selectedIsCardBound
                && areLookupNamesEqual(selectedName, presetName));
        const id = Number(this_chid);
        const character = characters[id];
        const ref = isCharacterBoundOpenAIPreset ? selectedCardRef : null;
        const boundState = isCharacterBoundOpenAIPreset ? readCharacterBoundStateRaw(character) : null;
        const slot = boundState?.presets?.find(preset => preset.name === ref?.name);
        let target;
        if (isCharacterBoundOpenAIPreset) {
            if (!slot || ref.avatar !== character?.avatar) throw new Error('Character-bound preset target is unavailable');
            target = { character, id, name: slot.name, source: { defaultPresetName: boundState.defaultPresetName } };
        }
        let currentPresets = presets;
        let index = !target ? (Array.isArray(preset_names) ? preset_names.indexOf(presetName) : preset_names?.[presetName]) : -1;
        let hasIndex = !target && (Array.isArray(preset_names) ? index !== -1 : index !== undefined);
        const isPresetUnhydrated = (entry) => !entry || entry._summary === true;
        if (hasIndex && isPresetUnhydrated(peekPresetSlot(currentPresets, index))) {
            let fetched = null;
            let hydrationError = null;
            try {
                fetched = await readPresetDocument(this.apiId, presetName);
            } catch (error) {
                hydrationError = error;
                console.error(`[PresetManager] Failed to hydrate preset "${presetName}" before extension write:`, error);
            }
            // Always re-read live preset arrays after yielding so a concurrent
            // hydration is observed even if readPresetDocument failed.
            const latestRaw = this.getPresetListRaw();
            const latestIndex = Array.isArray(latestRaw.preset_names)
                ? latestRaw.preset_names.indexOf(presetName)
                : latestRaw.preset_names?.[presetName];
            const latestHasIndex = Array.isArray(latestRaw.preset_names) ? latestIndex !== -1 : latestIndex !== undefined;
            currentPresets = latestRaw.presets;
            index = latestIndex;
            hasIndex = latestHasIndex;
            if (hasIndex && isPresetUnhydrated(peekPresetSlot(currentPresets, index)) && fetched && typeof fetched === 'object' && !Array.isArray(fetched)) {
                const stamped = this.isKeyedApi() && !(typeof fetched.name === 'string' && fetched.name)
                    ? { ...structuredClone(fetched), name: presetName }
                    : structuredClone(fetched);
                currentPresets[index] = stamped;
            }
            if (hasIndex && isPresetUnhydrated(peekPresetSlot(currentPresets, index)) && hydrationError) {
                throw hydrationError;
            }
        }
        const hasPreset = hasIndex && !isPresetUnhydrated(peekPresetSlot(currentPresets, index));
        const invokedPreset = hasPreset ? peekPresetSlot(currentPresets, index) : null;
        const invokedIdentity = invokedPreset ? presetExtensionLineage.capture(invokedPreset) : null;
        let settingsSaved = false;

        // Re-check live selection after any lazy hydration yield so switching
        // presets mid-fetch cannot write into the newly selected preset's settings.
        const currentSelectedOption = $(this.select).find('option:selected');
        const currentSelectedIsCardBound = this.apiId === 'openai' && currentSelectedOption.attr('data-luker-char-bound') === '1';
        const isTargetSelectedNow = Boolean(settings)
            && areLookupNamesEqual(this.getSelectedPresetName(), presetName)
            && (target ? currentSelectedIsCardBound : !currentSelectedIsCardBound);

        // Write to settings if the selected preset is the same as the provided name
        if (isTargetSelectedNow) {
            const hadExtensions = Object.hasOwn(settings, 'extensions');
            const previousExtensions = settings.extensions;
            // Assemble privately so retained live subtrees cannot reach captured values.
            const desiredExtensions = structuredClone(ensurePlainObject(settings.extensions || {}));
            if (path) lodash.set(desiredExtensions, path, value);
            const intendedExtensions = cloneAsJsonWire(path ? desiredExtensions : value);
            const assignedExtensions = structuredClone(intendedExtensions);
            settings.extensions = assignedExtensions;
            const rollbackSettingsExtensions = () => {
                if (settings.extensions !== assignedExtensions) return;
                if (hadExtensions) settings.extensions = previousExtensions;
                else delete settings.extensions;
            };
            if (target) {
                target.captured = captureCharacterBoundSettingsSave(oai_settings, target);
                if (!target.captured) {
                    rollbackSettingsExtensions();
                    throw new Error('Character-bound preset target is unavailable');
                }
            }
            let outcome;
            try {
                outcome = await saveSettings(0, { cardPresetOwner: target });
            } catch (error) {
                rollbackSettingsExtensions();
                throw error;
            }
            const isSaved = Boolean(outcome?.ok) && outcome.status === 'saved';
            const isDeferred = outcome?.status === 'deferred';
            if (!isSaved && !isDeferred) {
                rollbackSettingsExtensions();
                throw new Error('Preset extension settings could not be saved');
            }
            if (isSaved) {
                const settingsKey = { openai: 'oai_settings', novel: 'nai_settings', kobold: 'kai_settings', textgenerationwebui: 'textgenerationwebui_settings' }[this.apiId];
                const acknowledged = settingsKey ? outcome.payload?.[settingsKey] : outcome.payload?.power_user?.[this.apiId];
                if (!lodash.isEqual(acknowledged?.extensions, intendedExtensions)) {
                    rollbackSettingsExtensions();
                    throw new Error('Preset extension settings acknowledgement changed');
                }
                settingsSaved = true;
            }
        }

        const markPostSettingsError = (error) => {
            if (settingsSaved && error && typeof error === 'object') {
                error.settingsSaved = true;
            }
            return error;
        };

        // Card-bound OpenAI presets are isolated from same-name global presets.
        if (target) {
            try {
                await syncCharacterBoundOpenAIPresetExtensionField({ target, path, value });
            } catch (error) {
                throw markPostSettingsError(error);
            }
            return;
        }

        // Built-in / non-stored active selections (e.g. Kobold 'gui') only live
        // in active settings and have no backing preset file to update.
        if (!hasIndex && isTargetSelectedNow) {
            return;
        }

        // Also update the global preset by name
        if (!hasPreset) {
            throw markPostSettingsError(new Error(`Preset ${presetName} not found`));
        }

        // Compose global field edits after the preceding acknowledged save,
        // rather than publishing a pending mutation into the shared cache.
        let writes = presetExtensionWrites.get(this);
        if (!writes) presetExtensionWrites.set(this, writes = new Map());
        const previous = writes.get(presetName);
        const task = (async () => {
            if (previous) await previous.catch(() => {});
            const current = this.getPresetListRaw();
            const currentIndex = Array.isArray(current.preset_names)
                ? current.preset_names.indexOf(presetName)
                : current.preset_names?.[presetName];
            const hasCurrentIndex = Array.isArray(current.preset_names) ? currentIndex !== -1 : currentIndex !== undefined;
            const originalPreset = hasCurrentIndex ? peekPresetSlot(current.presets, currentIndex) : null;
            if (!originalPreset) throw new Error('Preset collection changed');
            if (!presetExtensionLineage.owns(originalPreset, invokedIdentity)) throw new Error('Preset source replaced');
            const preset = structuredClone(originalPreset);
            preset.extensions = ensurePlainObject(preset.extensions || {});
            path ? lodash.set(preset.extensions, path, value) : (preset.extensions = value);
            const written = cloneAsJsonWire(preset);
            await this.savePreset(presetName, written, { skipUpdate: true });
            const latest = this.getPresetListRaw();
            const latestIndex = Array.isArray(latest.preset_names)
                ? latest.preset_names.indexOf(presetName)
                : latest.preset_names?.[presetName];
            const hasLatestIndex = Array.isArray(latest.preset_names) ? latestIndex !== -1 : latestIndex !== undefined;
            if (!hasLatestIndex || peekPresetSlot(latest.presets, latestIndex) !== originalPreset) throw new Error('Preset saved but target ownership changed');
            latest.presets[latestIndex] = written;
            presetExtensionLineage.acknowledge(written, invokedIdentity);
        })();
        writes.set(presetName, task);
        try {
            await task;
        } catch (error) {
            throw markPostSettingsError(error);
        } finally {
            if (writes.get(presetName) === task) writes.delete(presetName);
        }
    }

    // ===== Preset Group Methods =====

    /**
     * Gets preset groups for the current API.
     * @returns {Array<{id: string, name: string, presets: string[]}>}
     */
    getPresetGroups() {
        if (!power_user.preset_groups) {
            power_user.preset_groups = {};
        }
        if (!power_user.preset_groups[this.apiId]) {
            power_user.preset_groups[this.apiId] = [];
        }
        return power_user.preset_groups[this.apiId];
    }

    /**
     * Get the nesting depth of a preset group (0 = top-level).
     * @param {string} groupId
     * @returns {number}
     */
    getGroupDepth(groupId) {
        const groups = this.getPresetGroups();
        const groupMap = new Map(groups.map(g => [g.id, g]));
        let depth = 0;
        let current = groupMap.get(groupId);
        while (current && current.parentId) {
            depth++;
            current = groupMap.get(current.parentId);
            if (depth > 100) break; // guard against circular refs
        }
        return depth;
    }

    /**
     * Get direct child groups of a given preset group.
     * @param {string} groupId
     * @returns {Array}
     */
    getGroupChildren(groupId) {
        return this.getPresetGroups().filter(g => (g.parentId ?? null) === groupId);
    }

    /**
     * Emits PRESET_GROUPS_CHANGED so secondary selectors can refresh live.
     */
    emitPresetGroupsChanged() {
        if (event_types.PRESET_GROUPS_CHANGED) {
            void eventSource.emit(event_types.PRESET_GROUPS_CHANGED, { apiId: this.apiId });
        }
    }

    /**
     * Sort preset groups hierarchically: top-level first, then their children recursively.
     * @returns {Array}
     */
    getPresetGroupsSorted() {
        const groups = this.getPresetGroups();
        const groupMap = new Map(groups.map(g => [g.id, g]));
        const topLevel = groups.filter(g => !g.parentId || !groupMap.has(g.parentId));
        const result = [];
        const visited = new Set();
        const addWithChildren = (parent) => {
            if (!parent || visited.has(parent.id)) return;
            visited.add(parent.id);
            result.push(parent);
            const children = groups.filter(g => (g.parentId ?? null) === parent.id);
            for (const child of children) {
                addWithChildren(child);
            }
        };
        for (const g of topLevel) {
            addWithChildren(g);
        }
        // Include any cyclic components whose members all point inside the cycle
        for (const g of groups) {
            if (!visited.has(g.id)) {
                addWithChildren(g);
            }
        }
        return result;
    }

    /**
     * Gets the group a preset belongs to, if any.
     * @param {string} presetName
     * @returns {{id: string, name: string, presets: string[]}|null}
     */
    getGroupForPreset(presetName) {
        return this.getPresetGroups().find(g => g.presets.includes(presetName)) || null;
    }

    /**
     * Creates a new preset group.
     * @param {string} name
     * @returns {string} The new group's ID
     */
    createPresetGroup(name, parentId = null) {
        const groups = this.getPresetGroups();
        const id = `pg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        groups.push({ id, name, presets: [], parentId });
        saveSettingsDebounced();
        this.emitPresetGroupsChanged();
        return id;
    }

    /**
     * Renames a preset group.
     * @param {string} groupId
     * @param {string} newName
     */
    renamePresetGroup(groupId, newName) {
        const group = this.getPresetGroups().find(g => g.id === groupId);
        if (group) {
            group.name = newName;
            saveSettingsDebounced();
            this.emitPresetGroupsChanged();
        }
    }

    /**
     * Deletes a preset group (presets become ungrouped).
     * @param {string} groupId
     */
    deletePresetGroup(groupId) {
        const groups = this.getPresetGroups();
        const index = groups.findIndex(g => g.id === groupId);
        if (index !== -1) {
            const deletedGroup = groups[index];
            // Move child groups up to the deleted group's parent
            const parentId = deletedGroup.parentId ?? null;
            for (const group of groups) {
                if ((group.parentId ?? null) === groupId) {
                    group.parentId = parentId || null;
                }
            }
            groups.splice(index, 1);
            saveSettingsDebounced();
            this.emitPresetGroupsChanged();
        }
    }

    /**
     * Adds a preset to a group.
     * @param {string} presetName
     * @param {string} groupId
     */
    addPresetToGroup(presetName, groupId) {
        this.removePresetFromGroup(presetName, true);
        const group = this.getPresetGroups().find(g => g.id === groupId);
        if (group) {
            group.presets.push(presetName);
            saveSettingsDebounced();
            this.emitPresetGroupsChanged();
        }
    }

    /**
     * Removes a preset from its group.
     * @param {string} presetName
     * @param {boolean} [skipSave=false]
     */
    removePresetFromGroup(presetName, skipSave = false) {
        let removed = false;
        for (const group of this.getPresetGroups()) {
            const index = group.presets.indexOf(presetName);
            if (index !== -1) {
                group.presets.splice(index, 1);
                removed = true;
                break;
            }
        }
        if (!skipSave && removed) {
            saveSettingsDebounced();
            this.emitPresetGroupsChanged();
        }
    }

    /**
     * Rebuilds the select element with group structure.
     * Card-bound optgroup stays at the top; ungrouped global presets come next,
     * followed by each group as a collapsible section.
     */
    rebuildSelectWithGroups() {
        const $select = $(this.select);
        const currentValue = $select.val();
        const groups = this.getPresetGroups();
        const hasStaleGroupDom = $select.find('option[data-preset-group-header="true"], option[data-preset-group-member="true"]').length > 0;

        if (!groups.length && !hasStaleGroupDom) {
            return;
        }

        const existingCardOptgroup = $select.find('optgroup[data-luker-card-bound="1"]').first();
        const cardBoundLabel = existingCardOptgroup.length ? existingCardOptgroup.attr('label') : t`Card-bound`;
        const cardBoundOptions = [];
        const globalOptions = [];

        $select.find('option').each((_, el) => {
            if (el.dataset?.presetGroupHeader === 'true') {
                return;
            }
            const cleanText = String(el.textContent ?? '').replace(/^[\u00A0]+/, '');
            const isCardBound = el.getAttribute('data-luker-char-bound') === '1';
            const record = {
                value: el.value,
                text: cleanText,
                selected: el.selected,
                isCardBound,
            };
            if (isCardBound) {
                cardBoundOptions.push(record);
            } else {
                globalOptions.push(record);
            }
        });

        $select.empty();

        if (cardBoundOptions.length > 0) {
            const $cardGroup = $('<optgroup></optgroup>')
                .attr('label', cardBoundLabel || t`Card-bound`)
                .attr('data-luker-card-bound', '1');
            for (const opt of cardBoundOptions) {
                const $option = $('<option></option>')
                    .val(opt.value)
                    .text(opt.text)
                    .attr('data-luker-char-bound', '1');
                $cardGroup.append($option);
            }
            $select.append($cardGroup);
        }

        if (!groups.length) {
            for (const opt of globalOptions) {
                $select.append($('<option></option>').val(opt.value).text(opt.text));
            }
            if (currentValue) {
                $select.val(currentValue);
            }
            if ($select.data('select2')) {
                $select.trigger('change.select2');
            }
            return;
        }

        const groupMap = new Map(groups.map(g => [g.id, g]));
        const renderedGroups = new Set();
        const consumedGlobalIndices = new Set();

        const groupedPresets = new Set();
        for (const group of groups) {
            for (const presetName of Array.isArray(group.presets) ? group.presets : []) {
                groupedPresets.add(presetName);
            }
        }

        // Add ungrouped global presets first
        for (let i = 0; i < globalOptions.length; i++) {
            const opt = globalOptions[i];
            if (!groupedPresets.has(opt.text)) {
                consumedGlobalIndices.add(i);
                $select.append($('<option></option>').val(opt.value).text(opt.text));
            }
        }

        const renderGroup = (group, depth, effectiveParentId) => {
            if (!group || renderedGroups.has(group.id)) {
                return;
            }
            renderedGroups.add(group.id);

            const $header = $('<option></option>')
                .val(`__group_header__${group.id}`)
                .text(group.name)
                .attr('data-preset-group-id', group.id)
                .attr('data-preset-group-header', 'true')
                .attr('data-depth', depth);
            if (effectiveParentId) {
                $header.attr('data-preset-group-parent-id', effectiveParentId);
            }
            $header.prop('disabled', true);
            $select.append($header);

            for (const presetName of Array.isArray(group.presets) ? group.presets : []) {
                const optIdx = globalOptions.findIndex((o, idx) => !consumedGlobalIndices.has(idx) && o.text === presetName);
                if (optIdx !== -1) {
                    consumedGlobalIndices.add(optIdx);
                    const opt = globalOptions[optIdx];
                    const $option = $('<option></option>')
                        .val(opt.value)
                        .text(opt.text)
                        .attr('data-preset-group-id', group.id)
                        .attr('data-preset-group-member', 'true')
                        .attr('data-depth', depth);
                    $select.append($option);
                }
            }

            const childGroups = this.getGroupChildren(group.id);
            for (const child of childGroups) {
                renderGroup(child, depth + 1, group.id);
            }
        };

        // Top-level groups plus orphaned groups (whose parentId does not exist)
        const rootGroups = groups.filter(g => !g.parentId || !groupMap.has(g.parentId));
        for (const group of rootGroups) {
            renderGroup(group, 0, null);
        }

        // Pure cycle components whose members all point to each other
        for (const group of groups) {
            if (!renderedGroups.has(group.id)) {
                renderGroup(group, 0, null);
            }
        }

        // Safety net: any remaining unconsumed global option stays visible
        for (let i = 0; i < globalOptions.length; i++) {
            if (!consumedGlobalIndices.has(i)) {
                const opt = globalOptions[i];
                $select.append($('<option></option>').val(opt.value).text(opt.text));
            }
        }

        // Restore selection
        if (currentValue) {
            $select.val(currentValue);
        }

        // Refresh select2 if initialized
        if ($select.data('select2')) {
            $select.trigger('change.select2');
        }
    }

    /**
     * Updates group data when a preset is renamed.
     * @param {string} oldName
     * @param {string} newName
     */
    updatePresetNameInGroups(oldName, newName) {
        let changed = false;
        for (const group of this.getPresetGroups()) {
            for (let i = 0; i < group.presets.length; i++) {
                if (group.presets[i] === oldName) {
                    group.presets[i] = newName;
                    changed = true;
                }
            }
        }
        if (changed) {
            saveSettingsDebounced();
            this.emitPresetGroupsChanged();
        }
    }

    /**
     * Removes a preset from groups when deleted.
     * @param {string} presetName
     */
    removeDeletedPresetFromGroups(presetName) {
        let changed = false;
        for (const group of this.getPresetGroups()) {
            const before = group.presets.length;
            group.presets = group.presets.filter(name => name !== presetName);
            if (group.presets.length !== before) {
                changed = true;
            }
        }
        if (changed) {
            saveSettingsDebounced();
            this.emitPresetGroupsChanged();
        }
    }
}

/**
 * Selects a preset by name for current API.
 * @param {any} _ Named arguments
 * @param {string} name Unnamed arguments
 * @returns {Promise<string>} Selected or current preset name
 */
async function presetCommandCallback(_, name) {
    const shouldReconnect = online_status !== 'no_connection';
    const presetManager = getPresetManager();
    const allPresets = presetManager.getAllPresets();
    const currentPreset = presetManager.getSelectedPresetName();

    if (!presetManager) {
        console.debug(`Preset Manager not found for API: ${main_api}`);
        return '';
    }

    if (!name) {
        console.log('No name provided for /preset command, using current preset');
        return currentPreset;
    }

    if (!Array.isArray(allPresets) || allPresets.length === 0) {
        console.log(`No presets found for API: ${main_api}`);
        return currentPreset;
    }

    // Find exact match
    const exactMatch = allPresets.find(p => p.toLowerCase().trim() === name.toLowerCase().trim());

    if (exactMatch) {
        console.log('Found exact preset match', exactMatch);

        if (currentPreset !== exactMatch) {
            const presetValue = presetManager.findPreset(exactMatch);

            if (presetValue) {
                await presetManager.selectPreset(presetValue);
                shouldReconnect && await waitForConnection();
            }
        }

        return exactMatch;
    } else {
        // Find fuzzy match
        const fuse = new Fuse(allPresets);
        const fuzzyMatch = fuse.search(name);

        if (!fuzzyMatch.length) {
            console.warn(`WARN: Preset found with name ${name}`);
            return currentPreset;
        }

        const fuzzyPresetName = fuzzyMatch[0].item;
        const fuzzyPresetValue = presetManager.findPreset(fuzzyPresetName);

        if (fuzzyPresetValue) {
            console.log('Found fuzzy preset match', fuzzyPresetName);

            if (currentPreset !== fuzzyPresetName) {
                await presetManager.selectPreset(fuzzyPresetValue);
                shouldReconnect && await waitForConnection();
            }
        }

        return fuzzyPresetName;
    }
}

/**
 * Waits for API connection to be established.
 */
async function waitForConnection() {
    try {
        await waitUntilCondition(() => online_status !== 'no_connection', 10000, 100);
    } catch {
        console.log('Timeout waiting for API to connect');
    }
}

export async function initPresetManager() {
    eventSource.on(event_types.CHAT_CHANGED, autoSelectPreset);
    eventSource.on(event_types.PRESET_DELETED, ({ apiId, name } = {}) => {
        if (!name) return;
        const manager = getPresetManager(apiId);
        if (!manager) return;
        manager.removeDeletedPresetFromGroups(name);
        manager.rebuildSelectWithGroups();
    });
    registerPresetManagers();
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'preset',
        callback: presetCommandCallback,
        returns: 'current preset',
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'name',
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: () => getPresetManager().getAllPresets().map(preset => new SlashCommandEnumValue(preset, null, enumTypes.enum, enumIcons.preset)),
            }),
        ],
        helpString: `
            <div>
                Sets a preset by name for the current API. Gets the current preset if no name is provided.
            </div>
            <div>
                <strong>Example:</strong>
                <ul>
                    <li>
                        <pre><code>/preset myPreset</code></pre>
                    </li>
                    <li>
                        <pre><code>/preset</code></pre>
                    </li>
                </ul>
            </div>
        `,
    }));


    $(document).on('click', '[data-preset-manager-update]', async function () {
        const apiId = $(this).data('preset-manager-update');
        const presetManager = getPresetManager(apiId);

        if (!presetManager) {
            console.warn(`Preset Manager not found for API: ${apiId}`);
            return;
        }

        await presetManager.updatePreset();
    });

    $(document).on('click', '[data-preset-manager-new]', async function () {
        const apiId = $(this).data('preset-manager-new');
        const presetManager = getPresetManager(apiId);

        if (!presetManager) {
            console.warn(`Preset Manager not found for API: ${apiId}`);
            return;
        }

        await presetManager.savePresetAs();
    });

    $(document).on('click', '[data-preset-manager-rename]', async function () {
        const apiId = $(this).data('preset-manager-rename');

        // Luker: card-bound dispatch MUST run before the global rename path.
        // When the openai preset selector currently shows a card-bound ghost
        // option (value encoded via preset-ref-codec), route rename through
        // the Layer 1 API `renameCharacterBoundPreset` which mutates only the
        // card slot — no PRESET_RENAMED events, no `preset_groups` walk, no
        // orphan file in `data/<user>/OpenAI Settings/`. Other apiIds
        // (nai / textgenerationwebui / …) have no card-bound concept and
        // fall through to the original global path below.
        if (apiId === 'openai') {
            const selectValue = String($('#settings_preset_openai').val() ?? '');
            const decoded = decodeCardBoundOptionValue(selectValue);
            if (decoded) {
                const popupHeader = t`Rename card-bound preset`;
                const oldName = decoded.name;
                const newName = await getSanitizedFilename(
                    await Popup.show.input(popupHeader, t`Enter a new name:`, oldName) || '',
                );
                if (!newName || oldName === newName) return;
                if (equalsIgnoreCaseAndAccents(oldName, newName)) {
                    toastr.warning(t`Name not accepted, as it is the same as before (ignoring case and accents).`, t`Rename Preset`);
                    return;
                }
                const ctx = getContext();
                const character = ctx.characters?.find(c => c && c.avatar === decoded.avatar);
                if (!character) {
                    toastr.error(t`Character card not found`);
                    return;
                }
                try {
                    await renameCharacterBoundPreset(character, oldName, newName);
                    // Rebuild the ghost optgroup + preserve selection.
                    // `maybeApplyCharacterBoundPreset` calls
                    // `upsertCharacterBoundRuntimeOptions`, which regenerates
                    // each ghost <option>'s value via
                    // `encodeCardBoundOptionValue(avatar, newName)` and its
                    // textContent from the new name; the runtimeOptions Map
                    // key is refreshed in the same pass. We do NOT hand-patch
                    // the DOM `option.textContent` — doing so would desync
                    // the Map (Task 3 depends on the Map to look up the
                    // preset body by value).
                    await maybeApplyCharacterBoundPreset();
                    toastr.success(t`Card-bound preset renamed`);
                } catch (err) {
                    console.error('card-bound rename failed', err);
                    toastr.error(String(err?.message || err));
                }
                return;
            }
        }

        const presetManager = getPresetManager(apiId);

        if (!presetManager) {
            console.warn(`Preset Manager not found for API: ${apiId}`);
            return;
        }

        const popupHeader = !presetManager.isAdvancedFormatting() ? t`Rename preset` : t`Rename template`;
        const oldName = presetManager.getSelectedPresetName();
        const newName = await getSanitizedFilename(await Popup.show.input(popupHeader, t`Enter a new name:`, oldName) || '');
        if (!newName || oldName === newName) {
            console.debug(!presetManager.isAdvancedFormatting() ? 'Preset rename cancelled' : 'Template rename cancelled');
            return;
        }
        if (equalsIgnoreCaseAndAccents(oldName, newName)) {
            toastr.warning(t`Name not accepted, as it is the same as before (ignoring case and accents).`, t`Rename Preset`);
            return;
        }

        await eventSource.emit(event_types.PRESET_RENAMED_BEFORE, { apiId: apiId, oldName: oldName, newName: newName });
        let renamed;
        try {
            renamed = await presetManager.renamePreset(newName);
        } catch {
            return;
        }
        await eventSource.emit(event_types.PRESET_RENAMED, {
            apiId: apiId,
            oldName: renamed?.oldName || oldName,
            newName: renamed?.newName || newName,
        });

        const successToast = !presetManager.isAdvancedFormatting() ? t`Preset renamed` : t`Template renamed`;
        toastr.success(successToast);
    });

    $(document).on('click', '[data-preset-manager-export]', async function () {
        const apiId = $(this).data('preset-manager-export');
        const presetManager = getPresetManager(apiId);

        if (!presetManager) {
            console.warn(`Preset Manager not found for API: ${apiId}`);
            return;
        }

        const selected = $(presetManager.select).find('option:selected');
        const name = selected.text();
        const preset = presetManager.getPresetSettings(name);
        const data = JSON.stringify(preset, null, 4);
        download(data, `${name}.json`, 'application/json');
    });

    $(document).on('click', '[data-preset-manager-import]', async function () {
        const apiId = $(this).data('preset-manager-import');
        $(`[data-preset-manager-file="${apiId}"]`).trigger('click');
    });

    $(document).on('click', '[data-preset-manager-linked-lorebook]', async function () {
        const apiId = $(this).data('preset-manager-linked-lorebook');
        await managePresetLinkedLorebook(apiId);
    });

    $(document).on('click', '[data-preset-manager-reimport-regex]', async function () {
        const apiId = $(this).data('preset-manager-reimport-regex');
        const { reimportPresetEmbeddedRegexScripts } = await import('./extensions/regex/index.js');
        await reimportPresetEmbeddedRegexScripts(apiId);
    });

    $(document).on('change', '[data-preset-manager-file]', async function (e) {
        const apiId = $(this).data('preset-manager-file');
        const presetManager = getPresetManager(apiId);

        if (!presetManager) {
            console.warn(`Preset Manager not found for API: ${apiId}`);
            return;
        }

        const file = e.target.files[0];

        if (!file) {
            return;
        }

        const fileName = file.name.replace('.json', '').replace('.settings', '');
        const data = await parseJsonFile(file);
        const name = data?.name ?? fileName;
        data.name = name;

        await presetManager.savePreset(name, data);
        const successToast = !presetManager.isAdvancedFormatting() ? t`Preset imported` : t`Template imported`;
        toastr.success(successToast);
        e.target.value = null;
    });

    $(document).on('click', '[data-preset-manager-delete]', async function () {
        const apiId = $(this).data('preset-manager-delete');
        const presetManager = getPresetManager(apiId);

        if (!presetManager) {
            console.warn(`Preset Manager not found for API: ${apiId}`);
            return;
        }

        await presetManager.deletePresetInteractive();
    });

    $(document).on('click', '[data-preset-manager-restore]', async function () {
        const apiId = $(this).data('preset-manager-restore');
        const presetManager = getPresetManager(apiId);

        if (!presetManager) {
            console.warn(`Preset Manager not found for API: ${apiId}`);
            return;
        }

        const name = presetManager.getSelectedPresetName();
        const data = await presetManager.getDefaultPreset(name);

        if (name == 'gui') {
            toastr.info(t`Cannot restore GUI preset`);
            return;
        }

        if (!data) {
            return;
        }

        if (data.isDefault) {
            if (Object.keys(data.preset).length === 0) {
                const errorToast = !presetManager.isAdvancedFormatting() ? t`Default preset cannot be restored` : t`Default template cannot be restored`;
                toastr.error(errorToast);
                return;
            }

            const confirmText = !presetManager.isAdvancedFormatting()
                ? t`Resetting a <b>default preset</b> will restore the default settings.`
                : t`Resetting a <b>default template</b> will restore the default settings.`;
            const confirm = await Popup.show.confirm(t`Are you sure?`, confirmText);
            if (!confirm) {
                return;
            }

            const headers = createIdempotencyHeaders(getRequestHeaders());
            const response = await fetch('/api/presets/restore-default', {
                method: 'POST',
                headers,
                body: JSON.stringify({ apiId: presetManager.apiId, name }),
            });

            if (!response.ok) {
                const errorToast = !presetManager.isAdvancedFormatting() ? t`Failed to restore default preset` : t`Failed to restore default template`;
                toastr.error(errorToast);
                return;
            }

            const restored = await response.json();
            const hasValidPreset = restored?.preset && typeof restored.preset === 'object' && !Array.isArray(restored.preset);
            if (typeof restored?.name !== 'string' || !restored.name.trim() || !hasValidPreset) {
                console.error('Invalid response from /api/presets/restore-default', restored);
                const errorToast = !presetManager.isAdvancedFormatting() ? t`Failed to restore default preset` : t`Failed to restore default template`;
                toastr.error(errorToast);
                return;
            }
            const restoredName = restored.name;
            const restoredPreset = restored.preset;
            invalidateResourceReadsByPrefix('/api/presets/');
            presetManager.updateList(restoredName, restoredPreset, { select: false });
            const option = presetManager.findPreset(restoredName, { origin: 'global' });
            presetManager.selectPreset(option);
            const successToast = !presetManager.isAdvancedFormatting() ? t`Default preset restored` : t`Default template restored`;
            toastr.success(successToast);
        } else {
            const confirmText = !presetManager.isAdvancedFormatting()
                ? t`Resetting a <b>custom preset</b> will restore to the last saved state.`
                : t`Resetting a <b>custom template</b> will restore to the last saved state.`;
            const confirm = await Popup.show.confirm(t`Are you sure?`, confirmText);
            if (!confirm) {
                return;
            }

            const selectedOpt = $(presetManager.select).find('option:selected');
            const option = (presetManager.apiId === 'openai' && selectedOpt.attr('data-luker-char-bound') === '1')
                ? selectedOpt.val()
                : presetManager.findPreset(name, { origin: 'global' });
            presetManager.selectPreset(option);
            const successToast = !presetManager.isAdvancedFormatting() ? t`Preset restored` : t`Template restored`;
            toastr.success(successToast);
        }
    });

    $('#af_master_import').on('click', () => {
        $('#af_master_import_file').trigger('click');
    });

    $('#af_master_import_file').on('change', async function (e) {
        if (!(e.target instanceof HTMLInputElement)) {
            return;
        }
        const file = e.target.files[0];

        if (!file) {
            return;
        }

        const data = await parseJsonFile(file);
        const fileName = file.name.replace('.json', '');
        await PresetManager.performMasterImport(data, fileName);
        e.target.value = null;
    });

    $('#af_master_export').on('click', async () => {
        const data = await PresetManager.performMasterExport();

        if (!data) {
            return;
        }

        const shortDate = new Date().toISOString().split('T')[0];
        download(data, `ST-formatting-${shortDate}.json`, 'application/json');
    });
}
