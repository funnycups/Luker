// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory Graph settings declaration (lens-shared/settings-schema, apiVersion 1).
//
// One declaration drives both surfaces: it is registered with the Workbench
// (`registerSettings`), and when that is unavailable the same declaration is
// rendered natively in the Extensions drawer, covering every setting.
// The store routes each path to Memory Graph's own writers so their side
// effects (recall invalidation, lorebook projection, per-character advanced
// overrides) still run.

import { mountExtensionSettings } from '../../lens-shared/settings-schema/index.js';
import { openWorkspaceInPopup } from '../../lens-shared/workspace-popup.js';
import { getWorkbenchApi } from '../../lens-shared/workbench-api.js';
import { CONFIG_FIELDS } from './config-iteration/fields.js';
import { getAdvancedScopeInfo, getSchemaScopeInfo, persistCharacterSchemaOverride, removeCharacterSchemaOverride } from './character-overrides.js';
import { i18n, i18nFormat } from './i18n.js';
import {
    MEMORY_SETTING_KEYS,
    clearMemoryAdvancedOverride,
    exportMemoryGraph,
    getDefaultNodeTypeSchema,
    getMemorySettingsView,
    getSettings,
    importMemoryGraphFile,
    invalidateLatestRecallSnapshot,
    normalizeNodeTypeSchema,
    resetMemoryGraphForChat,
    runFillGraph,
    runRebuildGraph,
    runVectorRecomputeForChat,
    saveMemoryAdvancedSettings,
    setMemorySetting,
    stopMemoryExtraction,
} from './main.js';
import { FILTER_CHANGED_EVENT, readFilterSettings, writeFilterSettings } from './lens/filter/filter-runtime.js';
import { CADENCE_PRESETS } from './lens/settings/settings-model.js';
import { TEMPLATES, buildTemplate } from './lens/schema/templates.js';
import { createMemoryWorkspace } from './lens/index.js';
import {
    appendIgnoredTags,
    applyFilterMode,
    applyMemoryTier,
    captureMemoryTiers,
    checkMemoryTiers,
    describeMemoryStatus,
    describeMemoryTier,
    detectFilterMode,
    detectMemoryTier,
    parseExtraTagTokens,
    releaseBuiltInStatusbarFilter,
    restoreMemoryTiers,
} from './simple-tiers.js';
import { notifyMemorySettingsChanged, subscribeMemorySettings } from './settings-events.js';
import { MEMORY_AI_SLOTS, memoryBackupHook, memoryPresetPackHook, memoryWasConfiguredAtStartup } from './workbench-hooks.js';

const ctx = () => globalThis.Luker?.getContext?.();
const DRAWER_KEYS = new Set(MEMORY_SETTING_KEYS);
const ADVANCED_FIELDS = Object.values(CONFIG_FIELDS);
const ADVANCED_KEYS = new Set(ADVANCED_FIELDS.map(def => def.key));
const T = (text) => () => i18n(text);

// ---------------------------------------------------------------------------
// Store: every path is routed to Memory Graph's own writers
// ---------------------------------------------------------------------------

function advancedInfo() {
    return getAdvancedScopeInfo(ctx(), getSettings());
}

function activeFilterProfile(settings) {
    return settings.presets.find(p => p.id === settings.active) || settings.presets[0];
}

function cadencePresetId(values) {
    const hit = CADENCE_PRESETS.find(p => Object.entries(p.values).every(([k, v]) => Number(values?.[k]) === Number(v)));
    return hit ? hit.id : '';
}

async function writeAdvanced(patch) {
    const info = advancedInfo();
    await saveMemoryAdvancedSettings(ctx(), { ...info.settings, ...patch }, info.hasOverride ? 'character' : 'global', info.avatar);
}

