// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Image Generation's Workbench integration hooks (declared in
// illustration/settings-ui.js): backup section "sd", the shareable "image"
// preset-pack payload, AI slots and the new-account probe. Only
// `extension_settings.sd` is written, always through the settings store or
// in place so live references (illustration settings, generation presets)
// stay intact.

import { translate } from '../../i18n.js';
import { deepStripSecrets, isPlainObject, trimStr } from '../../lens-shared/model/pack-utils.js';
import { restoreObjectInPlace } from '../../lens-shared/model/settings-backup.js';
import { createPresetRefCollector } from '../../lens-shared/model/preset-refs.js';
import { isSdActive, writeSdFlag } from './lens/simple-presets.js';

const SD_KEY = 'sd';
const BACKUP_BOOL_KEYS = Object.freeze(['interactive_mode', 'function_tool', 'wand_visible', 'command_visible']);
const ILLUSTRATION_BOOL_KEYS = Object.freeze(['enabled', 'autoGenerate']);
const PACK_FLAG_MAP = Object.freeze({
    interactiveMode: 'interactive_mode',
    functionTool: 'function_tool',
    wandVisible: 'wand_visible',
    commandVisible: 'command_visible',
});

function invalid(strict) {
    if (strict) throw new Error(translate('Invalid backup data'));
}

function forEachIllustrationPreset(sd, fn) {
    const presets = sd?.illustration?.presets;
    if (!Array.isArray(presets)) return;
    for (const preset of presets) {
        if (isPlainObject(preset)) fn(preset);
    }
}

/** Whether `extension_settings.sd` looked user-configured when the page loaded. */
export function sdWasConfiguredAtStartup(readStartup) {
    const sd = readStartup(SD_KEY);
    if (!isPlainObject(sd)) return false;
    return isSdActive(sd)
        || sd.illustration?.initialized === true
        || (Array.isArray(sd.generationPresets?.presets) && sd.generationPresets.presets.length > 0);
}

/**
 * @param {{ context: object, settings: object, store: { get: Function, set: Function }, notify: () => void }} deps
 */
