// SPDX-License-Identifier: AGPL-3.0-or-later
//
// TTS settings as one declaration (lens-shared/settings-schema): registered
// with the Workbench, or rendered natively in the Extensions drawer when the
// Workbench is unavailable. Covers every TTS setting; the provider's own
// settings form is a custom field that keeps one persistent element so the
// provider's handlers stay bound whichever renderer shows it.

import { translate } from '../../i18n.js';
import { regexFromString } from '../../utils.js';
import { BUILTIN_PRESET_REFS } from '../../lib/builtin-presets.js';
import { openBuiltinPresetViewer, openPresetDerivation } from '../../lens-shared/preset-examples.js';
import { getOpenAIPresetNames } from '../../lens-shared/preset-selectors.js';
import { createBehaviorSummary, summaryModelToLines } from '../../lens-shared/behavior-summary.js';
import { button as lensButton } from '../../lens-shared/ui.js';
import { createEmitter } from '../../lens-shared/settings-schema/core.js';
import { mountExtensionSettings } from '../../lens-shared/settings-schema/index.js';
import { onActivate } from '../../lens-shared/settings-schema/native.js';
import { getWorkbenchApi } from '../../lens-shared/workbench-api.js';
import { createVisibilityRefreshController } from '../../lens-shared/deferred-ui-refresh.js';
import { buildTtsNarrationSummary, buildTtsNpcAttributionSummary } from './behavior-summary-models.js';

const SETTINGS_ID = 'tts';
const BLOCK_ID = 'tts_settings';
const HOLDER_ID = 'tts_provider_holder';
const T = (text, key = null) => () => translate(text, key);

const NARRATION_SUMMARY_FIELD_MAP = Object.freeze({
    enabled: '__master__',
    provider: 'currentProvider',
    narrateUser: 'narrate_user',
    autoGeneration: 'auto_generation',
    periodicAutoGeneration: 'periodic_auto_generation',
    narrateByParagraphs: 'narrate_by_paragraphs',
    narrateQuoted: 'narrate_quoted_only',
    narrateDialogues: 'narrate_dialogues_only',
    narrateTranslatedOnly: 'narrate_translated_only',
    skipCodeblocks: 'skip_codeblocks',
    skipTags: 'skip_tags',
    passAsterisks: 'pass_asterisks',
    multiVoiceEnabled: 'multi_voice_enabled',
    applyRegex: 'apply_regex',
    regexPattern: 'regex_pattern',
    playbackRate: 'playback_rate',
});

const NPC_SUMMARY_FIELD_MAP = Object.freeze({
    enabled: '__master__',
    npcAttributionEnabled: 'npcAttributionEnabled',
    apiPreset: 'npcAttributionApiPresetName',
    preset: 'npcAttributionPresetName',
    retryMax: 'npcAttributionRetryMax',
    multiVoiceEnabled: 'multi_voice_enabled',
});

