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
import { CONFIG_FIELDS } from './settings-fields.js';
import {
    getAdvancedScopeInfo,
    getSchemaScopeInfo,
    persistCharacterAdvancedOverridePatch,
    persistCharacterSchemaOverride,
    removeCharacterSchemaOverride,
} from './character-overrides.js';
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
    syncGenerationVisibleHistoryRuntimeRegexScripts,
} from './main.js';
import { FILTER_CHANGED_EVENT, readFilterSettings, writeFilterSettings } from './lens/filter/filter-runtime.js';
import { CADENCE_PRESETS } from './lens/settings/settings-model.js';
import { sanitizeMemoryLensLabels } from './lens/schema/schema-model.js';
import { TEMPLATES, buildTemplate } from './lens/schema/templates.js';
import { createMemoryWorkspace } from './lens/index.js';
import { createMemoryQuickTiers, wasMemoryConfiguredAtStartup } from './quick-tiers.js';
import { MEMORY_BACKUP_HOOK, MEMORY_PRESET_PACK_HOOK } from './workbench-hooks.js';
import { notifyMemorySettingsChanged, subscribeMemorySettings } from './settings-events.js';

const THINK_ONLY_BLACK = 'think, thinking';
const STATUSBAR_FILTER_BLACK = 'think, thinking, details, summary, !--, statusbar, Memory';
const DEFAULT_SCHEMA_TYPE_IDS = ['event', 'character_sheet', 'location_state', 'thread'];

const MEMORY_AI_SLOTS = Object.freeze([
    {
        id: 'memoryExtract',
        label: () => i18n('Memory Graph · Auto organize (extract)'),
        note: () => i18n('Silently summarizes characters and plot every few turns'),
        connection: { key: 'extractApiPresetName', kind: 'chat' },
        preset: { key: 'extractPresetName' },
    },
    {
        id: 'memoryRecall',
        label: () => i18n('Memory Graph · Smart recall'),
        note: () => i18n('Selects relevant past memories based on current plot'),
        connection: { key: 'recallApiPresetName', kind: 'chat' },
        preset: { key: 'recallPresetName' },
    },
    {
        id: 'memoryEmbedding',
        label: () => i18n('Memory Graph · Vector Embedding'),
        note: () => i18n('Used when Memory Graph switches to vector retrieval'),
        connection: { key: 'embeddingProfileId', kind: 'embedding' },
    },
    {
        id: 'memoryRerank',
        label: () => i18n('Memory Graph · Rerank model'),
        note: () => i18n('Refines vector retrieval ranking (optional)'),
        connection: { key: 'rerankProfileId', kind: 'rerank' },
    },
]);

const ctx = () => globalThis.Luker?.getContext?.();
const DRAWER_KEYS = new Set(MEMORY_SETTING_KEYS);
const ADVANCED_FIELDS = Object.values(CONFIG_FIELDS);
const ADVANCED_KEYS = new Set(ADVANCED_FIELDS.map(def => def.key));
const T = (text) => () => i18n(text);

function normalizeTagKeySet(rawBlack) {
    return new Set(
        String(rawBlack || '')
            .split(/[,，;\n]+/)
            .map(s => s.trim().toLowerCase())
            .filter(Boolean),
    );
}

function sameTagSet(a, b) {
    const sa = normalizeTagKeySet(a);
    const sb = normalizeTagKeySet(b);
    if (sa.size !== sb.size) return false;
    for (const item of sa) {
        if (!sb.has(item)) return false;
    }
    return true;
}

export function detectFilterMode() {
    const raw = ctx()?.extensionSettings?.memory_lens?.tagFilter;
    if (!raw || typeof raw !== 'object') return 'think-only';
    if (raw.enabled === false) return 'off';
    const presets = Array.isArray(raw.presets) ? raw.presets : [];
    const cur = presets.find(p => p && p.id === raw.active) || presets[0];
    if (!cur || String(cur.white || '').trim()) return 'custom';
    if (sameTagSet(cur.black, STATUSBAR_FILTER_BLACK)) return 'think-and-ui';
    if (sameTagSet(cur.black, THINK_ONLY_BLACK)) return 'think-only';
    return 'custom';
}

