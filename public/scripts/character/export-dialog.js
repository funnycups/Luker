// SPDX-License-Identifier: AGPL-3.0-or-later

import { t, translate } from '../i18n.js';
import { escapeHtml } from '../lib/html-escape.js';
import { listCharacterExportSkills } from '../skills/embed-export-hook.js';

function describeExportSpecHint(format, cardSpec, tr) {
    if (format === 'json') {
        return cardSpec === 'v2'
            ? tr('Exports a CCv2 JSON file and strips V3-only fields.')
            : tr('Exports a Character Card V3 JSON file.');
    }
    if (cardSpec === 'v3-compat') {
        return tr('Writes both ccv3 and a V2-compatible chara chunk for older tools.');
    }
    if (cardSpec === 'v2') {
        return tr('Writes only a CCv2 chara chunk and strips V3-only fields.');
    }
    return tr('Writes only the ccv3 chunk for modern clients without duplicate metadata.');
}

/**
 * Builds the DOM element and live format/spec synchronization for the character
 * export dialog.
 *
 * @param {object} opts
 * @param {string} opts.characterName Display name of the character being exported
 * @param {Array<{ name?: string }>} [opts.skills=[]] Installed character-scope skills
 * @param {(key: string) => string} [opts.tr=translate] Translator function
 * @returns {{
 *   element: HTMLDivElement,
 *   readSelection: () => { format: 'png'|'json', cardSpec: 'v3'|'v3-compat'|'v2', includeSkills: boolean },
 * }}
 */
export function createCharacterExportDialogContent({
    characterName = '',
    skills = [],
    tr = translate,
} = {}) {
    const skillNames = (Array.isArray(skills) ? skills : []).map(skill => skill?.name).filter(Boolean);
    const scopeLabel = tr('Character: ${0}').replace('${0}', characterName);

    const container = document.createElement('div');
    container.className = 'character_export_dialog';

    const skillsSectionHtml = skillNames.length > 0
        ? `
        <div class="character_export_skills luker_skill_export_confirm">
            <label class="checkbox_label" for="character_export_include_skills">
                <input id="character_export_include_skills" type="checkbox" checked />
                <span>${escapeHtml(tr('Include this character\'s skills in the export'))}</span>
            </label>
            <div class="luker_skill_export_confirm_scope"><b>${escapeHtml(scopeLabel)}</b></div>
            <ul class="luker_skill_export_confirm_list">${skillNames.map(name => `<li>${escapeHtml(name)}</li>`).join('')}</ul>
        </div>`
        : '';

    container.innerHTML = `
        <h3>${escapeHtml(tr('Export Character Card'))}</h3>
        <div class="character_export_field">
            <label for="character_export_format">${escapeHtml(tr('File format'))}</label>
            <select id="character_export_format" class="text_pole">
                <option value="png" selected>PNG</option>
                <option value="json">JSON</option>
            </select>
        </div>
        <div class="character_export_field">
            <label for="character_export_spec">${escapeHtml(tr('Card specification'))}</label>
            <select id="character_export_spec" class="text_pole">
                <option value="v3" selected>V3</option>
                <option value="v3-compat">${escapeHtml(tr('V3 (V2 compatible)'))}</option>
                <option value="v2">V2</option>
            </select>
            <div id="character_export_spec_hint" class="character_export_spec_hint"></div>
        </div>
        ${skillsSectionHtml}
    `;

    /** @type {HTMLSelectElement} */
    const formatSelect = container.querySelector('#character_export_format');
    /** @type {HTMLSelectElement} */
    const specSelect = container.querySelector('#character_export_spec');
    /** @type {HTMLOptionElement} */
    const v3CompatOption = specSelect.querySelector('option[value="v3-compat"]');
    /** @type {HTMLOptionElement} */
    const v2Option = specSelect.querySelector('option[value="v2"]');
    /** @type {HTMLDivElement} */
    const hintEl = container.querySelector('#character_export_spec_hint');
    /** @type {HTMLInputElement | null} */
    const skillsCheckbox = container.querySelector('#character_export_include_skills');

    const syncSpecOptions = () => {
        const format = formatSelect.value;
        if (format === 'json') {
            if (specSelect.value === 'v3-compat') {
                specSelect.value = 'v3';
            }
            v3CompatOption.selected = false;
            if (v3CompatOption.parentNode === specSelect) {
                specSelect.removeChild(v3CompatOption);
            }
        } else if (v3CompatOption.parentNode !== specSelect) {
            const currentValue = specSelect.value;
            v3CompatOption.selected = false;
            specSelect.insertBefore(v3CompatOption, v2Option);
            specSelect.value = currentValue;
        }
        hintEl.textContent = describeExportSpecHint(format, specSelect.value, tr);
    };

    formatSelect.addEventListener('change', syncSpecOptions);
    specSelect.addEventListener('change', syncSpecOptions);
    syncSpecOptions();

    return {
        element: container,
        readSelection: () => {
            const format = formatSelect.value === 'json' ? 'json' : 'png';
            let cardSpec = specSelect.value;
            if (format === 'json' && cardSpec === 'v3-compat') {
                cardSpec = 'v3';
            }
            if (cardSpec !== 'v3' && cardSpec !== 'v3-compat' && cardSpec !== 'v2') {
                cardSpec = 'v3';
            }
            return {
                format,
                cardSpec,
                includeSkills: Boolean(skillsCheckbox?.checked),
            };
        },
    };
}