async function writeSchema(types) {
    const context = ctx();
    const settings = getSettings();
    const normalized = normalizeNodeTypeSchema(types);
    const info = getSchemaScopeInfo(context, settings);
    if (info.hasOverride && info.hasAvatar) {
        if (await persistCharacterSchemaOverride(context, info.avatar, normalized) === false) {
            throw new Error(i18n('Failed to save memory structure.'));
        }
    } else {
        settings.nodeTypeSchema = normalized;
    }
    invalidateLatestRecallSnapshot();
    context?.saveSettingsDebounced?.();
}

const READERS = {
    advancedScope: () => (advancedInfo().hasOverride ? 'character' : 'global'),
    cadencePreset: () => cadencePresetId(advancedInfo().settings),
    'tagFilter.mode': () => detectFilterMode(),
    'tagFilter.black': () => activeFilterProfile(readFilterSettings(ctx())).black || '',
    'tagFilter.white': () => activeFilterProfile(readFilterSettings(ctx())).white || '',
    'tagFilter.mirrorPrompt': () => readFilterSettings(ctx()).mirrorPrompt !== false,
    schemaTemplate: () => '',
    schemaScope: () => (getSchemaScopeInfo(ctx(), getSettings()).hasOverride ? 'character' : 'global'),
    schemaJson: () => JSON.stringify(getSchemaScopeInfo(ctx(), getSettings()).schema || [], null, 2),
};

const WRITERS = {
    async advancedScope(value) {
        const info = advancedInfo();
        if (value === 'character') {
            if (!info.hasAvatar) throw new Error(i18n('No active character selected.'));
            await saveMemoryAdvancedSettings(ctx(), info.settings, 'character', info.avatar);
        } else if (info.hasOverride) {
            await clearMemoryAdvancedOverride(ctx(), info.avatar);
        }
    },
    async cadencePreset(value) {
        const preset = CADENCE_PRESETS.find(p => p.id === value);
        if (preset) await writeAdvanced({ ...preset.values });
    },
    'tagFilter.mode': (value) => applyFilterMode(value),
    'tagFilter.black': (value) => {
        const settings = readFilterSettings(ctx());
        activeFilterProfile(settings).black = String(value || '');
        writeFilterSettings(ctx(), settings);
    },
    'tagFilter.white': (value) => {
        const settings = readFilterSettings(ctx());
        activeFilterProfile(settings).white = String(value || '');
        writeFilterSettings(ctx(), settings);
    },
    'tagFilter.mirrorPrompt': (value) => {
        const settings = readFilterSettings(ctx());
        settings.mirrorPrompt = Boolean(value);
        writeFilterSettings(ctx(), settings);
    },
    async schemaTemplate(value) {
        const template = TEMPLATES.find(t => t.id === value);
        if (!template) return;
        const info = getSchemaScopeInfo(ctx(), getSettings());
        const { types } = buildTemplate(template, info.schema || [], normalizeNodeTypeSchema(getDefaultNodeTypeSchema() || null));
        await writeSchema(types);
    },
    async schemaScope(value) {
        const context = ctx();
        const info = getSchemaScopeInfo(context, getSettings());
        if (value === 'character') {
            if (!info.hasAvatar) throw new Error(i18n('No active character selected.'));
            await persistCharacterSchemaOverride(context, info.avatar, normalizeNodeTypeSchema(info.schema));
        } else if (info.hasOverride) {
            await removeCharacterSchemaOverride(context, info.avatar);
        }
        invalidateLatestRecallSnapshot();
    },
    async schemaJson(value) {
        let parsed;
        try {
            parsed = JSON.parse(String(value || '[]'));
        } catch {
            throw new Error(i18n('Memory structure must be valid JSON.'));
        }
        if (!Array.isArray(parsed)) throw new Error(i18n('Memory structure must be a JSON array of node types.'));
        await writeSchema(parsed);
    },
};

