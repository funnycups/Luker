// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

import {
    BUILTIN_PRESET_IDS,
    copyBuiltinPresetToLibrary,
    ensureBuiltinPresetLoaded,
    getBuiltinPresetMeta,
} from '../lib/builtin-presets.js';
import { escapeHtml } from '../lib/html-escape.js';
import { resolvePublicAssetUrl } from '../lib/asset-url.js';
import { loadPrefs } from './prefs.js';
import { h } from './util.js';
import { getWorkbenchApi } from './workbench-api.js';

const TOKENS_CSS_ID = 'luker-lens-shared-tokens-css';
const VIEWER_CSS_ID = 'luker-lens-shared-builtin-preset-viewer-css';

const DEFAULT_PROMPT_ORDER_CHARACTER_ID = 100001;
const FALLBACK_PROMPT_ORDER_CHARACTER_ID = 100000;
const EXCLUDED_SAMPLING_KEYS = new Set(['prompts', 'prompt_order', 'name', 'extensions']);
const SUMMARY_SAMPLING_KEYS = [
    'temperature',
    'top_p',
    'openai_max_tokens',
    'stream_openai',
    'function_calling',
];

const defaultContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

function createTranslator(translateFn) {
    const fn = typeof translateFn === 'function'
        ? translateFn
        : (key) => defaultContext()?.translate?.(key) ?? String(key ?? '');
    const i18n = (key) => String(fn(key) ?? key);
    const i18nFormat = (key, ...values) => i18n(key).replace(/\$\{(\d+)\}/g, (_, idx) => String(values[Number(idx)] ?? ''));
    return { i18n, i18nFormat };
}

function resolveViewerTheme(win = globalThis.window) {
    const prefs = loadPrefs();
    if (prefs.theme === 'light' || prefs.theme === 'dark') {
        return prefs.theme;
    }
    const rootDataset = win?.document?.documentElement?.dataset ?? globalThis.document?.documentElement?.dataset;
    const docTheme = rootDataset?.theme;
    if (docTheme === 'light' || docTheme === 'dark') {
        return docTheme;
    }
    const rootLum = String(rootDataset?.themeLuminance || '').trim().toLowerCase();
    if (rootLum === 'light' || rootLum === 'dark') {
        return rootLum;
    }
    const matchMedia = win?.matchMedia ?? globalThis.matchMedia;
    return matchMedia?.('(prefers-color-scheme: light)')?.matches ? 'light' : 'dark';
}

/**
 * Lazy-load lens-shared tokens and read-only preset viewer styles once per document.
 * @param {Document} [doc]
 * @returns {HTMLLinkElement[]}
 */
export function ensureBuiltinPresetViewerStyles(doc = globalThis.document) {
    const links = [];
    if (!doc?.head) return links;

    let tokensLink = doc.getElementById(TOKENS_CSS_ID) || doc.querySelector('link[href*="lens-shared/tokens.css"]');
    if (!tokensLink) {
        tokensLink = doc.createElement('link');
        tokensLink.id = TOKENS_CSS_ID;
        tokensLink.rel = 'stylesheet';
        tokensLink.href = resolvePublicAssetUrl('scripts/lens-shared/tokens.css');
        doc.head.appendChild(tokensLink);
    }
    links.push(/** @type {HTMLLinkElement} */ (tokensLink));

    let viewerLink = doc.getElementById(VIEWER_CSS_ID) || doc.querySelector('link[href*="lens-shared/builtin-preset-viewer.css"]');
    if (!viewerLink) {
        viewerLink = doc.createElement('link');
        viewerLink.id = VIEWER_CSS_ID;
        viewerLink.rel = 'stylesheet';
        viewerLink.href = resolvePublicAssetUrl('scripts/lens-shared/builtin-preset-viewer.css');
        doc.head.appendChild(viewerLink);
    }
    links.push(/** @type {HTMLLinkElement} */ (viewerLink));

    return links;
}