export function applyFilterMode(mode = 'think-only') {
    const c = ctx();
    if (!c?.extensionSettings) return;
    if (!c.extensionSettings.memory_lens || typeof c.extensionSettings.memory_lens !== 'object') {
        c.extensionSettings.memory_lens = {};
    }
    const lens = c.extensionSettings.memory_lens;
    const raw = lens.tagFilter;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.presets) || raw.presets.length === 0) {
        lens.tagFilter = {
            enabled: mode !== 'off',
            active: 'default',
            presets: [{
                id: 'default',
                name: i18n('Default'),
                black: mode === 'think-and-ui' ? STATUSBAR_FILTER_BLACK : THINK_ONLY_BLACK,
                white: '',
            }],
            mirrorPrompt: true,
        };
    } else if (mode === 'off') {
        raw.enabled = false;
    } else {
        raw.enabled = true;
        const cur = raw.presets.find(p => p && p.id === raw.active) || raw.presets[0];
        if (cur) {
            cur.black = mode === 'think-and-ui' ? STATUSBAR_FILTER_BLACK : THINK_ONLY_BLACK;
            cur.white = '';
        }
        if (raw.mirrorPrompt === undefined) raw.mirrorPrompt = true;
    }
    c.saveSettingsDebounced?.();
    try {
        globalThis.dispatchEvent?.(new CustomEvent(FILTER_CHANGED_EVENT));
    } catch { /* non-browser */ }
}

function describeMemoryStatus(mg = getSettings()) {
    if (!mg?.enabled) return i18n('Off');
    const updateEvery = Math.max(1, Math.floor(Number(mg.updateEvery) || 2));
    const visible = Math.max(0, Math.floor(Number(mg.llmVisibleRecentMessages) || 0));
    return [
        i18nFormat('Extract every ${0} turns', updateEvery),
        visible > 0 ? i18nFormat('Keep latest ${0} messages', visible) : i18n('Keep full history'),
    ].join(' · ');
}

function describeMemoryTier(mg = getSettings()) {
    if (!mg?.enabled) return i18n('Not enabled');
    const info = ctx() ? getSchemaScopeInfo(ctx(), mg) : null;
    const schema = normalizeNodeTypeSchema(info?.schema ?? mg?.nodeTypeSchema);
    const defaultSchema = normalizeNodeTypeSchema(getDefaultNodeTypeSchema() || null);
    const currentIds = Array.isArray(schema) ? schema.map(item => String(item?.id || '').trim()).filter(Boolean) : [];
    const defaultIds = Array.isArray(defaultSchema) && defaultSchema.length > 0
        ? defaultSchema.map(item => String(item?.id || '').trim()).filter(Boolean)
        : DEFAULT_SCHEMA_TYPE_IDS;
    const sameOrder = (a, b) => a.length === b.length && a.every((v, idx) => v === b[idx]);
    const labels = {
        default: 'General story',
        simple: 'Streamlined',
        romance: 'Romance & daily',
        adventure: 'Fantasy adventure',
        mystery: 'Mystery',
        life: 'Life simulation',
        custom: 'Custom structure',
    };
    let tplId = 'custom';
    if (!currentIds.length || sameOrder(currentIds, defaultIds)) tplId = 'default';
    else {
        for (const tpl of TEMPLATES) {
            const tplIds = ['event', ...tpl.types.map(entry => (typeof entry === 'string' ? entry : entry.id))];
            if (sameOrder(currentIds, tplIds)) {
                tplId = tpl.id;
                break;
            }
        }
    }
    return i18n(labels[tplId] || labels.custom);
}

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
    if (info.hasOverride && info.hasAvatar) {
        invalidateLatestRecallSnapshot();
        if (!await persistCharacterAdvancedOverridePatch(ctx(), info.avatar, { set: patch })) {
            throw new Error(i18n('Failed to persist character advanced override.'));
        }
        syncGenerationVisibleHistoryRuntimeRegexScripts();
        notifyMemorySettingsChanged();
        return;
    }
    await saveMemoryAdvancedSettings(ctx(), { ...info.settings, ...patch }, 'global', info.avatar);
}

