// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 工作台「API 设置与功能预设」页（奶人版 & 高级版共用）：
//   1. 快速指派（主聊天 API + 统一后台打杂 API + 拒答覆写预设 + 可选「分开设置各功能后台模型（含记忆图嵌入 / 重排）」）
//   2. 已有 API 列表（对话 / 向量嵌入 / 重排三类清晰区分）+ 内嵌「+ 添加新 API」表单（支持一键「拉取模型」与快选）
//   3. 功能预设：把 Luker 内置预设导入到预设库（见 ./feature-presets.js）
//   4. 7 大功能 API 选型与 Token 消耗大白话指南

import { i18n, i18nFormat } from '../i18n.js';
import { h, put, clear } from '../../lens-shared/util.js';
import { switchControl } from '../../lens-shared/ui.js';
import { icon } from '../icons.js';
import { button, helpButton, link, pillTag, select, segmented, simpleNavBar } from '../ui/components.js';
import { BUILTIN_PRESET_REFS, isBuiltinPresetRef } from '../../lib/builtin-presets.js';
import { createFeaturePresetsSection } from './feature-presets.js';

const MODE_OPTIONS = Object.freeze([
    { value: 'cc', label: () => i18n('Chat model') },
    { value: 'embed', label: () => i18n('Embedding (Memory)') },
    { value: 'rerank', label: () => i18n('Rerank (Memory)') },
]);

const PROVIDERS_BY_MODE = Object.freeze({
    cc: Object.freeze([
        { value: 'custom', label: () => i18n('OpenAI-compatible / Relay'), requiresUrl: true, showUrlDirect: true, defaultModel: '' },
        { value: 'openai', label: () => i18n('OpenAI Official'), requiresUrl: false, showUrlDirect: false, defaultModel: '' },
        { value: 'claude', label: () => i18n('Claude (Anthropic)'), requiresUrl: false, showUrlDirect: false, defaultModel: '' },
        { value: 'makersuite', label: () => i18n('Google Gemini'), requiresUrl: false, showUrlDirect: false, defaultModel: '' },
        { value: 'deepseek', label: () => i18n('DeepSeek'), requiresUrl: false, showUrlDirect: false, defaultModel: '' },
        { value: 'openrouter', label: () => i18n('OpenRouter'), requiresUrl: false, showUrlDirect: false, defaultModel: '' },
    ]),
    embed: Object.freeze([
        { value: 'openai', label: () => i18n('OpenAI / OpenAI-compatible'), requiresUrl: false, showUrlDirect: true, defaultModel: 'text-embedding-3-small' },
        { value: 'siliconflow', label: () => i18n('SiliconFlow'), requiresUrl: false, showUrlDirect: false, defaultModel: 'Qwen/Qwen3-Embedding-0.6B' },
        { value: 'jina', label: () => 'Jina AI', requiresUrl: false, showUrlDirect: false, defaultModel: 'jina-embeddings-v3' },
        { value: 'cohere', label: () => 'Cohere', requiresUrl: false, showUrlDirect: false, defaultModel: 'embed-multilingual-v3.0' },
        { value: 'openrouter', label: () => i18n('OpenRouter'), requiresUrl: false, showUrlDirect: false, defaultModel: 'openai/text-embedding-3-large' },
        { value: 'palm', label: () => i18n('Google Gemini Embedding'), requiresUrl: false, showUrlDirect: false, defaultModel: 'text-embedding-005' },
        { value: 'ollama', label: () => i18n('Local Ollama'), requiresUrl: true, showUrlDirect: true, hideKey: true, defaultModel: 'mxbai-embed-large' },
        { value: 'transformers', label: () => i18n('Built-in local (no key)'), requiresUrl: false, showUrlDirect: false, hideKey: true, hideFetch: true, defaultModel: '' },
    ]),
    rerank: Object.freeze([
        { value: 'custom', label: () => i18n('OpenAI-compatible / Relay'), requiresUrl: true, showUrlDirect: true, defaultModel: 'BAAI/bge-reranker-v2-m3' },
        { value: 'jina', label: () => 'Jina AI', requiresUrl: false, showUrlDirect: false, defaultModel: 'jina-reranker-v2-base-multilingual' },
        { value: 'cohere', label: () => 'Cohere', requiresUrl: false, showUrlDirect: false, defaultModel: 'rerank-v3.5' },
    ]),
});

const EXTRA_PROVIDER_LABELS = Object.freeze({
    anthropic: () => i18n('Claude (Anthropic)'),
    google: () => i18n('Google Gemini'),
    palm: () => i18n('Google Gemini Embedding'),
    vertexai: () => 'Google Vertex AI',
    xai: () => 'xAI (Grok)',
    mistralai: () => 'Mistral AI',
    mistral: () => 'Mistral AI',
    cohere: () => 'Cohere',
    jina: () => 'Jina AI',
    groq: () => 'Groq',
    perplexity: () => 'Perplexity',
    zai: () => 'Z.AI',
    siliconflow: () => i18n('SiliconFlow'),
    moonshot: () => 'Moonshot',
    ollama: () => i18n('Local Ollama'),
    transformers: () => i18n('Built-in local (no key)'),
    togetherai: () => 'Together AI',
    nomicai: () => 'NomicAI',
    workers_ai: () => 'Cloudflare Workers AI',
});

const ASSIGN_CHOICES_BY_MODE = Object.freeze({
    cc: Object.freeze([
        { value: 'main', label: () => i18n('Set as Main Chat API') },
        { value: 'auxiliary', label: () => i18n('Set as Background Helper API') },
        { value: 'both', label: () => i18n('Use for both Main & Background') },
        { value: 'none', label: () => i18n('Save only for later') },
    ]),
    embed: Object.freeze([
        { value: 'memory_embed', label: () => i18n('Set as Memory Graph Embedding') },
        { value: 'none', label: () => i18n('Save only for later') },
    ]),
    rerank: Object.freeze([
        { value: 'memory_rerank', label: () => i18n('Set as Memory Graph Rerank') },
        { value: 'none', label: () => i18n('Save only for later') },
    ]),
});

const SPLIT_SLOTS = Object.freeze([
    {
        slot: 'memoryExtract',
        kind: 'cc',
        label: () => i18n('Memory Graph · Auto organize (extract)'),
        note: () => i18n('Silently summarizes characters and plot every few turns'),
    },
    {
        slot: 'memoryRecall',
        kind: 'cc',
        label: () => i18n('Memory Graph · Smart recall'),
        note: () => i18n('Selects relevant past memories based on current plot'),
    },
    {
        slot: 'memoryEmbedding',
        kind: 'embed',
        label: () => i18n('Memory Graph · Vector Embedding'),
        note: () => i18n('Used when Memory Graph switches to vector retrieval'),
    },
    {
        slot: 'memoryRerank',
        kind: 'rerank',
        label: () => i18n('Memory Graph · Rerank model'),
        note: () => i18n('Refines vector retrieval ranking (optional)'),
    },
    {
        slot: 'orchSubagent',
        kind: 'cc',
        label: () => i18n('Orchestration · Sub-assistant model'),
        note: () => i18n('Background scouts, reviewers, and notetakers in Director or Light Guide'),
    },
    {
        slot: 'searchAgent',
        kind: 'cc',
        label: () => i18n('Web Search · Background organizer'),
        note: () => i18n('Organizes fetched web snippets or runs pre-request fact-checking'),
    },
    {
        slot: 'workbenchAi',
        kind: 'cc',
        label: () => i18n('Workbench · AI Edit & Q&A model'),
        note: () => i18n('Default model for Advanced AI card/preset editing and Q&A diagnostics'),
    },
]);