function resolveSchemaFieldTarget(schemaKey, scopeEl) {
    if (!scopeEl || !schemaKey) return [];
    if (schemaKey === '__master__') {
        const nativeMaster = scopeEl.querySelector('.lns-master');
        if (nativeMaster) {
            const input = nativeMaster.querySelector('input[type="checkbox"]') || nativeMaster;
            return [{ control: input, highlight: nativeMaster }];
        }
        const wbMaster = scopeEl.querySelector('.lss-master');
        if (wbMaster) {
            const control = wbMaster.querySelector('[role="switch"], button, input') || wbMaster;
            return [{ control, highlight: wbMaster }];
        }
        return [];
    }
    const escaped = typeof globalThis.CSS?.escape === 'function'
        ? globalThis.CSS.escape(schemaKey)
        : schemaKey.replace(/["\\]/g, '\\$&');
    const rows = scopeEl.querySelectorAll(`[data-field-key="${escaped}"]`);
    return Array.from(rows).map((row) => {
        const control = row.querySelector('input:not([type="hidden"]), select, textarea, [role="switch"], button, [tabindex]:not([tabindex="-1"])') || row;
        const highlight = row.querySelector('.checkbox_label') || row;
        return { control, highlight };
    });
}

const BOOL_KEYS = new Set([
    'enabled', 'auto_generation', 'periodic_auto_generation', 'narrate_by_paragraphs', 'narrate_user',
    'narrate_quoted_only', 'narrate_dialogues_only', 'narrate_translated_only', 'skip_codeblocks',
    'skip_tags', 'pass_asterisks', 'multi_voice_enabled', 'apply_regex', 'npcAttributionEnabled',
]);

/**
 * @param {{
 *   getSettings: () => object,
 *   getContext: () => object,
 *   saveSettings: () => void,
 *   providerNames: () => string[],
 *   onProviderChange: (name: string) => void,
 *   onEnabledChange: () => void,
 *   onMultiVoiceChange: () => void,
 *   onReload: () => void,
 *   onShowVoices: () => void,
 *   onManageVoices: () => void,
 *   onSettingsReveal?: () => void,
 * }} deps
 */
export function createTtsSettingsUi(deps) {
    const { getSettings, getContext, saveSettings } = deps;
    const emitter = createEmitter();
    let statusText = '';
    let statusOk = true;
    let mounted = null;

    // The provider form lives in one element for the whole session; when no
    // renderer shows it, it waits in a hidden holder so `#id` lookups work.
    const providerForm = document.createElement('form');
    providerForm.id = 'tts_provider_settings';
    providerForm.addEventListener('submit', event => event.preventDefault());
    function parkProviderForm() {
        let holder = document.getElementById(HOLDER_ID);
        if (!holder) {
            holder = document.createElement('div');
            holder.id = HOLDER_ID;
            holder.hidden = true;
            document.body.append(holder);
        }
        holder.append(providerForm);
    }
    parkProviderForm();

    const store = Object.freeze({
        get(path) {
            const settings = getSettings();
            if (path === 'playback_rate') return Number(settings.playback_rate ?? 1);
            return settings[path];
        },
        set(path, value) {
            const settings = getSettings();
            if (BOOL_KEYS.has(path)) {
                settings[path] = Boolean(value);
            } else if (path === 'currentProvider') {
                if (!deps.providerNames().includes(value)) return;
                settings.currentProvider = value;
            } else if (path === 'playback_rate') {
                const n = Number(value);
                settings.playback_rate = Number.isFinite(n) ? Math.min(3, Math.max(0, n)) : 1;
            } else if (path === 'regex_pattern' || path === 'npcAttributionApiPresetName' || path === 'npcAttributionPresetName') {
                settings[path] = path === 'regex_pattern' ? String(value ?? '') : String(value ?? '').trim();
            } else if (path === 'npcAttributionRetryMax') {
                settings.npcAttributionRetryMax = Math.max(0, Math.floor(Number(value) || 0));
            } else {
                return;
            }
            saveSettings();
            if (path === 'currentProvider') deps.onProviderChange(value);
            if (path === 'enabled') deps.onEnabledChange();
            if (path === 'multi_voice_enabled') deps.onMultiVoiceChange();
            emitter.emit();
        },
        subscribe(listener) {
            const off = emitter.subscribe(listener);
            const ctx = getContext();
            const types = ctx?.eventTypes || {};
            const events = [
                types.APP_READY,
                types.PRESET_CHANGED,
                types.PRESET_DELETED,
                types.PRESET_RENAMED,
                types.PRESET_GROUPS_CHANGED,
                types.OAI_PRESET_CHANGED_AFTER,
                types.CONNECTION_PROFILE_CREATED,
                types.CONNECTION_PROFILE_UPDATED,
                types.CONNECTION_PROFILE_DELETED,
            ].filter(Boolean);
            for (const evt of events) ctx?.eventSource?.on?.(evt, listener);
            return () => {
                off();
                for (const evt of events) ctx?.eventSource?.removeListener?.(evt, listener);
            };
        },
    });

    const hasWorkbench = () => Boolean(getWorkbenchApi(getContext()));
    const regexInvalid = (s) => Boolean(s.apply_regex && s.regex_pattern && !regexFromString(s.regex_pattern));

    const buildNarrationSummaryModel = () => {
        const s = getSettings();
        return buildTtsNarrationSummary({
            enabled: Boolean(s.enabled),
            provider: String(s.currentProvider || ''),
            autoGeneration: Boolean(s.auto_generation),
            narrateUser: Boolean(s.narrate_user),
            periodicAutoGeneration: Boolean(s.periodic_auto_generation),
            narrateByParagraphs: Boolean(s.narrate_by_paragraphs),
            narrateQuoted: Boolean(s.narrate_quoted_only),
            narrateDialogues: Boolean(s.narrate_dialogues_only),
            narrateTranslatedOnly: Boolean(s.narrate_translated_only),
            skipCodeblocks: Boolean(s.skip_codeblocks),
            skipTags: Boolean(s.skip_tags),
            passAsterisks: Boolean(s.pass_asterisks),
            multiVoiceEnabled: Boolean(s.multi_voice_enabled),
            applyRegex: Boolean(s.apply_regex),
            playbackRate: s.playback_rate,
            translate,
        });
    };

    const buildNpcSummaryModel = ({ canJump = false } = {}) => {
        const s = getSettings();
        return buildTtsNpcAttributionSummary({
            enabled: Boolean(s.enabled),
            npcAttributionEnabled: Boolean(s.npcAttributionEnabled),
            apiPreset: String(s.npcAttributionApiPresetName || ''),
            preset: String(s.npcAttributionPresetName || ''),
            presets: getOpenAIPresetNames(getContext()),
            retryMax: s.npcAttributionRetryMax,
            multiVoiceEnabled: Boolean(s.multi_voice_enabled),
            canActivateMultiVoice: Boolean(canJump),
            canActivateEnabled: Boolean(canJump),
            translate,
        });
    };

    const narrationSummary = () => summaryModelToLines(buildNarrationSummaryModel()).join('\n\n');
    const npcSummary = () => summaryModelToLines(buildNpcSummaryModel()).join('\n\n');

    function behaviorSummaryField({ id, ariaLabel, fieldMap, buildModel }) {
        return {
            type: 'custom',
            mount(host) {
                let boundScope = null;
                const summary = createBehaviorSummary({
                    id,
                    ariaLabel: ariaLabel(),
                    resolveField: (fieldKey, scopeEl) => {
                        const mapped = Object.hasOwn(fieldMap, fieldKey) ? fieldMap[fieldKey] : fieldKey;
                        return resolveSchemaFieldTarget(mapped, scopeEl);
                    },
                    build: () => buildModel({ canJump: true }),
                });
                host.append(summary.el);
                const syncScope = () => {
                    const nextScope = host.closest('[data-settings-id]') || host.parentElement;
                    if (nextScope && nextScope !== boundScope) {
                        boundScope = nextScope;
                        summary.bindScope(nextScope);
                    }
                };
                syncScope();
                return {
                    update() {
                        syncScope();
                        summary.update();
                    },
                    destroy() {
                        boundScope = null;
                        summary.destroy();
                        summary.el.remove();
                    },
                };
            },
        };
    }

    function providerField() {
        return {
            type: 'custom',
            mount(host, { renderer }) {
                const wrap = document.createElement('div');
                wrap.className = 'tts_provider_panel';
                const actions = document.createElement('div');
                actions.className = 'tts_buttons';
                const make = (label, run, key = null) => {
                    const text = translate(label, key);
                    if (renderer === 'workbench') return lensButton(text, () => run(), { small: true });
                    const btn = document.createElement('div');
                    btn.className = 'menu_button menu_button_small';
                    btn.setAttribute('role', 'button');
                    btn.tabIndex = 0;
                    btn.textContent = text;
                    onActivate(btn, () => run());
                    return btn;
                };
                actions.append(
                    make('Reload', deps.onReload, 'tts_refresh'),
                    make('Available voices', deps.onShowVoices),
                    make('Manage voices', deps.onManageVoices),
                );
                wrap.append(providerForm, actions);
                host.append(wrap);
                let destroyed = false;
                let revealed = false;
                let revealController = null;
                const triggerRevealOnce = () => {
                    if (destroyed || revealed) return;
                    revealed = true;
                    deps.onSettingsReveal?.();
                };
                if (typeof deps.onSettingsReveal === 'function') {
                    if (renderer === 'workbench') {
                        triggerRevealOnce();
                    } else {
                        revealController = createVisibilityRefreshController({
                            getTarget: () => wrap,
                            onRefresh: triggerRevealOnce,
                        });
                        queueMicrotask(() => {
                            if (!destroyed && !revealed) {
                                revealController?.schedule();
                            }
                        });
                    }
                }
                return {
                    update() {
                        if (!destroyed && !revealed) {
                            revealController?.schedule();
                        }
                    },
                    destroy() {
                        destroyed = true;
                        revealController?.destroy();
                        revealController = null;
                        parkProviderForm();
                        wrap.remove();
                    },
                };
            },
        };
    }

    function buildDef() {
        return {
            apiVersion: 1,
            id: SETTINGS_ID,
            extension: 'tts',
            title: T('Text-to-speech'),
            description: T('Read replies aloud'),
            icon: 'volume-high',
            tone: 'other',
            order: 50,
            advanced: true,
            store,
            master: { key: 'enabled', label: T('Enable text-to-speech') },
            status: (s) => {
                if (!s.enabled) return translate('Off');
                return [s.currentProvider, statusText && !statusOk ? statusText : ''].filter(Boolean).join(' · ');
            },
            statusTone: (s) => (s.enabled && statusText && !statusOk ? 'error' : ''),
            groups: [
                {
                    id: 'basic',
                    title: T('Common'),
                    simple: true,
                    help: narrationSummary,
                    fields: [
                        behaviorSummaryField({
                            id: 'tts-narration',
                            ariaLabel: () => translate('TTS narration behavior summary'),
                            fieldMap: NARRATION_SUMMARY_FIELD_MAP,
                            buildModel: buildNarrationSummaryModel,
                        }),
                        {
                            key: 'currentProvider',
                            type: 'select',
                            label: T('Select TTS Provider'),
                            options: () => deps.providerNames().map(name => ({ value: name, label: name })),
                            describe: () => statusText,
                            describeTone: () => (statusText && !statusOk ? 'error' : ''),
                        },
                        providerField(),
                        { key: 'auto_generation', type: 'toggle', label: T('Auto Generation') },
                        { key: 'narrate_user', type: 'toggle', label: T('Narrate user messages') },
                        {
                            key: 'playback_rate',
                            type: 'slider',
                            label: T('Audio Playback Speed'),
                            min: 0,
                            max: 3,
                            step: 0.05,
                            liveCommit: true,
                            formatDisplay: (v) => Number(v).toFixed(2),
                            visibleWhen: s => s.currentProvider !== 'System',
                        },
                    ],
                },
                {
                    id: 'voicemap',
                    title: T('Voice map'),
                    simple: true,
                    help: T('Assign a voice to each name. Names the AI discovers while attributing quoted dialogue are added here automatically.'),
                    fields: [
                        {
                            type: 'custom',
                            mount(host, { renderer }) {
                                const hint = document.createElement('p');
                                hint.className = renderer === 'workbench' ? 'lss-voicemap-hint' : 'tts_voicemap_hint';
                                hint.textContent = translate('Assign a voice to each name. Names the AI discovers while attributing quoted dialogue are added here automatically.');
                                host.append(hint);
                                return { destroy: () => hint.remove() };
                            },
                        },
                        {
                            type: 'button',
                            label: T('Manage voices'),
                            run: () => deps.onManageVoices(),
                        },
                    ],
                },
                {
                    id: 'narration',
                    title: T('What gets narrated'),
                    collapsed: true,
                    fields: [
                        { key: 'periodic_auto_generation', type: 'toggle', label: T('Narrate by paragraphs (when streaming)'), help: T('Requires auto generation to be enabled.') },
                        { key: 'narrate_by_paragraphs', type: 'toggle', label: T('Narrate by paragraphs (when not streaming)') },
                        { key: 'narrate_quoted_only', type: 'toggle', label: T('Only narrate quotes') },
                        { key: 'narrate_dialogues_only', type: 'toggle', label: T('Ignore text, even quotes, inside asterisk') },
                        { key: 'narrate_translated_only', type: 'toggle', label: T('Narrate only the translated text') },
                        { key: 'skip_codeblocks', type: 'toggle', label: T('Skip codeblocks') },
                        { key: 'skip_tags', type: 'toggle', label: T('Skip tagged blocks') },
                        { key: 'pass_asterisks', type: 'toggle', label: T('Pass Asterisks to TTS Engine') },
                        {
                            key: 'multi_voice_enabled',
                            type: 'toggle',
                            label: T('Different voices for quotes and text inside asterisks'),
                            help: T('Works best when: Pass Asterisks to TTS Engine is enabled, and both Only narrate quotes and Ignore *text, even \'quotes\', inside asterisks* are disabled.'),
                        },
                        { key: 'apply_regex', type: 'toggle', label: T('Apply regex filter') },
                        {
                            key: 'regex_pattern',
                            type: 'text',
                            label: T('Regex Pattern'),
                            placeholder: '/[^a-zA-Z0-9\\s.,!?;:\'"()]+/g',
                            visibleWhen: s => Boolean(s.apply_regex),
                            validateInput: (raw) => {
                                const pattern = String(raw ?? '');
                                return pattern && !regexFromString(pattern) ? translate('Invalid regex pattern.') : '';
                            },
                            describe: s => (regexInvalid(s) ? translate('Invalid regex pattern.') : ''),
                            describeTone: s => (regexInvalid(s) ? 'error' : ''),
                        },
                    ],
                },
                {
                    id: 'npc',
                    title: T('NPC dialogue attribution'),
                    collapsed: true,
                    help: npcSummary,
                    fields: [
                        behaviorSummaryField({
                            id: 'tts-npc-attribution',
                            ariaLabel: () => translate('TTS NPC dialogue attribution behavior summary'),
                            fieldMap: NPC_SUMMARY_FIELD_MAP,
                            buildModel: buildNpcSummaryModel,
                        }),
                        { key: 'npcAttributionEnabled', type: 'toggle', label: T('NPC dialogue attribution'), help: T('Attribute quoted dialogue to specific speakers with an AI pass, so each line plays with its own voice') },
                        { key: 'npcAttributionApiPresetName', type: 'connection-profile', label: T('Attribution API connection'), emptyLabel: T('Follow Background Helper API') },
                        { key: 'npcAttributionPresetName', type: 'preset-ref', label: T('Attribution completion preset'), builtin: 'plugin-only' },
                        {
                            type: 'button',
                            label: T('View built-in plugin-only'),
                            run: () => openBuiltinPresetViewer(BUILTIN_PRESET_REFS.pluginOnly, {
                                deriveMode: 'jailbreak-only',
                                context: getContext(),
                                onCopied: (savedName) => store.set('npcAttributionPresetName', savedName),
                            }),
                        },
                        {
                            type: 'button',
                            label: T('Derive from an existing preset'),
                            visibleWhen: hasWorkbench,
                            run: () => openPresetDerivation('jailbreak-only', {
                                referencePreset: BUILTIN_PRESET_REFS.pluginOnly,
                                workbench: getWorkbenchApi(getContext()),
                            }),
                        },
                        { key: 'npcAttributionRetryMax', type: 'number', label: T('Attribution retry count'), min: 0 },
                    ],
                },
            ],
            hooks: {
                aiSlots: [{
                    id: 'ttsAttribution',
                    label: () => translate('Text-to-speech · Dialogue attribution'),
                    note: () => translate('Works out who speaks each quoted line'),
                    connection: { key: 'npcAttributionApiPresetName', kind: 'chat' },
                    preset: { key: 'npcAttributionPresetName' },
                }],
                askSnapshot: () => {
                    const s = getSettings();
                    return { enabled: Boolean(s.enabled), provider: String(s.currentProvider || ''), npcAttributionEnabled: Boolean(s.npcAttributionEnabled) };
                },
            },
        };
    }

    return {
        store,
        /** Mounts the settings (Workbench registration or native drawer). */
        mount(host = '#tts_container') {
            mounted?.destroy?.();
            mounted = mountExtensionSettings(buildDef(), { host, id: BLOCK_ID });
            return mounted;
        },
        /** Live provider status for the title row (failures) and the provider row. */
        setStatus(text, ok) {
            statusText = String(text ?? '');
            statusOk = Boolean(ok);
            emitter.emit();
        },
        refresh: () => emitter.emit(),
    };
}