function formatSamplingValue(value) {
    if (value === null) return 'null';
    if (typeof value === 'string') {
        if (value.length === 0) return '(empty)';
        if (value.trim().length === 0) return JSON.stringify(value);
        return value;
    }
    if (typeof value === 'object') {
        return JSON.stringify(value);
    }
    return String(value);
}

function normalizePromptEntry(prompt, fallbackIdentifier = '') {
    const identifier = String(prompt?.identifier || fallbackIdentifier).trim();
    const marker = Boolean(prompt?.marker);
    const rawRole = String(prompt?.role || '').trim();
    const role = marker ? (rawRole || 'marker') : (rawRole || 'system');
    return {
        identifier,
        name: String(prompt?.name || identifier),
        role,
        marker,
        content: String(prompt?.content ?? ''),
    };
}

function resolveActiveOrderGroup(promptOrder) {
    if (!Array.isArray(promptOrder) || promptOrder.length === 0) return null;
    return promptOrder.find(group => Number(group?.character_id) === DEFAULT_PROMPT_ORDER_CHARACTER_ID)
        || promptOrder.find(group => Number(group?.character_id) === FALLBACK_PROMPT_ORDER_CHARACTER_ID)
        || promptOrder[0];
}

/**
 * Extract normalized sampling parameters and prompt entries in active send order
 * from a preset JSON document without truncating any values or prompt text.
 *
 * @param {object} presetDoc
 * @returns {{
 *   samplingSummary: Array<[string, string]>,
 *   samplingAll: Array<[string, string]>,
 *   enabledEntries: Array<{ identifier: string, name: string, role: string, marker: boolean, content: string }>,
 *   disabledEntries: Array<{ identifier: string, name: string, role: string, marker: boolean, content: string }>,
 * }}
 */
export function extractPresetViewerModel(presetDoc) {
    const doc = presetDoc && typeof presetDoc === 'object' ? presetDoc : {};
    const prompts = Array.isArray(doc.prompts) ? doc.prompts : [];
    const byId = new Map();
    for (const prompt of prompts) {
        const id = String(prompt?.identifier || '').trim();
        if (id) byId.set(id, prompt);
    }

    const activeGroup = resolveActiveOrderGroup(doc.prompt_order);
    const enabledEntries = [];
    const disabledEntries = [];
    const seenIds = new Set();

    for (const slot of Array.isArray(activeGroup?.order) ? activeGroup.order : []) {
        const identifier = String(slot?.identifier || '').trim();
        if (!identifier || seenIds.has(identifier)) continue;
        const prompt = byId.get(identifier);
        if (!prompt) continue;
        seenIds.add(identifier);
        const entry = normalizePromptEntry(prompt, identifier);
        if (slot.enabled) {
            enabledEntries.push(entry);
        } else {
            disabledEntries.push(entry);
        }
    }

    for (const prompt of prompts) {
        const identifier = String(prompt?.identifier || '').trim();
        if (!identifier || seenIds.has(identifier)) continue;
        seenIds.add(identifier);
        disabledEntries.push(normalizePromptEntry(prompt, identifier));
    }

    const samplingSummary = [];
    for (const key of SUMMARY_SAMPLING_KEYS) {
        if (Object.hasOwn(doc, key) && doc[key] !== undefined) {
            samplingSummary.push([key, formatSamplingValue(doc[key])]);
        }
    }

    const samplingAll = [];
    for (const [key, value] of Object.entries(doc)) {
        if (EXCLUDED_SAMPLING_KEYS.has(key) || value === undefined) continue;
        samplingAll.push([key, formatSamplingValue(value)]);
    }

    return {
        samplingSummary,
        samplingAll,
        enabledEntries,
        disabledEntries,
    };
}

/**
 * Suggest a collision-free preset copy name for the user library.
 *
 * @param {string} defaultCopyName
 * @param {string[]} [existingNames]
 * @param {Function | null} [translate]
 * @returns {string}
 */