const GUIDE_CARDS = Object.freeze([
    {
        id: 'main-chat',
        iconName: 'ask',
        tone: 'preset',
        title: () => i18n('Main chat story writing'),
        tags: () => [
            { text: i18n('High intelligence'), kind: 'accent' },
            { text: i18n('Prose quality first'), kind: 'ok' },
            { text: i18n('Moderate cost'), kind: '' },
        ],
        desc: () => i18n('Determines prose style, character fidelity, and plot depth. Pick your strongest flagship model (such as Claude, Gemini Pro, or DeepSeek).'),
    },
    {
        id: 'memory',
        iconName: 'memory',
        tone: 'memory',
        title: () => i18n('Memory Graph (auto organize & recall)'),
        tags: () => [
            { text: i18n('Fast speed'), kind: 'ok' },
            { text: i18n('Budget first'), kind: 'ok' },
            { text: i18n('Light cost'), kind: '' },
        ],
        desc: () => i18n('Silently summarizes characters and plot every 2-3 turns in the background. It does not need top prose, so a fast, cheap, obedient model (such as Flash or Mini) works best without slowing chat.'),
    },
    {
        id: 'memory-vector',
        iconName: 'lens',
        tone: 'memory',
        title: () => i18n('Memory Graph Vector Embedding & Rerank'),
        tags: () => [
            { text: i18n('Dedicated lightweight model'), kind: 'accent' },
            { text: i18n('Cheap & fast'), kind: 'ok' },
            { text: i18n('Optional on demand'), kind: 'ok' },
        ],
        desc: () => i18n('Only needed when enabling vector semantic search in long stories. Dedicated embedding and rerank endpoints are tiny, fast, and inexpensive. Regular chats work fine without them.'),
    },
    {
        id: 'search',
        iconName: 'globe',
        tone: 'other',
        title: () => i18n('Web Search (on-demand lookup)'),
        tags: () => [
            { text: i18n('Needs Function Calling'), kind: 'accent' },
            { text: i18n('Pay on demand'), kind: 'ok' },
        ],
        desc: () => i18n('Only triggers when the AI decides to look something up online. Fetched page snippets enter context and add a small amount of usage. Advanced pre-request lookup uses the fast background model.'),
    },
    {
        id: 'orch',
        iconName: 'orch',
        tone: 'orch',
        highlight: true,
        title: () => i18n('Orchestration Boost (Light Guide / Full Director)'),
        tags: () => [
            { text: i18n('Heavy Token usage'), kind: 'danger' },
            { text: i18n('Fast + smart dual models'), kind: 'warn' },
            { text: i18n('Longer wait'), kind: 'warn' },
        ],
        desc: () => i18n('Important note: Full Director dispatches multiple background assistants in parallel to scout, review, and take notes on every message, sending multiple requests per turn with noticeably higher Token usage than normal chat. Always assign a fast, cheap, high-concurrency model to Background Helper API and save your expensive flagship model for main story writing.'),
    },
    {
        id: 'sd',
        iconName: 'image',
        tone: 'sd',
        title: () => i18n('Drawing Studio (prompt writing)'),
        tags: () => [
            { text: i18n('Fast speed'), kind: 'ok' },
            { text: i18n('Very low cost'), kind: 'ok' },
        ],
        desc: () => i18n('Only converts story scenes into drawing prompts, so a cheap fast model is plenty. Actual image rendering is billed separately by your image service.'),
    },
    {
        id: 'workbench-ai',
        iconName: 'spark',
        tone: 'card',
        title: () => i18n('Workbench AI Edit & Q&A (Advanced)'),
        tags: () => [
            { text: i18n('Clear logic'), kind: 'accent' },
            { text: i18n('Pay on demand'), kind: 'ok' },
        ],
        desc: () => i18n('Only runs when you actively ask AI to edit character cards, presets, or diagnose issues. Zero extra cost during regular chat.'),
    },
]);

function providersForMode(mode) {
    return PROVIDERS_BY_MODE[mode] || PROVIDERS_BY_MODE.cc;
}

function defaultProviderForMode(mode) {
    return providersForMode(mode)[0]?.value || 'custom';
}

function defaultAssignForMode(mode, hasChatProfiles) {
    if (mode === 'embed') return 'memory_embed';
    if (mode === 'rerank') return 'memory_rerank';
    return hasChatProfiles ? 'auxiliary' : 'main';
}

function formatModeBadge(mode) {
    if (mode === 'embed') return i18n('Embedding badge');
    if (mode === 'rerank') return i18n('Rerank badge');
    return i18n('Chat badge');
}

function formatProviderLabel(api, mode = 'cc') {
    const key = String(api || '').trim().toLowerCase();
    const list = providersForMode(mode);
    const matched = list.find(p => p.value === key)
        || PROVIDERS_BY_MODE.cc.find(p => p.value === key);
    if (matched) return matched.label();
    if (EXTRA_PROVIDER_LABELS[key]) return EXTRA_PROVIDER_LABELS[key]();
    return key ? key : i18n('Other API');
}

function formatHostPreview(rawUrl) {
    const str = String(rawUrl || '').trim();
    if (!str) return '';
    try {
        const parsed = new URL(str);
        return parsed.host || str;
    } catch {
        return str.length > 40 ? `${str.slice(0, 38)}…` : str;
    }
}

function profileOptionLabel(p) {
    const name = String(p?.name || '').trim() || i18n('Unnamed API');
    const model = String(p?.model || '').trim();
    return model ? i18nFormat('${0} (${1})', name, model) : name;
}

/**
 * @param {object} app
 * @param {{ embed?: '' | 'main' | 'aux' }} [options] 设置向导内嵌：'main' 只显示主聊天指派与连接列表 / 新增表单，'aux' 只显示后台模型指派。
 */