async function writeSchema(types, labels = null) {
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
    if (labels !== null && context?.extensionSettings) {
        context.extensionSettings.memory_lens ||= {};
        const store = (context.extensionSettings.memory_lens.columnLabels ||= {});
        for (const key of Object.keys(store)) delete store[key];
        Object.assign(store, sanitizeMemoryLensLabels(labels));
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
        if (value === 'default') {
            await writeSchema(normalizeNodeTypeSchema(getDefaultNodeTypeSchema() || null), {});
            return;
        }
        const template = TEMPLATES.find(t => t.id === value);
        if (!template) return;
        const info = getSchemaScopeInfo(ctx(), getSettings());
        const { types, labels } = buildTemplate(template, info.schema || [], normalizeNodeTypeSchema(getDefaultNodeTypeSchema() || null));
        await writeSchema(types, labels || {});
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

const ENUM_VALUE_LABELS = Object.freeze({
    extractMode: Object.freeze({
        oneshot: 'One-shot (full graph input)',
        crawl: 'Crawl (LLM-explored local slice)',
    }),
});

function advancedField(def) {
    const base = { key: def.key, label: T(def.label), help: T(def.summary) };
    if (def.kind === 'int') return { ...base, type: 'number', min: def.min, max: def.max, step: 1 };
    if (def.kind === 'bool') return { ...base, type: 'toggle' };
    if (def.kind === 'enum') {
        const labels = ENUM_VALUE_LABELS[def.key] || {};
        return {
            ...base,
            type: 'select',
            options: def.values.map(v => ({ value: v, label: labels[v] ? T(labels[v]) : v })),
        };
    }
    return { ...base, type: 'textarea', rows: 6 };
}

const CADENCE_KEYS = new Set(['updateEvery', 'extractBatchTurns', 'extractContextTurns', 'extractExcludeRecentTurns', 'llmVisibleRecentMessages']);
const PROMPT_FIELDS = ADVANCED_FIELDS.filter(def => def.kind === 'text');
const EXTRACTION_FIELDS = ADVANCED_FIELDS.filter(def => def.kind !== 'text' && def.group === 'extraction' && !CADENCE_KEYS.has(def.key));
const RECALL_ADV_FIELDS = ADVANCED_FIELDS.filter(def => def.kind !== 'text' && def.group === 'recall' && def.key !== 'llmVisibleRecentMessages');
const RUNTIME_FIELDS = ADVANCED_FIELDS.filter(def => def.kind !== 'text' && (def.group === 'runtime' || def.group === 'query_rewrite'));

async function pickFile(accept) {
    return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = accept;
        let settled = false;
        const finish = (file) => {
            if (settled) return;
            settled = true;
            resolve(file);
        };
        input.addEventListener('change', () => finish(input.files?.[0] || null), { once: true });
        input.addEventListener('cancel', () => finish(null), { once: true });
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
    status: (s) => describeMemoryStatus({ ...getSettings(), ...(advancedInfo().settings || {}), enabled: s.enabled }),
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
                    help: T('LLM recall lets a model pick memories, while vector recall uses an embedding model and is cheaper on long graphs.'),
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
                    options: () => [
                        { value: 'default', label: () => i18n('General story (Default)') },
                        ...TEMPLATES.map(t => ({ value: t.id, label: t.name })),
                    ],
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
                { key: 'extractPresetName', type: 'preset-ref', label: T('Extract preset (params + prompt)'), builtin: 'plugin-only' },
                { key: 'recallApiPresetName', type: 'connection-profile', label: T('Recall API preset (Connection profile)'), emptyLabel: () => i18n('Follow Background Helper API'), visibleWhen: s => !isRag(s) },
                { key: 'recallPresetName', type: 'preset-ref', label: T('Recall preset (params + prompt)'), builtin: 'plugin-only', visibleWhen: s => !isRag(s) },
                { key: 'embeddingProfileId', type: 'connection-profile', profileKind: 'embedding', label: T('Embedding profile'), emptyLabel: () => i18n('Not configured'), visibleWhen: isRag },
                { key: 'ragUseRerank', type: 'toggle', label: T('Enable rerank'), visibleWhen: isRag, help: T('Rerankers may rank context-relevant roleplay memories lower. Compare recall with rerank off and on before keeping it enabled.') },
                { key: 'rerankProfileId', type: 'connection-profile', profileKind: 'rerank', label: T('Rerank profile'), emptyLabel: () => i18n('Not configured'), visibleWhen: s => isRag(s) && Boolean(s.ragUseRerank) },
                { key: 'ragUseQueryRewrite', type: 'toggle', label: T('Enable query rewrite (extra LLM call)'), visibleWhen: isRag },
                { key: 'ragRewriteApiPresetName', type: 'connection-profile', label: T('Query rewrite API preset (Connection profile)'), emptyLabel: () => i18n('Follow Background Helper API'), visibleWhen: s => isRag(s) && Boolean(s.ragUseQueryRewrite) },
                { key: 'ragRewriteLlmPresetName', type: 'preset-ref', label: T('Query rewrite prompt preset'), builtin: 'plugin-only', visibleWhen: s => isRag(s) && Boolean(s.ragUseQueryRewrite) },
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
                { key: 'ragDefaultPerTypeK', type: 'number', label: T('Default per-type quota'), min: 0, visibleWhen: isRag },
                { key: 'ragScoreThreshold', type: 'number', label: T('Min similarity threshold (0 = off)'), min: 0, max: 1, step: 0.05, visibleWhen: isRag, help: T('Minimum vector similarity score required for a node to enter RAG recall. Set to 0 to disable filtering — cosine score scales differ across embedding models.') },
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
            describe: () => ({ 'think-only': i18n('Only strip thinking'), 'think-and-ui': i18n('Strip thinking & status bars'), off: i18n('No tag filter') })[detectFilterMode()] || i18n('Custom filter active'),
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
            fields: PROMPT_FIELDS.flatMap(def => [
                advancedField(def),
                {
                    type: 'button',
                    label: T('Reset to default'),
                    run: ({ store }) => store.set(def.key, def.defaultValue),
                },
            ]),
        },
        {
            id: 'runtime',
            title: T('Advanced settings'),
            collapsed: true,
            fields: [
                ...RUNTIME_FIELDS.map(advancedField),
                { key: 'lorebookEntryOrderBase', type: 'number', label: T('Memory entry order base'), min: 100, max: 100000 },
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
        {
            id: 'memory-preset-pack',
            label: T('Preset pack'),
            icon: 'box-archive',
            run: () => {
                const wb = getWorkbenchApi();
                if (typeof wb?.openPresetPackModal === 'function') {
                    return wb.openPresetPackModal({ kind: 'memory' });
                }
                globalThis.toastr?.info?.(i18n('Workbench is required to open the Preset Pack manager.'));
                return null;
            },
        },
    ],
    quickTiers: createMemoryQuickTiers({
        detectFilterMode,
        applyFilterMode,
        describeMemoryStatus,
    }),
    hooks: {
        aiSlots: MEMORY_AI_SLOTS,
        wasConfiguredAtStartup: wasMemoryConfiguredAtStartup,
        backup: MEMORY_BACKUP_HOOK,
        presetPack: MEMORY_PRESET_PACK_HOOK,
        askSnapshot: () => {
            const mg = getSettings();
            return {
                enabled: Boolean(mg.enabled),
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