export function suggestCopyName(defaultCopyName, existingNames = [], translate = null) {
    const base = String(defaultCopyName || '').trim() || 'preset';
    const { i18nFormat } = createTranslator(translate);
    const existing = new Set(
        (Array.isArray(existingNames) ? existingNames : [])
            .map(name => String(name || '').trim().toLowerCase())
            .filter(Boolean),
    );
    if (!existing.has(base.toLowerCase())) {
        return base;
    }
    const firstCandidate = i18nFormat('${0} (custom)', base);
    if (!existing.has(firstCandidate.toLowerCase())) {
        return firstCandidate;
    }
    let index = 2;
    while (true) {
        const candidate = i18nFormat('${0} (custom ${1})', base, index);
        if (!existing.has(candidate.toLowerCase())) {
            return candidate;
        }
        index += 1;
    }
}

function markerSlotLabel(identifier, i18n) {
    switch (identifier) {
        case 'chatHistory':
            return i18n('Runtime slot: chat messages or task conversation history');
        case 'worldInfoBefore':
            return i18n('Runtime slot: world info entries injected before definitions');
        case 'worldInfoAfter':
            return i18n('Runtime slot: world info entries injected after definitions');
        case 'charDescription':
            return i18n('Runtime slot: active character description');
        case 'charPersonality':
            return i18n('Runtime slot: active character personality');
        case 'scenario':
            return i18n('Runtime slot: active scenario');
        case 'personaDescription':
            return i18n('Runtime slot: active user persona description');
        case 'dialogueExamples':
            return i18n('Runtime slot: character example dialogue');
        default:
            return i18n('Runtime placeholder slot');
    }
}

function renderEntryItem(entry, index, i18n) {
    const roleClass = entry.marker
        ? 'is-marker'
        : (entry.role === 'user' ? 'is-user' : (entry.role === 'assistant' ? 'is-assistant' : 'is-system'));

    let bodyNode;
    if (entry.marker) {
        const slotText = markerSlotLabel(entry.identifier, i18n);
        bodyNode = entry.content
            ? [h('div', { class: 'lw-bpv-marker-note', text: slotText }), h('pre', { class: 'lw-bpv-pre', text: entry.content })]
            : h('div', { class: 'lw-bpv-marker-note', text: slotText });
    } else if (entry.content === '') {
        bodyNode = h('div', { class: 'lw-bpv-empty', text: i18n('(empty)') });
    } else {
        bodyNode = h('pre', { class: 'lw-bpv-pre', text: entry.content });
    }

    return h('li', { class: `lw-bpv-entry${entry.marker ? ' is-marker' : ''}` },
        h('div', { class: 'lw-bpv-entry-head' },
            h('span', { class: 'lw-bpv-index', text: `#${index + 1}` }),
            h('span', { class: `lw-bpv-role ${roleClass}`, text: entry.role }),
            h('strong', { class: 'lw-bpv-entry-name', text: entry.name }),
            entry.identifier !== entry.name ? h('code', { class: 'lw-bpv-entry-id', text: entry.identifier }) : null),
        bodyNode);
}