/** The store Memory Graph hands to its settings declaration. */
export const memorySettingsStore = Object.freeze({
    get(path) {
        if (READERS[path]) return READERS[path]();
        if (DRAWER_KEYS.has(path)) return getSettings()[path];
        if (ADVANCED_KEYS.has(path)) return advancedInfo().settings?.[path];
        return getSettings()[path];
    },
    async set(path, value) {
        if (WRITERS[path]) await WRITERS[path](value);
        else if (DRAWER_KEYS.has(path)) setMemorySetting(path, value);
        else if (ADVANCED_KEYS.has(path)) await writeAdvanced({ [path]: value });
        else {
            getSettings()[path] = value;
            ctx()?.saveSettingsDebounced?.();
        }
        notifyMemorySettingsChanged();
    },
    subscribe(listener) {
        const off = subscribeMemorySettings(listener);
        const c = ctx();
        const evt = c?.eventTypes?.SETTINGS_UPDATED;
        const chatEvt = c?.eventTypes?.CHAT_CHANGED;
        if (evt) c.eventSource?.on?.(evt, listener);
        if (chatEvt) c.eventSource?.on?.(chatEvt, listener);
        globalThis.addEventListener?.(FILTER_CHANGED_EVENT, listener);
        return () => {
            off();
            if (evt) c.eventSource?.removeListener?.(evt, listener);
            if (chatEvt) c.eventSource?.removeListener?.(chatEvt, listener);
            globalThis.removeEventListener?.(FILTER_CHANGED_EVENT, listener);
        };
    },
});

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------

function viewOptions() {
    try {
        return getMemorySettingsView(ctx()).options;
    } catch {
        return { positions: {}, roles: {} };
    }
}

const isRag = (s) => s.recallMethod === 'rag';
const hasCharacter = () => Boolean(advancedInfo().hasAvatar);

function advancedField(def) {
    const base = { key: def.key, label: T(def.label), help: T(def.summary) };
    if (def.kind === 'int') return { ...base, type: 'number', min: def.min, max: def.max, step: 1 };
    if (def.kind === 'bool') return { ...base, type: 'toggle' };
    if (def.kind === 'enum') return { ...base, type: 'select', options: def.values.map(v => ({ value: v, label: v })) };
    return { ...base, type: 'textarea', rows: 6 };
}

const CADENCE_KEYS = new Set(['updateEvery', 'extractBatchTurns', 'extractContextTurns', 'extractExcludeRecentTurns', 'llmVisibleRecentMessages']);
const PROMPT_FIELDS = ADVANCED_FIELDS.filter(def => def.kind === 'text');
const EXTRACTION_FIELDS = ADVANCED_FIELDS.filter(def => def.kind !== 'text' && def.group === 'extraction' && !CADENCE_KEYS.has(def.key));
const RECALL_ADV_FIELDS = ADVANCED_FIELDS.filter(def => def.kind !== 'text' && def.group === 'recall' && def.key !== 'llmVisibleRecentMessages');
const RUNTIME_FIELDS = ADVANCED_FIELDS.filter(def => def.kind !== 'text' && (def.group === 'runtime' || def.group === 'iteration' || def.group === 'query_rewrite'));

async function pickFile(accept) {
    return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = accept;
        input.addEventListener('change', () => resolve(input.files?.[0] || null), { once: true });
        input.click();
    });
}

async function confirmAction(text) {
    const c = ctx();
    if (typeof c?.callGenericPopup === 'function') {
        return Boolean(await c.callGenericPopup(text, c.POPUP_TYPE?.CONFIRM ?? 2));
    }
    return globalThis.confirm?.(text) ?? false;
}

const workspace = createMemoryWorkspace();