/**
 * Opens the character export modal dialog with file format, card specification,
 * and optional character-scope skill bundling controls.
 *
 * @param {object} opts
 * @param {object} opts.context Application context
 * @param {string} opts.characterFile Character avatar filename
 * @param {string} [opts.characterName] Display name for the skill scope label
 * @param {Function} opts.Popup Popup constructor
 * @param {object} opts.POPUP_TYPE Popup type enum
 * @param {object} opts.POPUP_RESULT Popup result enum
 * @param {(key: string) => string} [opts.tr=translate] Translator function
 * @param {typeof listCharacterExportSkills} [opts.listSkills=listCharacterExportSkills] Skill lister
 * @param {{ error?: (msg: string) => void }} [opts.toast=globalThis.toastr] Toast notifier
 * @returns {Promise<{ format: 'png'|'json', cardSpec: 'v3'|'v3-compat'|'v2', includeSkills: boolean } | null>}
 */
export async function openCharacterExportDialog({
    context,
    characterFile,
    characterName,
    Popup: PopupCtor,
    POPUP_TYPE: popupType,
    POPUP_RESULT: popupResult,
    tr = translate,
    listSkills = listCharacterExportSkills,
    toast = globalThis.toastr,
} = {}) {
    if (typeof PopupCtor !== 'function' || !popupType || !popupResult) {
        throw new TypeError('openCharacterExportDialog requires Popup, POPUP_TYPE, and POPUP_RESULT.');
    }
    let skills = [];
    try {
        skills = await listSkills({ context, characterFile });
    } catch (err) {
        console.error('Failed to check character skills for export:', err);
        toast?.error?.(t`Failed to bundle this character's skills. The card was exported without them.`);
    }

    const displayName = characterName
        || context?.characters?.find(character => character.avatar === characterFile)?.name
        || String(characterFile || '');

    const { element, readSelection } = createCharacterExportDialogContent({
        characterName: displayName,
        skills,
        tr,
    });

    const popup = new PopupCtor(element, popupType.CONFIRM, '', {
        okButton: tr('Export'),
        cancelButton: tr('Cancel'),
        leftAlign: true,
        allowVerticalScrolling: true,
        className: 'character_export_popup',
    });

    const result = await popup.show();
    if (result !== popupResult.AFFIRMATIVE && result !== true) {
        return null;
    }

    return readSelection();
}