function buildViewerContent(meta, model, { i18n, i18nFormat }) {
    const titleText = meta.id === BUILTIN_PRESET_IDS.agentDirector
        ? i18n('Built-in preset: agent-director (read-only)')
        : i18n('Built-in preset: plugin-only (read-only)');
    const descriptionText = meta.id === BUILTIN_PRESET_IDS.agentDirector
        ? i18n('Preset tailored for Orchestrator Director mode with full narrative permission.')
        : i18n('Minimal assistant preset with neutral framing and no roleplay persona.');

    const samplingDetails = h('details', { class: 'lw-bpv-details' },
        h('summary', { class: 'lw-bpv-summary' },
            h('span', { class: 'lw-bpv-summary-title', text: i18n('Sampling & generation parameters') }),
            h('span', { class: 'lw-bpv-chips' },
                model.samplingSummary.map(([k, v]) => h('span', { class: 'lw-bpv-chip', text: `${k}: ${v}` })))),
        h('dl', { class: 'lw-bpv-kv-grid' },
            model.samplingAll.map(([k, v]) => h('div', { class: 'lw-bpv-kv-item' },
                h('dt', { class: 'lw-bpv-kv-key', text: k }),
                h('dd', { class: 'lw-bpv-kv-val', text: v })))));

    const enabledSection = h('section', { class: 'lw-bpv-section' },
        h('div', { class: 'lw-bpv-sec-head' },
            h('h4', { class: 'lw-bpv-sec-title', text: i18n('Prompt order') }),
            h('span', { class: 'lw-bpv-count', text: String(model.enabledEntries.length) })),
        h('ol', { class: 'lw-bpv-entry-list' },
            model.enabledEntries.map((entry, idx) => renderEntryItem(entry, idx, i18n))));

    const disabledDetails = model.disabledEntries.length > 0
        ? h('details', { class: 'lw-bpv-details' },
            h('summary', { class: 'lw-bpv-summary' },
                h('span', { class: 'lw-bpv-summary-title', text: i18nFormat('Disabled slots (${0})', model.disabledEntries.length) })),
            h('ol', { class: 'lw-bpv-entry-list' },
                model.disabledEntries.map((entry, idx) => renderEntryItem(entry, idx, i18n))))
        : null;

    return h('div', {
        class: 'lw-surface lw-bpv',
        dataset: { theme: resolveViewerTheme() },
    },
    h('header', { class: 'lw-bpv-header' },
        h('h3', { class: 'lw-bpv-title', text: titleText }),
        h('p', { class: 'lw-bpv-desc', text: descriptionText }),
        h('p', { class: 'lw-bpv-note', text: i18n('Read-only preset managed by Luker. Selecting it in a plugin never changes your active main preset.') })),
    samplingDetails,
    enabledSection,
    disabledDetails);
}

/**
 * Open the read-only built-in preset viewer modal with full prompt entries,
 * collapsed sampling/disabled details, Workbench reference jump, and copy-to-library.
 *
 * @param {string} refOrId
 * @param {{
 *   deriveMode?: string,
 *   onCopied?: (name: string) => void | Promise<void>,
 *   context?: object,
 *   workbench?: object,
 *   fetchImpl?: Function,
 *   translate?: Function,
 * }} [opts]
 * @returns {Promise<void>}
 */