/** @type {import('../../lens-shared/settings-schema/core.js').SettingsDef} */
export const MEMORY_SETTINGS_DEF = Object.freeze({
    apiVersion: 1,
    id: 'memory-graph',
    extension: 'memory-graph',
    title: T('Memory Graph'),
    description: T('Automatically track characters, events and facts across long chats'),
    icon: 'memory',
    tone: 'memory',
    order: 10,
    workspace: 'memory',
    store: memorySettingsStore,
    master: { key: 'enabled', label: T('Enable Memory Graph') },
    status: (s) => describeMemoryStatus({ ...getSettings(), enabled: s.enabled }),
    groups: [
        {
            id: 'basic',
            title: T('Common'),
            simple: true,
            fields: [
                {
                    key: 'cadencePreset',
                    type: 'segment',
                    label: T('Extraction rhythm'),
                    options: CADENCE_PRESETS.map(p => ({ value: p.id, label: T(p.titleKey) })),
                    describe: () => {
                        const a = advancedInfo().settings || {};
                        const visible = Number(a.llmVisibleRecentMessages) || 0;
                        return [
                            i18nFormat('Extract every ${0} turns', a.updateEvery ?? 2),
                            visible > 0 ? i18nFormat('Keep latest ${0} messages', visible) : i18n('Keep full history'),
                            advancedInfo().hasOverride ? i18n('This character') : '',
                        ].filter(Boolean).join(' · ');
                    },
                    help: T('How often memories are written, and how many recent messages stay visible to the chat model while older ones are covered by memory. Applies to the current scope (all characters, or this character when it has its own settings).'),
                },
                { key: 'recallEnabled', type: 'toggle', label: T('Enable recall injection'), help: T('Before each reply, relevant memories are recalled and injected into the prompt.') },
                {
                    key: 'recallMethod',
                    type: 'segment',
                    label: T('Recall method'),
                    options: [
                        { value: 'llm', label: T('LLM Recall (default)') },
                        { value: 'rag', label: T('Vector recall') },
                    ],
                    help: T('LLM recall lets a model pick memories; vector recall uses an embedding model and is cheaper on long graphs.'),
                },
                {
                    key: 'tagFilter.mode',
                    type: 'segment',
                    label: T('Tag filter'),
                    options: [
                        { value: 'think-only', label: T('Only strip thinking') },
                        { value: 'think-and-ui', label: T('Strip thinking & status bars') },
                        { value: 'off', label: T('No tag filter') },
                    ],
                    help: T('Removes thinking blocks (and optionally status bars, folds and HTML comments) from replies before memories are extracted. The chat itself is not changed.'),
                },
                {
                    key: 'schemaTemplate',
                    type: 'select',
                    label: T('Memory structure template'),
                    allowEmpty: true,
                    emptyLabel: () => i18n('Keep current structure'),
                    options: () => TEMPLATES.map(t => ({ value: t.id, label: t.name })),
                    describe: () => describeMemoryTier(),
                    help: T('Replaces the kinds of memory that are tracked with a ready-made set for the story genre. Existing memories are kept.'),
                },
            ],
        },
        {
            id: 'ai',
            title: T('Background models'),
            fields: [
                { key: 'extractApiPresetName', type: 'connection-profile', label: T('Extract API preset (Connection profile)'), emptyLabel: () => i18n('Follow Background Helper API') },
                { key: 'extractPresetName', type: 'preset-ref', label: T('Extract preset (params + prompt)'), emptyLabel: () => i18n('Built-in default') },
                { key: 'recallApiPresetName', type: 'connection-profile', label: T('Recall API preset (Connection profile)'), emptyLabel: () => i18n('Follow Background Helper API'), visibleWhen: s => !isRag(s) },
                { key: 'recallPresetName', type: 'preset-ref', label: T('Recall preset (params + prompt)'), emptyLabel: () => i18n('Built-in default'), visibleWhen: s => !isRag(s) },
                { key: 'embeddingProfileId', type: 'connection-profile', profileKind: 'embedding', label: T('Embedding profile'), emptyLabel: () => i18n('Not configured'), visibleWhen: isRag },
                { key: 'ragUseRerank', type: 'toggle', label: T('Enable rerank'), visibleWhen: isRag },
                { key: 'rerankProfileId', type: 'connection-profile', profileKind: 'rerank', label: T('Rerank profile'), emptyLabel: () => i18n('Not configured'), visibleWhen: s => isRag(s) && Boolean(s.ragUseRerank) },
                { key: 'ragUseQueryRewrite', type: 'toggle', label: T('Enable query rewrite (extra LLM call)'), visibleWhen: isRag },
                { key: 'ragRewriteApiPresetName', type: 'connection-profile', label: T('Query rewrite API preset (Connection profile)'), emptyLabel: () => i18n('Follow Background Helper API'), visibleWhen: s => isRag(s) && Boolean(s.ragUseQueryRewrite) },
                { key: 'ragRewriteLlmPresetName', type: 'preset-ref', label: T('Query rewrite prompt preset'), emptyLabel: () => i18n('Built-in default'), visibleWhen: s => isRag(s) && Boolean(s.ragUseQueryRewrite) },
                { key: 'requestApiPresetName', type: 'connection-profile', label: T('Assistant API preset (Connection profile)'), emptyLabel: () => i18n('Follow Background Helper API') },
                { key: 'requestLlmPresetName', type: 'preset-ref', label: T('Assistant preset'), emptyLabel: () => i18n('Built-in default') },
            ],
        },
        {
            id: 'cadence',
            title: T('Extraction cadence'),
            collapsed: true,
            describe: () => (advancedInfo().hasOverride ? i18nFormat('Character "${0}"', advancedInfo().characterName || '') : i18n('All characters')),
            help: T('These numbers belong to the current scope. Switch the scope to give the current character its own cadence.'),
            fields: [
                {
                    key: 'advancedScope',
                    type: 'segment',
                    label: T('Applies to'),
                    options: [
                        { value: 'global', label: T('All characters') },
                        { value: 'character', label: T('This character') },
                    ],
                    disabledWhen: () => !hasCharacter(),
                },
                { key: 'autoExtractionEnabled', type: 'toggle', label: T('Auto extraction') },
                { key: 'autoCompressionEnabled', type: 'toggle', label: T('Auto compression') },
                ...ADVANCED_FIELDS.filter(def => CADENCE_KEYS.has(def.key)).map(advancedField),
                ...EXTRACTION_FIELDS.map(advancedField).map(f => (['extractCrawlMaxRounds', 'extractCrawlCandidateLimit', 'extractCrawlMaxReads'].includes(f.key)
                    ? { ...f, visibleWhen: s => s.extractMode === 'crawl' }
                    : f)),
            ],
        },
        {
            id: 'recall',
            title: T('Recall & injection'),
            collapsed: true,
            describe: (s) => (isRag(s) ? i18n('Vector recall') : i18n('LLM Recall (default)')),
            fields: [
                ...RECALL_ADV_FIELDS.map(advancedField).map(f => (f.key === 'recallMaxIterations' ? { ...f, visibleWhen: s => !isRag(s) } : f)),
                { key: 'vectorTopK', type: 'number', label: T('Vector pre-filter Top-K'), min: 5, max: 100, visibleWhen: isRag },
                { key: 'hybridMaxResults', type: 'number', label: T('Max recall results'), min: 3, max: 50, visibleWhen: isRag },
                { key: 'ragDefaultPerTypeK', type: 'number', label: T('Default per-type quota'), min: 0, max: 50, visibleWhen: isRag },
                {
                    key: 'recallInjectPosition',
                    type: 'select',
                    label: T('Injection position'),
                    options: () => {
                        const p = viewOptions().positions || {};
                        return [
                            [p.before, 'Before Character Definitions'], [p.after, 'After Character Definitions'],
                            [p.ANTop, 'Before Author\'s Note'], [p.ANBottom, 'After Author\'s Note'],
                            [p.EMTop, 'Before Example Messages'], [p.EMBottom, 'After Example Messages'],
                            [p.atDepth, 'At Chat Depth'],
                        ].filter(([v]) => v !== undefined).map(([value, label]) => ({ value, label: T(label) }));
                    },
                    help: T('Memory Graph writes recalled memories and always-inject snapshots into managed world info entries for the main model. This setting controls where those entries are inserted (Before/After Character Definitions, Author\'s Note, Example Messages, or at a chat depth).'),
                },
                { key: 'recallInjectDepth', type: 'number', label: T('Injection depth'), min: 0, max: 10000, visibleWhen: s => Number(s.recallInjectPosition) === Number(viewOptions().positions?.atDepth) },
                {
                    key: 'recallInjectRole',
                    type: 'select',
                    label: T('Injection role'),
                    options: () => {
                        const r = viewOptions().roles || {};
                        return [[r.SYSTEM, 'System'], [r.USER, 'User'], [r.ASSISTANT, 'Assistant']]
                            .filter(([v]) => v !== undefined)
                            .map(([value, label]) => ({ value, label: T(label) }));
                    },
                    visibleWhen: s => Number(s.recallInjectPosition) === Number(viewOptions().positions?.atDepth),
                },
            ],
        },
        {
            id: 'filter',
            title: T('Tag filter'),
            collapsed: true,
            describe: () => ({ 'think-only': i18n('Only strip thinking'), 'think-and-ui': i18n('Strip thinking & status bars'), off: i18n('No tag filter') })[detectFilterMode()],
            fields: [
                { key: 'tagFilter.black', type: 'text', label: T('Tags to ignore'), placeholder: 'think, thinking', help: T('Comma-separated tag names whose content is removed before memories are extracted.') },
                { key: 'tagFilter.white', type: 'text', label: T('Tags to keep only'), help: T('When set, only the content inside these tags is read.') },
                { key: 'tagFilter.mirrorPrompt', type: 'toggle', label: T('Reuse the main prompt\'s cleanup regex') },
            ],
        },
        {
            id: 'structure',
            title: T('Memory structure'),
            collapsed: true,
            describe: () => describeMemoryTier(),
            fields: [
                {
                    key: 'schemaScope',
                    type: 'segment',
                    label: T('Applies to'),
                    options: [
                        { value: 'global', label: T('All characters') },
                        { value: 'character', label: T('This character') },
                    ],
                    disabledWhen: () => !hasCharacter(),
                },
                { key: 'schemaJson', type: 'textarea', rows: 12, label: T('Node types (JSON)'), help: T('The full list of memory node types. The graph view in the Workbench edits the same data visually.') },
            ],
        },
        {
            id: 'prompts',
            title: T('Prompts'),
            collapsed: true,
            fields: PROMPT_FIELDS.map(advancedField),
        },
        {
            id: 'runtime',
            title: T('Advanced settings'),
            collapsed: true,
            fields: [
                ...RUNTIME_FIELDS.map(advancedField),
                { key: 'lorebookEntryOrderBase', type: 'number', label: T('Memory entry order base'), min: 0, max: 100000 },
            ],
        },
        {
            id: 'data',
            title: T('Graph data'),
            collapsed: true,
            fields: [
                { type: 'button', label: T('Update now'), run: () => runFillGraph(ctx()) },
                { type: 'button', label: T('Stop'), run: () => stopMemoryExtraction() },
                {
                    type: 'button',
                    label: T('Rebuild from whole chat'),
                    run: async () => {
                        if (await confirmAction(i18n('Rebuild the memory graph of this chat from scratch?'))) await runRebuildGraph(ctx());
                    },
                },
                { type: 'button', label: T('Recompute vectors'), run: () => runVectorRecomputeForChat(ctx(), 'full'), visibleWhen: isRag },
                { type: 'button', label: T('Export graph'), run: () => exportMemoryGraph(ctx()) },
                {
                    type: 'button',
                    label: T('Import graph'),
                    run: async () => {
                        const file = await pickFile('.json,application/json');
                        if (file) await importMemoryGraphFile(ctx(), file);
                    },
                },
                {
                    type: 'button',
                    label: T('Clear this chat\'s graph'),
                    run: async () => {
                        if (await confirmAction(i18n('Clear all memories of this chat? This cannot be undone.'))) await resetMemoryGraphForChat(ctx());
                    },
                },
            ],
        },
    ],
    links: [
        {
            id: 'open-graph',
            label: T('Open Memory Graph'),
            icon: 'diagram-project',
            workspace: 'memory',
            open: { chrome: 'focused' },
            run: () => openWorkspaceInPopup(workspace, { title: i18n('Memory Graph') }),
        },
    ],
    quickTiers: {
        label: T('Memory Graph'),
        openLabel: T('Graph & tune'),
        help: T('Summarizes characters and plot events in the background every few turns so long stories stay coherent. Light cost.'),
        tiers: [
            { id: 'off', label: T('Off (Simple)'), status: T('Not enabled'), apply: () => applyMemoryTier('off') },
            { id: 'light', label: T('Thrifty'), apply: () => applyMemoryTier('light') },
            { id: 'balanced', label: T('Balanced'), apply: () => applyMemoryTier('balanced') },
            { id: 'fine', label: T('Fine'), apply: () => applyMemoryTier('fine') },
            { id: 'managed', label: T('Managed by Orchestration'), status: T('Managed by Orchestration'), hidden: true, apply: () => applyMemoryTier('managed') },
        ],
        detect: () => detectMemoryTier(),
        describe: () => describeMemoryTier(),
        facets: [
            {
                id: 'filter',
                label: T('Tag filter'),
                options: [
                    { id: 'think-only', label: T('Only strip thinking') },
                    { id: 'think-and-ui', label: T('Strip thinking & status bars') },
                    { id: 'off', label: T('No tag filter') },
                    { id: 'release', hidden: true },
                ],
                apply: (_store, option) => (option === 'release' ? releaseBuiltInStatusbarFilter() : applyFilterMode(option)),
                detect: () => detectFilterMode(),
            },
        ],
        actions: [
            {
                id: 'ignore-tags',
                label: T('Ignore extra tags'),
                validate: (value) => parseExtraTagTokens(value).length > 0,
                describe: (value) => i18nFormat('Ignore tags: ${0}', parseExtraTagTokens(value).join(', ')),
                run: (_store, value) => appendIgnoredTags(value),
            },
        ],
        capture: () => captureMemoryTiers(),
        restore: (_store, patch) => restoreMemoryTiers(patch),
        check: () => checkMemoryTiers(),
    },
    hooks: {
        wasConfiguredAtStartup: memoryWasConfiguredAtStartup,
        aiSlots: MEMORY_AI_SLOTS,
        backup: memoryBackupHook,
        presetPack: memoryPresetPackHook,
        askSnapshot: () => {
            const mg = getSettings();
            return {
                enabled: Boolean(mg.enabled),
                tier: detectMemoryTier(mg) || 'custom',
                recallMethod: String(mg.recallMethod || 'llm'),
                tagFilter: detectFilterMode(),
            };
        },
    },
});

let mounted = null;

/**
 * Registers the declaration with the Workbench, or renders the full native
 * settings drawer when the Workbench is unavailable.
 * @param {string} blockId Element id of the drawer block.
 */
export function mountMemorySettings(blockId) {
    mounted?.destroy?.();
    mounted = mountExtensionSettings(MEMORY_SETTINGS_DEF, { host: '#extensions_settings2', id: blockId });
    return mounted;
}

/** Whether the Workbench hosts these settings right now. */
export function isWorkbenchHosted() {
    return mounted?.mode === 'workbench' && Boolean(getWorkbenchApi());
}