export function createApiSettingsPage(app, { embed = '', featurePresets = {} } = {}) {
    const embedMode = embed === 'main' || embed === 'aux' ? embed : '';
    const el = h('div', { class: `wb-page wb-api-page ${embedMode ? `is-embed is-embed-${embedMode}` : ''}`.trim() });
    const topNavHost = h('div', { class: 'wb-api-topnav-slot' });
    const assignHost = h('section', { class: 'wb-api-sec', dataset: { apiSection: 'assign' } });
    const listSec = h('section', { class: 'wb-api-sec', dataset: { apiSection: 'profiles' } });
    const listHeadHost = h('div', { class: 'wb-api-sec-head' });
    const formHost = h('div', { class: 'wb-api-form-slot' });
    const cardsHost = h('div', { class: 'wb-api-cards-slot' });
    const guideHost = h('section', { class: 'wb-api-sec', dataset: { apiSection: 'guide' } });
    const presetsSec = embedMode ? null : createFeaturePresetsSection(app, {
        ...featurePresets,
        onImported: (name) => {
            featurePresets?.onImported?.(name);
            void refreshChoices();
        },
    });

    put(listSec, listHeadHost, formHost, cardsHost);
    if (embedMode === 'main') {
        put(el, assignHost, listSec);
    } else if (embedMode === 'aux') {
        put(el, assignHost);
    } else {
        put(el, topNavHost, assignHost, listSec, presetsSec.el, guideHost);
    }

    let choices = null;
    let choicesVersion = 0;
    let fetchVersion = 0;
    let onEmbedChange = null;
    let formOpen = false;
    let submitting = false;
    let fetchingModels = false;
    let fetchedModels = null;
    let fetchError = '';
    let modelFilter = '';
    let busyActionId = '';
    let confirmDeleteId = '';
    let formError = '';
    let draft = {
        mode: 'cc',
        name: '',
        provider: 'custom',
        apiUrl: '',
        apiKey: '',
        model: '',
        assignTo: 'main',
    };

    function clearModelFetchState() {
        fetchVersion++;
        fetchingModels = false;
        fetchedModels = null;
        fetchError = '';
        modelFilter = '';
    }

    function resetDraft(hasChatProfiles, mode = 'cc') {
        const safeMode = mode === 'embed' || mode === 'rerank' ? mode : 'cc';
        draft = {
            mode: safeMode,
            name: '',
            provider: defaultProviderForMode(safeMode),
            apiUrl: '',
            apiKey: '',
            model: '',
            assignTo: defaultAssignForMode(safeMode, hasChatProfiles),
        };
        formError = '';
        clearModelFetchState();
    }

    function openAddFormWithMode(mode = 'cc') {
        const state = readState();
        resetDraft(state.profiles.length > 0, mode);
        formOpen = true;
        paintListHeader(state);
        paintForm();
        paintCards(state);
        globalThis.requestAnimationFrame?.(() => {
            formHost.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
        });
    }

    function readState() {
        const raw = app.getApiConnectionsState?.();
        return {
            available: Boolean(raw?.available),
            selectedProfileId: String(raw?.selectedProfileId || ''),
            auxiliaryProfile: String(raw?.auxiliaryProfile || ''),
            auxiliaryPreset: String(raw?.auxiliaryPreset || ''),
            profiles: Array.isArray(raw?.profiles) ? raw.profiles : [],
            embedProfiles: Array.isArray(raw?.embedProfiles) ? raw.embedProfiles : [],
            rerankProfiles: Array.isArray(raw?.rerankProfiles) ? raw.rerankProfiles : [],
        };
    }

    function readSplitState() {
        const raw = app.readSplitAuxiliaryModels?.();
        const overrides = raw?.overrides && typeof raw.overrides === 'object' ? raw.overrides : {};
        const presetOverrides = raw?.presetOverrides && typeof raw.presetOverrides === 'object' ? raw.presetOverrides : {};
        const overrideCount = Object.values(overrides).filter(Boolean).length;
        const presetOverrideCount = Object.values(presetOverrides).filter(Boolean).length;
        const totalCustomCount = overrideCount + presetOverrideCount;
        return {
            splitEnabled: Boolean(raw?.splitEnabled),
            hasAnyOverride: totalCustomCount > 0,
            overrideCount,
            presetOverrideCount,
            totalCustomCount,
            overrides,
            presetOverrides,
        };
    }

    function filterUserPresets(list, builtinId = BUILTIN_PRESET_REFS.pluginOnly) {
        if (!Array.isArray(list)) return [];
        const skip = new Set([BUILTIN_PRESET_REFS.pluginOnly, String(builtinId || '')].filter(Boolean));
        return list
            .map(name => String(name || '').trim())
            .filter(name => name && !skip.has(name) && !isBuiltinPresetRef(name));
    }

    function presetSignature(list) {
        return Array.isArray(list) ? list.join('\u0000') : '';
    }

    async function refreshChoices() {
        const ver = ++choicesVersion;
        const prevSig = presetSignature(filterUserPresets(choices?.presets, choices?.builtinToolCleanId));
        try {
            const loaded = await (app.source?.listAiChoices?.() ?? app.listAiChoices?.());
            if (ver !== choicesVersion) return;
            choices = loaded || { connections: [], presets: [] };
        } catch {
            if (ver !== choicesVersion) return;
            if (!choices) choices = { connections: [], presets: [] };
        }
        const nextSig = presetSignature(filterUserPresets(choices?.presets, choices?.builtinToolCleanId));
        if (el.isConnected && nextSig !== prevSig) {
            paintAssign(readState());
            presetsSec?.paint();
        }
    }

    function paintTopNav() {
        clear(topNavHost);
        const nav = simpleNavBar(app, 'api');
        topNavHost.hidden = !nav;
        if (nav) put(topNavHost, nav);
    }

    function buildSplitSection(state, split, presetNames = []) {
        const toggle = switchControl(
            i18n('Configure background models & presets per feature (incl. Memory Embedding / Rerank)'),
            split.splitEnabled,
            (next) => {
                app.setSplitAuxiliaryEnabled?.(next);
                paintDynamic();
            },
            { className: 'wb-api-split-switch' },
        );

        const bar = h('div', { class: 'wb-api-split-bar', dataset: { splitToggleBar: 'true' } },
            h('div', { class: 'wb-api-split-bar-top' },
                h('div', { class: 'wb-title-with-help' },
                    toggle,
                    helpButton(i18n('Configure background models & presets per feature (incl. Memory Embedding / Rerank)'), () => [
                        i18n('All background tasks share the unified Background Helper API and global feature preset above. Enable this to customize each feature separately.'),
                        i18n('Empty model items follow the unified Background Helper API. Empty preset items follow the global feature preset (or the official built-in default: plugin-only for tools, agent-director for Director orchestration).'),
                    ])),
                split.totalCustomCount > 0
                    ? pillTag(i18nFormat('${0} custom', split.totalCustomCount), 'ok')
                    : null));

        if (!split.splitEnabled) {
            return h('div', { class: 'wb-api-split-wrap' }, bar);
        }

        const slotEls = SPLIT_SLOTS.map((def) => {
            const curVal = String(split.overrides[def.slot] || '').trim();
            let opts;
            let emptyQuickAdd = null;

            if (def.kind === 'embed') {
                opts = [
                    { value: '', label: i18n('Not configured (do not use vector embedding)') },
                    ...state.embedProfiles.map(p => ({ value: p.id, label: profileOptionLabel(p) })),
                ];
                if (curVal && !state.embedProfiles.some(p => p.id === curVal)) {
                    opts.push({ value: curVal, label: curVal });
                }
                if (!state.embedProfiles.length) {
                    emptyQuickAdd = link(i18n('Add Embedding API below'), () => openAddFormWithMode('embed'), { iconName: 'plus' });
                }
            } else if (def.kind === 'rerank') {
                opts = [
                    { value: '', label: i18n('Do not use (optional)') },
                    ...state.rerankProfiles.map(p => ({ value: p.id, label: profileOptionLabel(p) })),
                ];
                if (curVal && !state.rerankProfiles.some(p => p.id === curVal)) {
                    opts.push({ value: curVal, label: curVal });
                }
                if (!state.rerankProfiles.length) {
                    emptyQuickAdd = link(i18n('Add Rerank API below'), () => openAddFormWithMode('rerank'), { iconName: 'plus' });
                }
            } else {
                opts = [
                    { value: '', label: i18n('Follow unified Background Helper API') },
                    ...state.profiles.map(p => ({ value: p.name, label: profileOptionLabel(p) })),
                ];
                if (curVal && !state.profiles.some(p => p.name === curVal)) {
                    opts.push({ value: curVal, label: curVal });
                }
            }

            const sel = select(
                opts,
                curVal,
                (val) => {
                    app.updateSplitAuxiliaryModel?.(def.slot, val);
                    app.toast(i18n('Per-feature model assignment saved'));
                    paintDynamic();
                },
                { ariaLabel: def.label(), follow: true },
            );
            sel.dataset.splitField = 'model';

            let presetField = null;
            if (def.kind === 'cc') {
                const curPre = String(split.presetOverrides?.[def.slot] || '').trim();
                const defaultPresetLabel = def.slot === 'orchSubagent'
                    ? i18n('Follow global / built-in agent-director')
                    : i18n('Follow global / built-in plugin-only');
                const pOpts = [
                    { value: '', label: defaultPresetLabel },
                    { value: BUILTIN_PRESET_REFS.pluginOnly, label: i18n('Built-in plugin-only') },
                    { value: BUILTIN_PRESET_REFS.agentDirector, label: i18n('Built-in agent-director') },
                    ...presetNames.map(name => ({ value: name, label: name })),
                ];
                if (curPre && !pOpts.some(o => o.value === curPre)) {
                    pOpts.push({ value: curPre, label: curPre });
                }
                const pSel = select(
                    pOpts,
                    curPre,
                    (val) => {
                        app.updateSplitAuxiliaryPreset?.(def.slot, val);
                        app.toast(i18n('Per-feature preset assignment saved'));
                        paintDynamic();
                    },
                    { ariaLabel: i18nFormat('${0} · Preset', def.label()), follow: true },
                );
                pSel.dataset.splitField = 'preset';
                presetField = h('div', { class: 'wb-api-split-field' },
                    h('span', { class: 'wb-api-split-sublabel', text: i18n('Preset') }),
                    pSel);
            }

            return h('div', { class: 'wb-api-split-item', dataset: { splitSlot: def.slot } },
                h('div', { class: 'wb-api-field-head' },
                    h('span', { class: 'wb-api-split-name', text: def.label() }),
                    h('span', { class: 'wb-note', text: def.note() })),
                def.kind === 'cc'
                    ? h('div', { class: 'wb-api-split-field' },
                        h('span', { class: 'wb-api-split-sublabel', text: i18n('Model') }),
                        sel)
                    : sel,
                presetField,
                emptyQuickAdd ? h('div', { class: 'wb-api-split-hint' }, emptyQuickAdd) : null);
        });

        return h('div', { class: 'wb-api-split-wrap is-open' },
            bar,
            h('div', { class: 'wb-api-split-grid', dataset: { splitPanel: 'true' } }, slotEls));
    }

    function paintAssign(state) {
        clear(assignHost);
        const split = readSplitState();

        const mainOpts = [
            { value: '', label: i18n('Unbound (use current manual connection)') },
            ...state.profiles.map(p => ({ value: p.id, label: profileOptionLabel(p) })),
        ];
        if (state.selectedProfileId && !state.profiles.some(p => p.id === state.selectedProfileId)) {
            mainOpts.push({ value: state.selectedProfileId, label: state.selectedProfileId });
        }

        const auxOpts = [
            { value: '', label: i18n('Follow current main chat model') },
            ...state.profiles.map(p => ({ value: p.name, label: profileOptionLabel(p) })),
        ];
        if (state.auxiliaryProfile && !state.profiles.some(p => p.name === state.auxiliaryProfile)) {
            auxOpts.push({ value: state.auxiliaryProfile, label: state.auxiliaryProfile });
        }

        const builtinId = String(choices?.builtinToolCleanId || BUILTIN_PRESET_REFS.pluginOnly);
        const auxPresetValue = isBuiltinPresetRef(state.auxiliaryPreset) || state.auxiliaryPreset === builtinId
            ? ''
            : state.auxiliaryPreset;
        const presetNames = filterUserPresets(choices?.presets, builtinId);
        if (auxPresetValue && !presetNames.includes(auxPresetValue)) {
            presetNames.push(auxPresetValue);
        }
        const presetOpts = [
            { value: '', label: i18n('Official built-in default (Tools: plugin-only · Director: agent-director)') },
            ...presetNames.map(name => ({ value: name, label: name })),
        ];

        const mainSelect = select(
            mainOpts,
            state.selectedProfileId,
            async (val) => {
                const res = await app.selectMainApiProfile?.(val);
                if (res && res.ok === false) {
                    app.toast(res.error || i18n('Failed to switch main chat API'), { error: true });
                } else {
                    app.toast(val ? i18n('Main chat API updated') : i18n('Main chat API binding cleared'));
                }
                paintDynamic();
            },
            { ariaLabel: i18n('Main Chat API (story writing)'), follow: true },
        );

        const auxSelect = select(
            auxOpts,
            state.auxiliaryProfile,
            async (val) => {
                const res = await app.setAuxiliaryApiConfig?.({ profileName: val });
                if (res && res.ok === false) {
                    app.toast(res.error || i18n('Failed to update auxiliary API'), { error: true });
                } else {
                    app.toast(i18n('Auxiliary model updated'));
                }
                paintDynamic();
            },
            { ariaLabel: i18n('Background Helper API (Memory, Search, Orchestration, AI Edit)'), follow: true },
        );

        const presetSelect = select(
            presetOpts,
            auxPresetValue,
            async (val) => {
                const res = await app.setAuxiliaryApiConfig?.({ presetName: val });
                if (res && res.ok === false) {
                    app.toast(res.error || i18n('Failed to update auxiliary preset'), { error: true });
                } else {
                    app.toast(i18n('Auxiliary preset updated'));
                }
                paintDynamic();
            },
            { ariaLabel: i18n('Background feature preset (global default)'), follow: true },
        );

        const mainItem = h('div', { class: 'wb-api-assign-item', dataset: { assignField: 'main' } },
            h('div', { class: 'wb-api-field-head' },
                h('span', { class: 'wb-setrow-name', text: i18n('Main Chat API (story writing)') })),
            mainSelect);
        const auxItem = h('div', { class: 'wb-api-assign-item', dataset: { assignField: 'auxiliary' } },
            h('div', { class: 'wb-api-field-head' },
                h('span', { class: 'wb-setrow-name', text: i18n('Background Helper API (Memory, Search, Orchestration, AI Edit)') })),
            auxSelect);
        const presetRow = h('div', { class: 'wb-api-preset-row', dataset: { assignField: 'aux-preset' } },
            h('div', { class: 'wb-title-with-help' },
                h('span', { class: 'wb-setrow-name', text: i18n('Background feature preset (global default)') }),
                helpButton(i18n('Background feature preset (global default)'), () => [
                    i18n('By default, Luker automatically uses official built-in presets for background features (plugin-only for Memory/Search/Q&A/Illustration, agent-director for Director orchestration).'),
                    i18n('You only need to pick a custom preset here if your model refuses requests or you want custom instructions. Presets imported or uploaded below appear here immediately without changing your main chat preset.'),
                ])),
            presetSelect);

        if (embedMode) {
            put(assignHost, h('div', { class: 'wb-api-panel' },
                h('div', { class: 'wb-api-assign-grid is-single' }, embedMode === 'main' ? mainItem : auxItem),
                embedMode === 'aux' ? presetRow : null));
            return;
        }

        put(
            assignHost,
            h('div', { class: 'wb-api-sec-head' },
                h('div', { class: 'wb-title-with-help' },
                    h('h2', { class: 'wb-h2', text: i18n('Quick assignment') }),
                    helpButton(i18n('Quick assignment'), () => [
                        i18n('Real-time two-way sync with the top bar Plug (API Connections)'),
                        { label: i18n('Main Chat API (story writing)'), text: i18n('Your primary model for writing stories and roleplay replies') },
                        { label: i18n('Background Helper API (Memory, Search, Orchestration, AI Edit)'), text: i18n('Leave empty to follow your main chat model automatically') },
                    ])),
                button(i18n('Open Plug advanced panel'), () => {
                    app.openPlugDrawer?.();
                }, { iconName: 'plug', small: true, ghost: true, className: 'wb-api-plug-btn' })),
            h('div', { class: 'wb-api-panel' },
                h('div', { class: 'wb-api-assign-grid' }, mainItem, auxItem),
                presetRow,
                buildSplitSection(state, split, presetNames)),
        );
    }

    function totalConnectionCount(state) {
        return state.profiles.length + state.embedProfiles.length + state.rerankProfiles.length;
    }

    function paintListHeader(state) {
        clear(listHeadHost);
        const total = totalConnectionCount(state);
        const countLabel = i18nFormat('${0} connections', total);
        put(
            listHeadHost,
            h('div', { class: 'wb-api-title-line' },
                h('h2', { class: 'wb-h2', text: i18n('Saved API connections') }),
                pillTag(countLabel, total > 0 ? 'ok' : ''),
                helpButton(i18n('Saved API connections'), () => [
                    i18n('Add or manage connections directly here and sync straight into the top bar Plug'),
                    i18n('Stored securely in the server secrets vault, never in plain settings. Leave blank to create a placeholder first.'),
                ])),
            button(
                formOpen ? i18n('Close form') : i18n('Add new API'),
                () => {
                    if (formOpen) {
                        formOpen = false;
                        formError = '';
                        clearModelFetchState();
                    } else {
                        resetDraft(state.profiles.length > 0, 'cc');
                        formOpen = true;
                    }
                    paintListHeader(readState());
                    paintForm();
                },
                {
                    iconName: formOpen ? 'x' : 'plus',
                    small: true,
                    primary: !formOpen,
                    className: 'wb-api-add-toggle',
                },
            ),
        );
    }

    async function handleFetchModels() {
        if (fetchingModels || submitting) return;
        const providers = providersForMode(draft.mode);
        const providerDef = providers.find(p => p.value === draft.provider) || providers[0];
        const apiUrl = draft.apiUrl.trim();
        if (providerDef?.requiresUrl && !apiUrl) {
            fetchError = i18n('Please enter the Base URL before fetching models');
            fetchedModels = null;
            paintForm();
            return;
        }

        const ver = ++fetchVersion;
        fetchingModels = true;
        fetchError = '';
        paintForm();
        try {
            const fn = app.source?.fetchApiModels || app.fetchApiModels;
            const res = await fn?.({
                mode: draft.mode,
                provider: draft.provider,
                apiUrl,
                apiKey: draft.apiKey.trim(),
            });
            if (ver !== fetchVersion) return;
            if (res?.ok) {
                fetchedModels = Array.isArray(res.models) ? res.models : [];
                modelFilter = '';
                fetchError = '';
            } else {
                fetchedModels = null;
                fetchError = res?.error || i18n('Failed to fetch models');
            }
        } catch (err) {
            if (ver !== fetchVersion) return;
            fetchedModels = null;
            fetchError = String(err?.message || err || i18n('Failed to fetch models'));
        } finally {
            if (ver === fetchVersion) {
                fetchingModels = false;
                paintForm();
            }
        }
    }

    async function handleCreateSubmit(e) {
        e.preventDefault();
        if (submitting) return;
        const mode = draft.mode || 'cc';
        const name = draft.name.trim();
        const providers = providersForMode(mode);
        const provider = draft.provider || defaultProviderForMode(mode);
        const apiUrl = draft.apiUrl.trim();
        const apiKey = draft.apiKey.trim();
        const model = draft.model.trim();
        const providerDef = providers.find(p => p.value === provider) || providers[0];

        if (!name) {
            formError = i18n('Please enter a configuration name');
            paintForm();
            return;
        }
        if (providerDef?.requiresUrl && !apiUrl) {
            formError = i18n('Please enter the Base URL for OpenAI-compatible or relay APIs');
            paintForm();
            return;
        }

        submitting = true;
        formError = '';
        paintForm();
        try {
            const payload = {
                name,
                provider,
                apiUrl,
                apiKey,
                model,
                assignTo: mode === 'cc' ? (draft.assignTo || 'none') : 'none',
            };
            if (mode !== 'cc') {
                payload.mode = mode;
            }
            const res = await app.createQuickApiProfile?.(payload);
            if (!res?.ok) {
                formError = res?.error || i18n('Failed to save API connection');
                return;
            }
            if (mode === 'embed' && draft.assignTo === 'memory_embed' && res.profile?.id) {
                app.updateSplitAuxiliaryModel?.('memoryEmbedding', res.profile.id);
            } else if (mode === 'rerank' && draft.assignTo === 'memory_rerank' && res.profile?.id) {
                app.updateSplitAuxiliaryModel?.('memoryRerank', res.profile.id);
            }
            // 成功落盘后立即清空草稿（含内存中的密钥与模型候选）并收起表单
            resetDraft(true, 'cc');
            formOpen = false;
            app.toast(i18n('Saved and synced to top bar Plug'));
            paintDynamic();
        } catch (err) {
            formError = String(err?.message || err || i18n('Failed to save API connection'));
        } finally {
            submitting = false;
            paintListHeader(readState());
            paintForm();
        }
    }

    function paintForm() {
        clear(formHost);
        formHost.hidden = !formOpen;
        if (!formOpen) return;

        const mode = draft.mode || 'cc';
        const providers = providersForMode(mode);
        const providerDef = providers.find(p => p.value === draft.provider) || providers[0];
        const assignChoices = ASSIGN_CHOICES_BY_MODE[mode] || ASSIGN_CHOICES_BY_MODE.cc;

        const modeSeg = segmented(
            MODE_OPTIONS.map(m => ({ value: m.value, label: m.label() })),
            mode,
            (nextMode) => {
                if (nextMode === draft.mode) return;
                const state = readState();
                draft.mode = nextMode;
                draft.provider = defaultProviderForMode(nextMode);
                draft.assignTo = defaultAssignForMode(nextMode, state.profiles.length > 0);
                formError = '';
                clearModelFetchState();
                paintForm();
            },
            { ariaLabel: i18n('API connection category'), className: 'is-sm wb-api-mode-seg' },
        );

        const providerSelect = select(
            providers.map(p => ({ value: p.value, label: p.label() })),
            providerDef.value,
            (val) => {
                draft.provider = val || defaultProviderForMode(mode);
                formError = '';
                clearModelFetchState();
                paintForm();
            },
            { ariaLabel: i18n('API provider type') },
        );

        const namePlaceholder = mode === 'embed'
            ? i18n('e.g. Memory Embedding / SiliconFlow Embed')
            : (mode === 'rerank'
                ? i18n('e.g. Memory Rerank / Jina Reranker')
                : i18n('e.g. Main Claude / Fast Budget Flash'));
        const nameInput = h('input', {
            type: 'text',
            class: 'wb-api-input',
            value: draft.name,
            placeholder: namePlaceholder,
            autocomplete: 'off',
            dataset: { apiField: 'name' },
            onInput: (e) => { draft.name = e.target.value; },
        });

        const urlInput = h('input', {
            type: 'url',
            class: 'wb-api-input',
            value: draft.apiUrl,
            placeholder: providerDef.value === 'ollama' ? 'http://localhost:11434' : 'https://api.example.com/v1',
            autocomplete: 'off',
            dataset: { apiField: 'apiUrl' },
            onInput: (e) => { draft.apiUrl = e.target.value; },
        });

        const keyInput = h('input', {
            type: 'password',
            class: 'wb-api-input',
            value: draft.apiKey,
            placeholder: i18n('Optional — can leave blank and add later'),
            autocomplete: 'new-password',
            dataset: { apiField: 'apiKey' },
            onInput: (e) => { draft.apiKey = e.target.value; },
        });

        const modelPlaceholder = providerDef.defaultModel
            ? i18nFormat('e.g. ${0}', providerDef.defaultModel)
            : i18n('e.g. gemini-2.5-flash or claude-sonnet-4');
        const modelInput = h('input', {
            type: 'text',
            class: 'wb-api-input',
            value: draft.model,
            placeholder: modelPlaceholder,
            autocomplete: 'off',
            dataset: { apiField: 'model' },
            onInput: (e) => { draft.model = e.target.value; },
        });

        const fetchBtn = !providerDef.hideFetch
            ? button(
                fetchingModels ? i18n('Fetching…') : i18n('Fetch models'),
                () => { void handleFetchModels(); },
                {
                    iconName: 'refresh',
                    small: true,
                    disabled: fetchingModels || submitting,
                    className: `wb-api-fetch-btn ${fetchingModels ? 'is-busy' : ''}`.trim(),
                },
            )
            : null;
        if (fetchBtn) {
            fetchBtn.dataset.apiFetchModels = 'true';
        }

        // 模型快选区（内部筛选列表独立重绘，保证在筛选框打字时不丢焦点）
        let modelPickerEl = null;
        if (Array.isArray(fetchedModels)) {
            if (fetchedModels.length === 0) {
                modelPickerEl = h('div', { class: 'wb-api-picker-empty', dataset: { modelPicker: 'empty' } },
                    h('span', { class: 'wb-note', text: i18n('Connected, but no models were returned. Please type the model name manually.') }));
            } else {
                const listBox = h('div', { class: 'wb-api-model-list', role: 'listbox', 'aria-label': i18n('Fetched models') });
                const paintModelList = () => {
                    clear(listBox);
                    const q = modelFilter.trim().toLowerCase();
                    const filtered = q ? fetchedModels.filter(m => m.toLowerCase().includes(q)) : fetchedModels;
                    if (!filtered.length) {
                        put(listBox, h('div', { class: 'wb-note wb-api-model-none', text: i18n('No matching models') }));
                        return;
                    }
                    put(listBox, filtered.map((m) => {
                        const picked = draft.model === m;
                        return h('button', {
                            type: 'button',
                            class: `wb-api-model-opt ${picked ? 'is-picked' : ''}`.trim(),
                            dataset: { modelOption: m },
                            onClick: () => {
                                draft.model = m;
                                modelInput.value = m;
                                paintModelList();
                            },
                        }, h('span', { text: m }));
                    }));
                };
                paintModelList();

                const filterInput = h('input', {
                    type: 'search',
                    class: 'wb-api-input wb-api-model-filter',
                    value: modelFilter,
                    placeholder: i18n('Filter models…'),
                    dataset: { apiModelFilter: 'true' },
                    onInput: (e) => {
                        modelFilter = e.target.value;
                        paintModelList();
                    },
                });

                modelPickerEl = h('div', { class: 'wb-api-model-picker', dataset: { modelPicker: 'ready' } },
                    h('div', { class: 'wb-api-picker-head' },
                        h('span', { class: 'wb-api-picker-count', text: i18nFormat('Fetched ${0} models, click to fill', fetchedModels.length) }),
                        filterInput),
                    listBox);
            }
        }

        const assignRadios = h('div', { class: 'wb-api-radios', role: 'radiogroup', 'aria-label': i18n('Assign after saving') },
            assignChoices.map((opt) => {
                const active = draft.assignTo === opt.value;
                return h('label', { class: `wb-api-radio ${active ? 'is-active' : ''}`.trim() },
                    h('input', {
                        type: 'radio',
                        name: 'wb_api_assign_to',
                        value: opt.value,
                        checked: active,
                        onChange: () => {
                            draft.assignTo = opt.value;
                            paintForm();
                        },
                    }),
                    h('span', { text: opt.label() }));
            }));

        let urlBlock = null;
        if (providerDef.requiresUrl) {
            urlBlock = h('label', { class: 'wb-api-field wb-api-field-full' },
                h('span', { class: 'wb-api-label' },
                    h('span', { text: i18n('API Base URL') }),
                    h('span', { class: 'wb-api-req', text: i18n('Required') })),
                urlInput);
        } else if (providerDef.showUrlDirect) {
            urlBlock = h('label', { class: 'wb-api-field wb-api-field-full' },
                h('span', { class: 'wb-api-label', text: i18n('API Base URL (required for relay, leave empty for official)') }),
                urlInput);
        } else if (!providerDef.hideFetch) {
            urlBlock = h('details', { class: 'wb-api-url-opt wb-api-field-full', open: Boolean(draft.apiUrl) || null },
                h('summary', { class: 'wb-api-url-sum' },
                    icon('chevronRight', { size: 13, className: 'wb-api-aux-chev' }),
                    h('span', { text: i18n('Custom Base URL (optional — leave empty for official endpoint)') })),
                h('div', { class: 'wb-api-url-body' }, urlInput));
        }

        const keyField = !providerDef.hideKey
            ? h('label', { class: 'wb-api-field' },
                h('span', { class: 'wb-api-label', text: i18n('API key') }),
                keyInput,
                h('span', { class: 'wb-note', text: i18n('Stored securely in the server secrets vault, never in plain settings. Leave blank to create a placeholder first.') }))
            : null;

        const modelField = h('div', { class: `wb-api-field ${providerDef.hideKey ? 'wb-api-field-full' : ''}`.trim() },
            h('span', { class: 'wb-api-label', text: i18n('Model name') }),
            h('div', { class: 'wb-api-model-row' }, modelInput, fetchBtn),
            fetchError
                ? h('div', { class: 'wb-api-fetch-err', role: 'alert', dataset: { fetchError: 'true' } },
                    icon('alert', { size: 13 }),
                    h('span', { text: fetchError }))
                : null,
            modelPickerEl);

        const formEl = h('form', { class: 'wb-apiform', onSubmit: handleCreateSubmit },
            h('div', { class: 'wb-api-mode-row' },
                h('span', { class: 'wb-api-label', text: i18n('Connection purpose') }),
                modeSeg),
            h('div', { class: 'wb-api-form-grid' },
                h('label', { class: 'wb-api-field' },
                    h('span', { class: 'wb-api-label' },
                        h('span', { text: i18n('Configuration name') }),
                        h('span', { class: 'wb-api-req', text: i18n('Required') })),
                    nameInput),
                h('label', { class: 'wb-api-field' },
                    h('span', { class: 'wb-api-label', text: i18n('API provider type') }),
                    providerSelect),
                urlBlock,
                keyField,
                modelField),
            h('div', { class: 'wb-api-assign-after' },
                h('div', { class: 'wb-api-label', text: i18n('Assign after saving') }),
                assignRadios),
            formError
                ? h('div', { class: 'wb-api-error', role: 'alert' },
                    icon('alert', { size: 14 }),
                    h('span', { text: formError }))
                : null,
            h('div', { class: 'wb-api-form-foot' },
                button(i18n('Cancel'), () => {
                    formOpen = false;
                    formError = '';
                    clearModelFetchState();
                    paintListHeader(readState());
                    paintForm();
                }, { small: true, ghost: true, disabled: submitting }),
                h('button', {
                    type: 'submit',
                    class: 'lw-btn is-primary is-sm',
                    disabled: submitting,
                    dataset: { apiSubmit: 'true' },
                },
                icon('check', { size: 14 }),
                h('span', { text: submitting ? i18n('Saving…') : i18n('Save and sync to Plug') }))));

        put(formHost, formEl);
    }

    function buildDeleteActions(p, isBusy) {
        const confirmingDel = confirmDeleteId === p.id;
        if (confirmingDel) {
            return [
                button(i18n('Confirm delete'), async () => {
                    busyActionId = p.id;
                    confirmDeleteId = '';
                    paintCards(readState());
                    try {
                        const res = await app.deleteApiProfile?.(p.id);
                        if (res && res.ok === false) {
                            app.toast(res.error || i18n('Failed to delete API connection'), { error: true });
                        } else {
                            app.toast(i18nFormat('Deleted API connection "${0}"', p.name));
                        }
                    } finally {
                        busyActionId = '';
                        paintDynamic();
                    }
                }, { small: true, danger: true, disabled: isBusy }),
                button(i18n('Cancel'), () => {
                    confirmDeleteId = '';
                    paintCards(readState());
                }, { small: true, ghost: true }),
            ];
        }
        return [
            button(i18n('Delete'), () => {
                confirmDeleteId = p.id;
                paintCards(readState());
            }, { iconName: 'trash', small: true, ghost: true, danger: true, disabled: isBusy }),
        ];
    }

    function paintCards(state) {
        clear(cardsHost);
        const split = readSplitState();
        const combined = [
            ...state.profiles.map(p => ({ ...p, mode: 'cc' })),
            ...state.embedProfiles.map(p => ({ ...p, mode: 'embed' })),
            ...state.rerankProfiles.map(p => ({ ...p, mode: 'rerank' })),
        ];

        if (!combined.length) {
            put(
                cardsHost,
                h('div', { class: 'wb-api-empty' },
                    h('div', { class: 'wb-api-empty-icon', 'aria-hidden': 'true' }, icon('plug', { size: 22 })),
                    h('div', { class: 'wb-api-empty-title', text: i18n('No API connections yet') }),
                    h('div', { class: 'wb-note', text: i18n('Click "Add new API" above to create one here, or configure in the top bar Plug panel') }),
                    !formOpen
                        ? button(i18n('Add your first API'), () => openAddFormWithMode('cc'), { iconName: 'plus', small: true, primary: true })
                        : null),
            );
            return;
        }

        const cards = combined.map((p) => {
            const isBusy = busyActionId === p.id;
            const mode = p.mode || 'cc';
            const providerLabel = formatProviderLabel(p.api, mode);
            const modelLabel = String(p.model || '').trim() || i18n('No model specified');
            const hostPreview = formatHostPreview(p.apiUrl);
            const metaParts = [providerLabel, modelLabel];
            if (hostPreview) metaParts.push(hostPreview);

            const isMemEmbed = mode === 'embed' && split.overrides.memoryEmbedding === p.id;
            const isMemRerank = mode === 'rerank' && split.overrides.memoryRerank === p.id;
            const isActiveCard = Boolean(p.isMain || p.isAuxiliary || isMemEmbed || isMemRerank);
            const needsNoKey = p.api === 'transformers' || p.api === 'ollama' || p.api === 'llamacpp' || p.api === 'vllm' || p.api === 'koboldcpp';

            const badges = [
                h('span', { class: `wb-api-mode-tag is-${mode}`, text: formatModeBadge(mode) }),
            ];
            if (mode === 'cc') {
                if (p.isMain) badges.push(pillTag(i18n('Main chat'), 'ok'));
                if (p.isAuxiliary) badges.push(pillTag(i18n('Background helper'), 'ok'));
            } else if (isMemEmbed) {
                badges.push(pillTag(i18n('Used by Memory Graph'), 'ok'));
            } else if (isMemRerank) {
                badges.push(pillTag(i18n('Used by Memory Graph'), 'ok'));
            }
            if (!needsNoKey) {
                badges.push(p.hasSecret ? pillTag(i18n('Secret saved'), 'ok') : pillTag(i18n('Key missing'), 'warn'));
            }

            const actionEls = [];
            if (mode === 'cc') {
                actionEls.push(
                    button(
                        p.isMain ? i18n('Main chat active') : i18n('Set as main'),
                        async () => {
                            busyActionId = p.id;
                            confirmDeleteId = '';
                            paintCards(readState());
                            try {
                                const res = await app.selectMainApiProfile?.(p.id);
                                if (res && res.ok === false) {
                                    app.toast(res.error || i18n('Failed to switch main chat API'), { error: true });
                                } else {
                                    app.toast(i18nFormat('Main chat API set to "${0}"', p.name));
                                }
                            } finally {
                                busyActionId = '';
                                paintDynamic();
                            }
                        },
                        { small: true, disabled: p.isMain || isBusy, className: p.isMain ? 'is-active-act' : '' },
                    ),
                    button(
                        p.isAuxiliary ? i18n('Background active') : i18n('Set as background'),
                        async () => {
                            busyActionId = p.id;
                            confirmDeleteId = '';
                            paintCards(readState());
                            try {
                                const res = await app.setAuxiliaryApiConfig?.({ profileName: p.name });
                                if (res && res.ok === false) {
                                    app.toast(res.error || i18n('Failed to update auxiliary API'), { error: true });
                                } else {
                                    app.toast(i18nFormat('Background helper API set to "${0}"', p.name));
                                }
                            } finally {
                                busyActionId = '';
                                paintDynamic();
                            }
                        },
                        { small: true, disabled: p.isAuxiliary || isBusy, className: p.isAuxiliary ? 'is-active-act' : '' },
                    ),
                );
            } else if (mode === 'embed') {
                actionEls.push(
                    button(
                        isMemEmbed ? i18n('Memory Embedding active') : i18n('Use for Memory Embedding'),
                        () => {
                            confirmDeleteId = '';
                            app.updateSplitAuxiliaryModel?.('memoryEmbedding', p.id);
                            app.toast(i18nFormat('Memory Graph Embedding set to "${0}"', p.name));
                            paintDynamic();
                        },
                        { small: true, disabled: isMemEmbed || isBusy, className: isMemEmbed ? 'is-active-act' : '' },
                    ),
                );
            } else if (mode === 'rerank') {
                actionEls.push(
                    button(
                        isMemRerank ? i18n('Memory Rerank active') : i18n('Use for Memory Rerank'),
                        () => {
                            confirmDeleteId = '';
                            app.updateSplitAuxiliaryModel?.('memoryRerank', p.id);
                            app.toast(i18nFormat('Memory Graph Rerank set to "${0}"', p.name));
                            paintDynamic();
                        },
                        { small: true, disabled: isMemRerank || isBusy, className: isMemRerank ? 'is-active-act' : '' },
                    ),
                );
            }
            actionEls.push(...buildDeleteActions(p, isBusy));

            return h('div', {
                class: `wb-api-card ${isActiveCard ? 'is-active' : ''}`.trim(),
                dataset: { profileId: p.id, profileName: p.name, profileMode: mode },
            },
            h('div', { class: 'wb-api-card-main' },
                h('div', { class: 'wb-api-card-head' },
                    h('span', { class: 'wb-api-card-name', text: p.name || i18n('Unnamed API') }),
                    h('div', { class: 'wb-api-card-badges' }, ...badges)),
                h('div', { class: 'wb-api-card-meta', text: metaParts.join(' · ') })),
            h('div', { class: 'wb-api-card-acts' }, ...actionEls));
        });

        put(cardsHost, h('div', { class: 'wb-api-cards' }, cards));
    }

    function paintGuide() {
        clear(guideHost);
        const cards = GUIDE_CARDS.map((item) => {
            const tags = item.tags();
            return h('div', {
                class: `wb-api-guide-card ${item.highlight ? 'is-warn-guide' : ''}`.trim(),
                style: { '--tone': `var(--wb-t-${item.tone})` },
                dataset: { guideId: item.id },
            },
            h('div', { class: 'wb-api-guide-head' },
                h('span', { class: 'wb-api-guide-icon', 'aria-hidden': 'true' }, icon(item.iconName, { size: 16 })),
                h('div', { class: 'wb-api-guide-title', text: item.title() })),
            h('div', { class: 'wb-api-guide-tags' }, tags.map(t => h('span', {
                class: `wb-api-gtag ${t.kind ? `is-${t.kind}` : ''}`.trim(),
                text: t.text,
            }))),
            h('p', { class: 'wb-api-guide-desc', text: item.desc() }));
        });

        put(
            guideHost,
            h('div', { class: 'wb-api-sec-head' },
                h('div', { class: 'wb-title-with-help' },
                    h('h2', { class: 'wb-h2', text: i18n('API selection & Token usage guide') }),
                    helpButton(i18n('API selection & Token usage guide'), () => [
                        i18n('Match the right model to each feature for better writing quality and lower bills'),
                    ]))),
            h('div', { class: 'wb-api-guides' }, cards),
        );
    }

    function paintDynamic() {
        const state = readState();
        if (!embedMode) paintTopNav();
        paintAssign(state);
        if (embedMode !== 'aux') {
            paintListHeader(state);
            paintCards(state);
        }
        if (embedMode) onEmbedChange?.(state);
    }

    function paintAll() {
        if (embedMode === 'main' && !formOpen && readState().profiles.length === 0) {
            // 向导第一步且还没有任何连接：直接展开新增表单，少点一次
            resetDraft(false, 'cc');
            formOpen = true;
        }
        paintDynamic();
        if (embedMode !== 'aux') paintForm();
        if (!embedMode) {
            presetsSec.paint();
            paintGuide();
        }
    }

    function resetTransient() {
        formOpen = false;
        confirmDeleteId = '';
        resetDraft(readState().profiles.length > 0, 'cc');
    }

    return {
        el,
        show() {
            paintAll();
            void refreshChoices();
        },
        hide() {
            if (!submitting) resetTransient();
        },
        resetTransient,
        onSnapshot() {
            if (!el.isConnected) return;
            paintDynamic();
            if (!embedMode) presetsSec.paint();
            void refreshChoices();
        },
        onRegistryUpdate() {
            if (!el.isConnected) return;
            paintDynamic();
            void refreshChoices();
        },
        onUiModeChange() {
            if (!el.isConnected || embedMode) return;
            paintTopNav();
        },
        /** 设置向导用：连接状态变化时回调（如新建并指派了主聊天连接）。 */
        setOnChange(fn) {
            onEmbedChange = typeof fn === 'function' ? fn : null;
        },
        onEscape() {
            if (confirmDeleteId) {
                confirmDeleteId = '';
                paintCards(readState());
                return true;
            }
            if (formOpen && !submitting) {
                formOpen = false;
                formError = '';
                clearModelFetchState();
                paintListHeader(readState());
                paintForm();
                return true;
            }
            return false;
        },
        destroy() {
            choicesVersion++;
            fetchVersion++;
            resetTransient();
            clear(el);
        },
    };
}