export async function openBuiltinPresetViewer(refOrId, opts = {}) {
    const meta = getBuiltinPresetMeta(refOrId);
    if (!meta) {
        throw new Error(`Unknown built-in preset: "${String(refOrId ?? '')}"`);
    }

    const context = opts?.context ?? defaultContext();
    // an explicitly passed Workbench API wins; otherwise the one the context publishes
    const workbench = opts?.workbench ?? getWorkbenchApi(context);
    const fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
    const translate = opts?.translate ?? context?.translate ?? null;
    const deriveMode = String(opts?.deriveMode || '').trim() || meta.defaultDeriveMode;
    const onCopied = typeof opts?.onCopied === 'function' ? opts.onCopied : null;
    const { i18n, i18nFormat } = createTranslator(translate);

    const presetDoc = await ensureBuiltinPresetLoaded(meta.ref, { fetchImpl });
    const model = extractPresetViewerModel(presetDoc);
    const fallbackCtx = defaultContext();
    const liveCtx = context ?? fallbackCtx;
    const Popup = opts?.Popup ?? liveCtx?.Popup ?? fallbackCtx?.Popup;
    const POPUP_TYPE = opts?.POPUP_TYPE ?? liveCtx?.POPUP_TYPE ?? fallbackCtx?.POPUP_TYPE;
    const POPUP_RESULT = opts?.POPUP_RESULT ?? liveCtx?.POPUP_RESULT ?? fallbackCtx?.POPUP_RESULT;
    if (typeof Popup !== 'function' || !POPUP_TYPE || !POPUP_RESULT) {
        throw new Error('Popup API is unavailable on Luker context.');
    }
    ensureBuiltinPresetViewerStyles(globalThis.document);

    const contentEl = buildViewerContent(meta, model, { i18n, i18nFormat });
    let copying = false;
    let pendingActionError = null;
    const hasWorkbench = typeof workbench?.open === 'function';

    const viewerPopup = new Popup(contentEl, POPUP_TYPE.TEXT, '', {
        large: true,
        wide: true,
        leftAlign: true,
        allowVerticalScrolling: true,
        okButton: i18n('Close'),
        cancelButton: false,
        defaultResult: POPUP_RESULT.AFFIRMATIVE,
        customButtons: [
            ...(hasWorkbench
                ? [{
                    text: i18n('Open as reference in Preset Workbench'),
                    result: POPUP_RESULT.CUSTOM1,
                }]
                : []),
            {
                text: i18n('Copy to my presets (editable)'),
                action: async () => {
                    if (copying) return;
                    copying = true;
                    try {
                        const manager = context?.getPresetManager?.('openai');
                        if (!manager || typeof manager.savePreset !== 'function') {
                            throw new Error(i18n('Preset manager unavailable'));
                        }
                        const existingNames = typeof manager.getAllPresets === 'function' ? manager.getAllPresets() : [];
                        const suggested = suggestCopyName(meta.defaultCopyName, existingNames, translate);
                        const chosen = await Popup.show.input(
                            i18n('Copy built-in preset'),
                            i18n('Enter a name for your editable copy. Your active main preset will not change.'),
                            suggested,
                            {
                                okButton: i18n('Copy'),
                                cancelButton: i18n('Cancel'),
                            },
                        );
                        if (chosen === null) return;
                        const cleanName = String(chosen).trim();
                        if (!cleanName) {
                            if (typeof globalThis.toastr?.warning === 'function') {
                                globalThis.toastr.warning(i18n('Preset name cannot be empty.'));
                            }
                            return;
                        }
                        const res = await copyBuiltinPresetToLibrary(meta.ref, cleanName, {
                            context,
                            fetchImpl,
                            confirmOverwrite: async (existingName) => {
                                const answer = await Popup.show.confirm(
                                    i18n('Overwrite existing preset?'),
                                    i18nFormat(
                                        'A preset named "${0}" already exists. Overwriting it will replace its current settings.',
                                        escapeHtml(existingName),
                                    ),
                                    {
                                        okButton: i18n('Overwrite'),
                                        cancelButton: i18n('Cancel'),
                                    },
                                );
                                return answer === POPUP_RESULT.AFFIRMATIVE;
                            },
                        });
                        if (!res?.saved) return;
                        await onCopied?.(res.name);
                        if (typeof globalThis.toastr?.success === 'function') {
                            globalThis.toastr.success(i18nFormat('Copied built-in preset to "${0}".', res.name));
                        }
                        await viewerPopup.complete(POPUP_RESULT.CUSTOM2);
                    } catch (err) {
                        const message = String(err?.message || err);
                        if (typeof globalThis.toastr?.error === 'function') {
                            globalThis.toastr.error(message);
                        } else {
                            pendingActionError = err;
                            await viewerPopup.complete(POPUP_RESULT.CANCELLED);
                        }
                        console.error('[builtin-preset-viewer] copy failed:', err);
                    } finally {
                        copying = false;
                    }
                },
            },
        ],
    });

    const result = await viewerPopup.show();
    if (pendingActionError) {
        throw pendingActionError;
    }
    if (result === POPUP_RESULT.CUSTOM1) {
        const { openPresetDerivation } = await import('./preset-examples.js');
        await openPresetDerivation(deriveMode, {
            referencePreset: meta.ref,
            workbench,
        });
    }
}