export function createSdWorkbenchHooks({ context, settings, store, notify }) {
    const sdSettings = () => {
        const ext = context.extensionSettings;
        if (!isPlainObject(ext[SD_KEY])) ext[SD_KEY] = {};
        return ext[SD_KEY];
    };
    const persist = () => {
        context.saveSettingsDebounced?.();
        notify();
    };

    const backup = {
        sections: [SD_KEY],
        export: () => ({ [SD_KEY]: JSON.parse(JSON.stringify(sdSettings())) }),
        normalize(sections, { strict = false } = {}) {
            const block = sections[SD_KEY];
            if (!isPlainObject(block)) return {};
            for (const key of BACKUP_BOOL_KEYS) {
                if (block[key] !== undefined && typeof block[key] !== 'boolean') {
                    invalid(strict);
                    delete block[key];
                }
            }
            if (block.illustration !== undefined) {
                if (!isPlainObject(block.illustration)) {
                    invalid(strict);
                    delete block.illustration;
                } else {
                    for (const key of ILLUSTRATION_BOOL_KEYS) {
                        if (block.illustration[key] !== undefined && typeof block.illustration[key] !== 'boolean') {
                            invalid(strict);
                            delete block.illustration[key];
                        }
                    }
                }
            }
            return { [SD_KEY]: block };
        },
        import(_store, sections, { preserveLocalBindings = false } = {}) {
            const block = sections[SD_KEY];
            if (!isPlainObject(block)) return;
            const ext = context.extensionSettings;
            const wasEnabled = Boolean(settings.enabled);
            ext[SD_KEY] = restoreObjectInPlace(ext[SD_KEY], block, { preserveLocalBindings });
            // Re-run the writers so checkboxes, menus and the function tool follow.
            for (const key of BACKUP_BOOL_KEYS) {
                if (typeof ext[SD_KEY][key] === 'boolean') writeSdFlag(ext[SD_KEY], key, ext[SD_KEY][key]);
            }
            if (Boolean(settings.enabled) !== wasEnabled) store.set('enabled', Boolean(settings.enabled));
            persist();
        },
        presetRefs(sections) {
            const list = [];
            const add = createPresetRefCollector(list);
            forEachIllustrationPreset(sections[SD_KEY], (preset) => {
                add(preset.llm?.llmPresetName);
                add(preset.explorationLlm?.llmPresetName);
            });
            return list;
        },
        remapPresetRefs(sections, remap) {
            forEachIllustrationPreset(sections[SD_KEY], (preset) => {
                for (const slot of ['llm', 'explorationLlm']) {
                    const name = preset[slot]?.llmPresetName;
                    if (typeof name === 'string' && name.trim()) preset[slot].llmPresetName = remap(name);
                }
            });
        },
        summary: (sections) => ({ enabled: isSdActive(sections[SD_KEY]) }),
    };

    const presetPack = {
        kind: 'image',
        label: () => translate('Drawing Studio'),
        validate(raw, { path, errors, stripped }) {
            if (!isPlainObject(raw)) {
                errors.push({ code: 'invalid_payload', path, message: '画图画室配置（payload）必须是对象。' });
                return null;
            }
            deepStripSecrets(raw, path, stripped);
            const out = {};
            for (const key of ['enabled', 'autoGenerate', ...Object.keys(PACK_FLAG_MAP)]) {
                if (typeof raw[key] === 'boolean') out[key] = raw[key];
            }
            if (typeof raw.stylePreset === 'string') out.stylePreset = trimStr(raw.stylePreset, 80);
            if (typeof raw.promptPrefix === 'string') out.promptPrefix = trimStr(raw.promptPrefix, 4000);
            if (typeof raw.negativePrompt === 'string') out.negativePrompt = trimStr(raw.negativePrompt, 4000);
            if (Object.keys(out).length === 0) {
                errors.push({ code: 'empty_image_payload', path, message: '画图画室预设包不包含有效配置项。' });
                return null;
            }
            return out;
        },
        extract() {
            const sd = sdSettings();
            const out = {
                enabled: Boolean(settings.enabled),
                autoGenerate: Boolean(settings.autoGenerate),
            };
            for (const [packKey, key] of Object.entries(PACK_FLAG_MAP)) out[packKey] = Boolean(sd[key]);
            if (typeof sd.style === 'string' && sd.style.trim()) out.stylePreset = trimStr(sd.style, 80);
            if (typeof sd.prompt_prefix === 'string' && sd.prompt_prefix.trim()) out.promptPrefix = trimStr(sd.prompt_prefix, 4000);
            if (typeof sd.negative_prompt === 'string' && sd.negative_prompt.trim()) out.negativePrompt = trimStr(sd.negative_prompt, 4000);
            return out;
        },
        apply(_store, img) {
            const sd = sdSettings();
            if (typeof img.enabled === 'boolean') store.set('enabled', img.enabled);
            if (typeof img.autoGenerate === 'boolean') store.set('autoGenerate', img.autoGenerate);
            for (const [packKey, key] of Object.entries(PACK_FLAG_MAP)) {
                if (typeof img[packKey] === 'boolean') writeSdFlag(sd, key, img[packKey]);
            }
            if (typeof img.stylePreset === 'string') sd.style = img.stylePreset;
            if (typeof img.promptPrefix === 'string') sd.prompt_prefix = img.promptPrefix;
            if (typeof img.negativePrompt === 'string') sd.negative_prompt = img.negativePrompt;
            persist();
            return null;
        },
        describe(img) {
            if (img.enabled === false) return '关闭自动插图';
            const parts = ['画图画室配置'];
            if (img.autoGenerate) parts.push('自动生成插图');
            if (img.stylePreset) parts.push(`画风：${img.stylePreset}`);
            return parts.join(' · ');
        },
        readFeature: () => isSdActive(sdSettings()),
        writeFeature(_store, enabled) {
            const next = Boolean(enabled);
            store.set('enabled', next);
            store.set('autoGenerate', next);
            if (!next) {
                for (const key of Object.values(PACK_FLAG_MAP)) writeSdFlag(sdSettings(), key, false);
            }
            persist();
        },
    };

    return {
        wasConfiguredAtStartup: sdWasConfiguredAtStartup,
        runPanelProducer: () => Boolean(settings.enabled),
        aiSlots: [
            {
                id: 'sdIllustration',
                label: () => translate('Image Generation · Prompt writer'),
                note: () => translate('Turns story scenes into drawing prompts; a cheap fast model is enough'),
                connection: { key: 'preset.llm.apiPresetName', kind: 'chat' },
                preset: { key: 'preset.llm.llmPresetName' },
            },
            {
                id: 'sdProfileAgent',
                label: () => translate('Image Generation · Character profile agent'),
                note: () => translate('Researches character looks and reference images; empty follows the prompt writer'),
                connection: { key: 'preset.explorationLlm.apiPresetName', kind: 'chat' },
                preset: { key: 'preset.explorationLlm.llmPresetName' },
            },
        ],
        backup,
        presetPack,
        askSnapshot: () => {
            const sd = sdSettings();
            return {
                illustrationEnabled: Boolean(settings.enabled),
                autoGenerate: Boolean(settings.autoGenerate),
                interactiveMode: Boolean(sd.interactive_mode),
                functionTool: Boolean(sd.function_tool),
                source: String(sd.source || ''),
            };
        },
    };
}
