// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Everything the workbench reads from (and writes to) Luker core via
// Luker.getContext() and registered platform providers (AskProvider,
// SuggestRuleProvider, IterateTarget). Zero direct extension imports.

import {
    BUILTIN_PRESET_REFS,
    getBuiltinPresetSync,
    isBuiltinPresetRef,
    isCurrentPresetSentinel,
} from '../../lib/builtin-presets.js';
import { isFileInliningAllowed, isImageInliningAllowed } from '../../lib/media-inlining.js';
import { normalizeToolCallRetryMax } from '../../lib/iter-tool-calling.js';
import { subscribeBindingLifecycle, syncNamedBinding } from '../../lib/binding-lifecycle.js';
import { accountLocalStorage } from '../../lens-shared/current-account.js';
import { normalizeRequestId } from '../../lib/request-inspector-tools.js';
import { readGlobalNotificationSettings } from '../../lib/system-notification.js';
import { i18n, i18nFormat } from './i18n.js';
import {
    WORKBENCH_AGENT_REQUEST_SOURCE,
    askSystemPrompt,
    normalizeWorkbenchSkillsConfig,
    resolveWorkbenchVisibleSkills,
} from './model/ask.js';
import { DEFAULT_CONTEXT_BUDGET, DEFAULT_RESPONSE_RESERVE, isContextOverflowError } from './model/compaction.js';
import { sanitizeCustomTools, seedDefaultCustomToolsIfNeeded } from './model/custom-tools.js';
import { buildBudget } from './model/budget.js';
import { SourceError } from '../../lens-shared/model/errors.js';
import { attribute } from '../../lib/request-attribution.js';
import { migrateLegacyPluginIterationAi } from '../../lens-shared/model/workbench-ai-migration.js';
import { createSessionStore } from './model/sessions.js';
import { runRules } from './model/suggest.js';
import { defaultRegistry, resolveUiMode } from './registry.js';
import {
    applyModule,
    describeModules,
    hasRunPanelProducer,
    listAiSlots,
    listFeatureSwitches,
    moduleAlerts,
    setFunctionCalling as setCoreFunctionCalling,
    toggleFeatureSwitch,
    writeAiSlot,
} from './model/modules.js';

async function persistAndNotifyAsync(ctx, registry = defaultRegistry) {
    if (typeof ctx?.saveSettings === 'function') {
        const outcome = await ctx.saveSettings();
        if (outcome && typeof outcome === 'object' && outcome.ok === false && outcome.status !== 'deferred') {
            throw new Error(String(outcome.error || outcome.message || outcome.status || i18n('Failed to save the settings')));
        }
    } else {
        ctx?.saveSettingsDebounced?.();
    }
    registry?.notify?.();
}

function persistAndNotify(ctx, registry = defaultRegistry) {
    ctx?.saveSettingsDebounced?.();
    registry?.notify?.();
}

const SETTINGS_KEY = 'workbench';
const LEGACY_SETTINGS_KEY = 'luker_workbench';
const ENTRY_MODES = new Set(['topbar', 'pill', 'menu']);

export { SourceError };

export const getContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

/** State-backed session store (routed by scope). */
export function createSessions(ctx = null) {
    return createSessionStore(ctx ? () => ctx : () => getContext());
}

/** Where change history is kept: this browser, per signed-in account. */
export const historyStorage = () => accountLocalStorage();

/** Current character (null in group chats or when none is open). */
export function currentCharacter(ctx = getContext()) {
    if (!ctx || ctx.groupId) return null;
    const c = ctx.characters?.[ctx.characterId];
    return c?.avatar ? { avatar: String(c.avatar), name: String(c.name || c.data?.name || ''), index: Number(ctx.characterId) } : null;
}

function validChatTarget(t) {
    if (!t || typeof t !== 'object') return null;
    if (t.is_group === true && typeof t.id === 'string' && t.id) return { is_group: true, id: t.id };
    if (t.is_group !== true && typeof t.avatar_url === 'string' && t.avatar_url && typeof t.file_name === 'string' && t.file_name) {
        return {
            is_group: false,
            avatar_url: t.avatar_url,
            file_name: t.file_name,
            ...(typeof t.char_name === 'string' && t.char_name ? { char_name: t.char_name } : {}),
        };
    }
    return null;
}

function chatInfo(ctx) {
    const chatId = ctx.getCurrentChatId?.();
    const character = currentCharacter(ctx);
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    let label = '';
    if (ctx.groupId) label = (ctx.groups || []).find(g => String(g.id) === String(ctx.groupId))?.name || i18n('Group chat');
    else label = character?.name || '';
    const resolvedTarget = validChatTarget(ctx.resolveChatStateTarget?.());
    const target = resolvedTarget || (ctx.groupId && chatId
        ? { is_group: true, id: String(chatId) }
        : (character?.avatar && chatId ? { is_group: false, avatar_url: character.avatar, file_name: String(chatId) } : null));
    return { chatId: chatId ? String(chatId) : '', label, character, floors: chat.length, group: Boolean(ctx.groupId), target };
}

// ---------------------------------------------------------------------------
// Settings (follow the account: extensionSettings.workbench)
// ---------------------------------------------------------------------------

export const DEFAULT_SETTINGS = {
    uiMode: 'advanced',
    entryMode: 'topbar',
    ai: {
        default: { connection: '', preset: '' },
        ask: { connection: '', preset: '' },
    },
    rules: {},
    dismissed: {},
    ask: {
        systemPrompt: '',
    },
    skills: {
        visible: ['*'],
        deny: [],
    },
    customTools: [],
    seededDefaultCustomTools: false,
    hotkey: 'alt+w',
    defaultSize: 'small',
    backgroundSystemNotification: true,
};

const clone = (value) => (value == null ? value : JSON.parse(JSON.stringify(value)));

function merge(base, extra) {
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return clone(base);
    const out = clone(base);
    for (const [k, v] of Object.entries(extra)) {
        out[k] = base[k] && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v;
    }
    return out;
}

function normalizeEntryModeFromRaw(raw) {
    if (ENTRY_MODES.has(raw?.entryMode)) return raw.entryMode;
    if (raw?.pill === true) return 'pill';
    if (raw && raw.pill === false) return 'menu';
    return 'topbar';
}

export function readSettings(ctx = getContext()) {
    const ext = ctx?.extensionSettings || {};
    let shouldSave = false;
    if (ctx?.extensionSettings) {
        const { mutated } = migrateLegacyPluginIterationAi(ctx.extensionSettings);
        if (mutated) shouldSave = true;
    }
    const hasLegacyKey = Boolean(ctx?.extensionSettings && Object.hasOwn(ext, LEGACY_SETTINGS_KEY));
    const raw = ext[SETTINGS_KEY] ?? ext[LEGACY_SETTINGS_KEY];
    const hasLegacyPill = Boolean(raw && typeof raw === 'object' && Object.hasOwn(raw, 'pill'));
    const hasLegacyAllowEdits = Boolean(raw?.ask && typeof raw.ask === 'object' && Object.hasOwn(raw.ask, 'allowEdits'));
    if (ctx?.extensionSettings && (hasLegacyKey || hasLegacyPill || hasLegacyAllowEdits)) {
        const legacyRaw = ext[LEGACY_SETTINGS_KEY];
        const currentRaw = ext[SETTINGS_KEY];
        const migrated = {
            ...(legacyRaw && typeof legacyRaw === 'object' && !Array.isArray(legacyRaw) ? clone(legacyRaw) : {}),
            ...(currentRaw && typeof currentRaw === 'object' && !Array.isArray(currentRaw) ? clone(currentRaw) : {}),
        };
        migrated.entryMode = normalizeEntryModeFromRaw(raw);
        delete migrated.pill;
        if (migrated.ask && typeof migrated.ask === 'object' && Object.hasOwn(migrated.ask, 'allowEdits')) {
            delete migrated.ask.allowEdits;
        }
        ext[SETTINGS_KEY] = migrated;
        delete ext[LEGACY_SETTINGS_KEY];
        shouldSave = true;
    }
    const effectiveRaw = ext[SETTINGS_KEY] ?? raw;
    const seededInfo = seedDefaultCustomToolsIfNeeded(effectiveRaw);
    if (ctx?.extensionSettings && (!effectiveRaw || effectiveRaw.seededDefaultCustomTools !== true || seededInfo.seeded)) {
        const baseObj = effectiveRaw && typeof effectiveRaw === 'object' && !Array.isArray(effectiveRaw)
            ? clone(effectiveRaw)
            : {};
        baseObj.customTools = seededInfo.customTools;
        baseObj.seededDefaultCustomTools = true;
        ext[SETTINGS_KEY] = baseObj;
        shouldSave = true;
    }
    if (shouldSave) {
        ctx.saveSettingsDebounced?.();
    }
    const finalRaw = ext[SETTINGS_KEY] ?? effectiveRaw;
    const merged = merge(DEFAULT_SETTINGS, finalRaw);
    merged.skills = normalizeWorkbenchSkillsConfig(finalRaw?.skills);
    merged.customTools = seededInfo.customTools;
    merged.seededDefaultCustomTools = seededInfo.seededDefaultCustomTools;
    merged.uiMode = resolveUiMode(ctx);
    merged.entryMode = normalizeEntryModeFromRaw(finalRaw);
    merged.backgroundSystemNotification = finalRaw?.backgroundSystemNotification !== false;
    delete merged.pill;
    if (merged.ask && Object.hasOwn(merged.ask, 'allowEdits')) {
        delete merged.ask.allowEdits;
    }
    return merged;
}

export function writeSettings(next, ctx = getContext()) {
    if (!ctx?.extensionSettings) return false;
    const copy = clone(next) || {};
    if (copy.ask && typeof copy.ask === 'object' && Object.hasOwn(copy.ask, 'allowEdits')) {
        delete copy.ask.allowEdits;
    }
    copy.skills = normalizeWorkbenchSkillsConfig(copy.skills);
    copy.customTools = sanitizeCustomTools(copy.customTools);
    copy.seededDefaultCustomTools = copy.seededDefaultCustomTools === true || copy.customTools.length > 0;
    copy.uiMode = copy.uiMode === 'simple' ? 'simple' : 'advanced';
    copy.entryMode = normalizeEntryModeFromRaw(copy);
    copy.backgroundSystemNotification = copy.backgroundSystemNotification !== false;
    delete copy.pill;
    delete ctx.extensionSettings[LEGACY_SETTINGS_KEY];
    ctx.extensionSettings[SETTINGS_KEY] = copy;
    ctx.saveSettingsDebounced?.();
    return true;
}

// ---------------------------------------------------------------------------
// Snapshot for the overview + suggestions
// ---------------------------------------------------------------------------

async function budgetPart(memoryTokens = 0) {
    try {
        const params = await getContext()?.getLastItemizedPromptParams?.();
        if (!params) return null;
        return buildBudget(params, { memory: memoryTokens });
    } catch (err) {
        console.error('[workbench] failed to load prompt budget:', err);
        return null;
    }
}

function presetPart(ctx) {
    const live = ctx.presets?.getLive?.('openai');
    if (!live) return null;
    const body = live.body && typeof live.body === 'object' ? live.body : {};
    const promptOrder = Array.isArray(body.prompt_order) ? body.prompt_order : [];
    const order = promptOrder.find(o => Number(o?.character_id) === 100001) || promptOrder[0];
    const enabledIds = new Set((Array.isArray(order?.order) ? order.order : []).filter(o => o?.enabled).map(o => o.identifier));
    const prompts = (Array.isArray(body.prompts) ? body.prompts : [])
        .filter(p => p && !p.marker)
        .map(p => ({ id: p.identifier, name: p.name || p.identifier, text: String(p.content || ''), enabled: enabledIds.has(p.identifier) }));
    return {
        name: live.ref?.name || ctx.chatCompletionSettings?.preset_settings_openai || '',
        ref: live.ref ? clone(live.ref) : null,
        prompts,
        enabled: prompts.filter(p => p.enabled).length,
    };
}

function cardPart(ctx, chat) {
    const c = chat.character;
    if (!c) return { name: '', pending: 0 };
    const full = ctx.characters?.[c.index] || {};
    const books = new Set();
    const main = String(full.data?.extensions?.world ?? '').trim();
    if (main) books.add(main);
    const chatWorlds = typeof ctx.chatWorldInfo?.getNames === 'function'
        ? ctx.chatWorldInfo.getNames()
        : ctx.chatMetadata?.world_info;
    const extraWorlds = Array.isArray(chatWorlds)
        ? chatWorlds
        : (chatWorlds ? [chatWorlds] : []);
    for (const extra of extraWorlds) {
        const name = String(extra ?? '').trim();
        if (name) books.add(name);
    }
    return { name: c.name, avatar: c.avatar, books: [...books], pending: 0 };
}

function worldPart(ctx, card) {
    const rawGlobal = ctx.chatWorldInfo?.globalSelection;
    const global = rawGlobal && typeof rawGlobal[Symbol.iterator] === 'function'
        ? [...rawGlobal].map(String).filter(Boolean)
        : [];
    return { global, character: card?.books || [] };
}

function variablesPart(ctx) {
    const count = Object.keys(ctx?.chatMetadata?.variables || {}).length;
    const opFloors = (Array.isArray(ctx?.chat) ? ctx.chat : [])
        .filter(m => Array.isArray(m?.extra?.var_ops) && m.extra.var_ops.length > 0)
        .length;
    return { count, opFloors };
}

function regexPart(ctx) {
    const disabled = Array.isArray(ctx?.extensionSettings?.disabledExtensions)
        && ctx.extensionSettings.disabledExtensions.includes('regex');
    let enabledCount = null;
    if (!disabled && typeof ctx?.regex?.getScripts === 'function') {
        try {
            enabledCount = (ctx.regex.getScripts({ allowedOnly: true }) || []).filter(s => s && !s.disabled).length;
        } catch (err) {
            console.error('[workbench] failed to read regex scripts:', err);
            enabledCount = null;
        }
    }
    return { disabled, enabledCount };
}

export function connectionName(ctx = getContext()) {
    const sel = typeof document !== 'undefined' ? document.getElementById('connection_profiles') : null;
    const text = sel?.selectedOptions?.[0]?.textContent?.trim();
    if (text && sel.value) return text;
    return String(ctx?.chatCompletionSettings?.chat_completion_source || '');
}

async function collectProviderSnapshots(ctx, registry = defaultRegistry) {
    const providers = {};
    let memory = null;
    let orch = null;
    let memoryTokens = 0;

    for (const p of registry.getAskProviders({ enabledOnly: true, ctx })) {
        if (typeof p.getSnapshot !== 'function') continue;
        try {
            const snap = await p.getSnapshot(ctx);
            if (!snap) continue;
            providers[p.id] = snap;
            if (Number.isFinite(Number(snap.core))) memoryTokens += Number(snap.core);
            if (p.id === 'memory' || p.id === 'memory-graph') memory = snap;
            if (p.id === 'orch' || p.id === 'orchestrator') orch = snap;
        } catch (err) {
            console.warn(`[workbench] AskProvider snapshot failed for "${p.id}":`, err);
        }
    }
    return { providers, memory, orch, memoryTokens };
}

/**
 * @returns {Promise<{ chat, providers, memory, orch, budget, preset, card, world, variables, regex, connection, at } | null>}
 */
export async function loadSnapshot(registry = defaultRegistry) {
    const ctx = getContext();
    if (!ctx || !Array.isArray(ctx.chat) || !Array.isArray(ctx.characters)) return null;
    const chat = chatInfo(ctx);
    const { providers, memory, orch, memoryTokens } = await collectProviderSnapshots(ctx, registry);
    const budget = chat.chatId && chat.floors > 0 ? await budgetPart(memoryTokens) : null;
    if (budget && memory?.coreHistory) budget.memoryHistory = memory.coreHistory;
    const card = cardPart(ctx, chat);
    return {
        chat,
        providers,
        memory,
        orch,
        budget,
        preset: presetPart(ctx),
        card,
        world: worldPart(ctx, card),
        variables: variablesPart(ctx),
        regex: regexPart(ctx),
        connection: connectionName(ctx),
        at: Date.now(),
    };
}

function syncWorkbenchAiField(ctx, field, matcher, nextValue) {
    const ext = ctx?.extensionSettings;
    if (!ext || typeof ext !== 'object') return 0;
    const roots = [ext[SETTINGS_KEY]?.ai, ext[LEGACY_SETTINGS_KEY]?.ai].filter(
        (bag) => bag && typeof bag === 'object' && !Array.isArray(bag),
    );
    if (!roots.length) return 0;
    let updated = 0;
    const visitBag = (bag) => {
        for (const [k, slotObj] of Object.entries(bag)) {
            if (!slotObj || typeof slotObj !== 'object' || Array.isArray(slotObj)) continue;
            if (syncNamedBinding(slotObj, field, matcher, nextValue)) {
                updated++;
            }
            if (k === 'targets') visitBag(slotObj);
        }
    };
    for (const root of roots) visitBag(root);
    return updated;
}

/**
 * Keeps Workbench's own AI bindings (`workbench.ai`, including Q&A and
 * target overrides) in sync with Connection Manager and Preset Manager
 * rename/delete events. Extension-owned settings are synchronized by each
 * extension itself.
 */
export function subscribeWorkbenchBindingLifecycle(ctx = getContext(), registry = defaultRegistry) {
    if (!ctx?.eventSource || !ctx?.eventTypes) return () => {};
    const syncAndPersist = (field, matcher, nextValue) => {
        const liveCtx = getContext() || ctx;
        const changed = syncWorkbenchAiField(liveCtx, field, matcher, nextValue);
        if (changed > 0) {
            persistAndNotify(liveCtx, registry);
        }
    };
    return subscribeBindingLifecycle(ctx.eventSource, ctx.eventTypes, {
        onChatConnectionRenamed: ({ oldName, newName }) => syncAndPersist('connection', oldName, newName),
        onPresetRenamed: ({ oldName, newName }) => syncAndPersist('preset', oldName, newName),
    });
}

/** Subscribes to the Luker events that should refresh the window. */
export function subscribe(onChange) {
    const ctx = getContext();
    if (!ctx?.eventSource || !ctx?.eventTypes) return () => {};
    const names = [
        'CHAT_CHANGED',
        'GENERATION_ENDED',
        'MESSAGE_DELETED',
        'SETTINGS_UPDATED',
        'ITEMIZED_PROMPTS_SAVED',
        'OAI_PRESET_CHANGED_AFTER',
        'PRESET_CHANGED',
        'PRESET_DELETED',
        'PRESET_RENAMED',
        'PRESET_GROUPS_CHANGED',
        'CHARACTER_EDITED',
        'CONNECTION_PROFILE_LOADED',
        'CONNECTION_PROFILE_CREATED',
        'CONNECTION_PROFILE_DELETED',
        'CONNECTION_PROFILE_UPDATED',
    ];
    const offs = [];
    for (const name of names) {
        const type = ctx.eventTypes[name];
        if (!type) continue;
        const handler = (...args) => onChange(name, ...args);
        ctx.eventSource.on(type, handler);
        offs.push(() => ctx.eventSource.removeListener?.(type, handler) ?? ctx.eventSource.off?.(type, handler));
    }
    return () => { for (const off of offs.splice(0)) off(); };
}

// ---------------------------------------------------------------------------
// AI connections (shared by Ask and AI iteration)
// ---------------------------------------------------------------------------

export function listOpenAIPresetNames(ctx = getContext()) {
    const refs = ctx?.presets?.list?.('openai');
    if (Array.isArray(refs) && refs.length) {
        return [...new Set(refs.map(r => String(r?.name || r || '').trim()).filter(Boolean))];
    }
    const names = ctx?.getPresetManager?.('openai')?.getAllPresets?.();
    return Array.isArray(names) ? [...new Set(names.map(n => String(n || '').trim()).filter(Boolean))] : [];
}

export async function saveOpenAIPreset(name, preset, opts = {}, ctx = getContext()) {
    const cleanName = String(name || '').trim();
    if (!cleanName) {
        throw new Error(i18n('Preset name cannot be empty.'));
    }
    if (!preset || typeof preset !== 'object' || Array.isArray(preset)) {
        throw new Error(i18n('Preset must be a JSON object.'));
    }
    const manager = ctx?.getPresetManager?.('openai');
    if (!manager || typeof manager.savePreset !== 'function') {
        throw new Error(i18n('OpenAI preset manager is unavailable.'));
    }
    await manager.savePreset(cleanName, preset, { ...(opts && typeof opts === 'object' ? opts : {}), select: false });
    return { saved: true, name: cleanName };
}

export async function listAiChoices() {
    const ctx = getContext();
    const errors = {};
    let connections = [];
    let presets = [];

    try {
        const profiles = ctx?.connectionProfiles?.list?.() || [];
        connections = [...new Set(profiles.map(p => String(p?.name || '').trim()).filter(Boolean))];
    } catch (err) {
        errors.connections = String(err?.message || err);
        connections = [];
    }

    try {
        presets = listOpenAIPresetNames(ctx);
    } catch (err) {
        errors.presets = String(err?.message || err);
        presets = [];
    }

    const cmState = getConnectionManagerApi(ctx)?.getState?.() || {};
    const auxiliary = {
        connection: String(cmState.auxiliaryProfile || '').trim(),
        preset: String(cmState.auxiliaryPreset || '').trim(),
    };

    return {
        connections,
        presets,
        auxiliary,
        currentConnection: connectionName(ctx),
        builtinToolCleanId: BUILTIN_PRESET_REFS.pluginOnly,
        errors,
    };
}

/** 解析工作台各角色的实际 AI 目标：单目标覆写 -> 工作台共用 -> 全局后台辅助模型 -> 官方内置 plugin-only 预设。 */
export function aiTarget(role, settings = readSettings(), ctx = getContext()) {
    const own = settings.ai?.[role] || {};
    const def = settings.ai?.default || {};
    if (typeof ctx?.resolveTaskAi !== 'function') {
        throw new SourceError('unavailable', i18n('Luker context is unavailable'));
    }
    const resolved = ctx.resolveTaskAi({
        role: 'auxiliary',
        ownConnection: own.connection || '',
        ownPreset: own.preset || '',
        fallbackConnection: def.connection || '',
        fallbackPreset: def.preset || '',
    });
    return {
        apiPresetName: String(resolved?.apiPresetName || '').trim(),
        llmPresetName: String(resolved?.llmPresetName || '').trim(),
    };
}

const ROLE_SETTINGS_LOOKUP = Object.freeze({
    memory: Object.freeze({ defId: 'memory-graph', extKey: 'memory_graph' }),
    memory_graph: Object.freeze({ defId: 'memory-graph', extKey: 'memory_graph' }),
    orch: Object.freeze({ defId: 'orchestrator', extKey: 'orchestrator' }),
    'card-app-studio': Object.freeze({ defId: 'card-app', extKey: 'card_app' }),
    sd: Object.freeze({ defId: 'stable-diffusion', extKey: 'sd' }),
});

function resolveRoleRunnerSettings(role, ctx, registry = defaultRegistry) {
    const key = String(role || '').trim();
    const mapped = ROLE_SETTINGS_LOOKUP[key] || null;
    const def = (mapped && registry?.getSettingsDef?.(mapped.defId))
        || registry?.getSettingsDefs?.()?.find(d => d?.workspace === key || d?.id === key)
        || null;
    const readFromDef = (field) => {
        if (!def?.store || typeof def.store.get !== 'function') return undefined;
        try {
            return def.store.get(field);
        } catch {
            return undefined;
        }
    };
    const extBucket = ctx?.extensionSettings?.[mapped?.extKey || key];
    const rawRetry = readFromDef('toolCallRetryMax') ?? extBucket?.toolCallRetryMax;
    const rawRpm = readFromDef('rpmLimit') ?? extBucket?.rpmLimit;
    const out = {
        toolCallRetryMax: normalizeToolCallRetryMax(rawRetry, 2),
    };
    if (rawRpm !== undefined && rawRpm !== null && String(rawRpm).trim() !== '') {
        const parsedRpm = Number(rawRpm);
        if (Number.isFinite(parsedRpm)) {
            out.rpmLimit = Math.max(0, Math.floor(parsedRpm));
        }
    }
    return out;
}

/** System prompt each role uses, for the settings page: { from, custom, text }. */
export async function promptInfo(role, registry = defaultRegistry) {
    const ctx = getContext();
    if (role === 'ask') {
        const settings = readSettings(ctx);
        const customOverride = String(settings.ask?.systemPrompt || '').trim();
        const visibleSkills = await resolveWorkbenchVisibleSkills(ctx, settings);
        return {
            from: i18n('Workbench built-in'),
            custom: Boolean(customOverride),
            text: askSystemPrompt(customOverride, visibleSkills),
        };
    }
    for (const entry of registry.getAskProviders()) {
        if (entry.id === role && typeof entry.promptInfo === 'function') {
            return entry.promptInfo(ctx);
        }
    }
    return { from: i18n('Not available yet'), custom: false, text: '' };
}

/**
 * Resolves the active context budget (`maxContext`, `maxTokens`) and media
 * capabilities (`acceptsImages`, `acceptsFiles`) for the Workbench Agent from
 * its effective preset and connection profile (never silently falling back to
 * the main RP chat's `chatCompletionSettings` when a built-in or named preset
 * is selected).
 */
export function resolveAskBudget(ctx = getContext()) {
    let maxContext = DEFAULT_CONTEXT_BUDGET;
    let maxTokens = DEFAULT_RESPONSE_RESERVE;
    let acceptsImages = true;
    let acceptsFiles = false;
    if (!ctx || typeof ctx !== 'object') {
        return { maxContext, maxTokens, acceptsImages, acceptsFiles };
    }

    const target = typeof ctx.resolveTaskAi === 'function'
        ? aiTarget('ask', readSettings(ctx), ctx)
        : { apiPresetName: '', llmPresetName: '' };
    const presetName = String(target.llmPresetName || '').trim();

    let body = null;
    if (isBuiltinPresetRef(presetName)) {
        body = ctx.presets?.builtins?.getSync?.(presetName)
            ?? getBuiltinPresetSync(presetName)
            ?? {
                openai_max_context: DEFAULT_CONTEXT_BUDGET,
                openai_max_tokens: DEFAULT_RESPONSE_RESERVE,
                media_inlining: true,
            };
    } else if (presetName && !isCurrentPresetSentinel(presetName)) {
        body = ctx.presets?.getStored?.({ collection: 'openai', name: presetName })?.body ?? null;
    } else {
        body = ctx.presets?.getLive?.('openai')?.body ?? ctx.chatCompletionSettings ?? null;
    }

    if (body && typeof body === 'object') {
        const rawCtx = Number(body.openai_max_context);
        const rawTok = Number(body.openai_max_tokens);
        if (Number.isFinite(rawCtx) && rawCtx > 0) maxContext = rawCtx;
        if (Number.isFinite(rawTok) && rawTok >= 0) maxTokens = rawTok;
    }

    const mediaInlining = body && body.media_inlining !== undefined
        ? Boolean(body.media_inlining)
        : (ctx.chatCompletionSettings && typeof ctx.chatCompletionSettings.media_inlining === 'boolean'
            ? ctx.chatCompletionSettings.media_inlining
            : true);

    if (!mediaInlining) {
        acceptsImages = false;
        acceptsFiles = false;
    } else {
        const defaultApi = String(ctx.mainApi || 'openai').trim() || 'openai';
        const resolvedProfile = target.apiPresetName && typeof ctx.connectionProfiles?.resolve === 'function'
            ? ctx.connectionProfiles.resolve({
                profileName: target.apiPresetName,
                defaultSource: ctx.chatCompletionSettings?.chat_completion_source || '',
                defaultApi,
            })
            : null;
        const effectiveMainApi = String(resolvedProfile?.requestApi || defaultApi).trim() || 'openai';
        const mergedSettings = {
            ...(ctx.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object' ? ctx.chatCompletionSettings : {}),
            ...(body && typeof body === 'object' ? body : {}),
            ...(resolvedProfile?.apiSettingsOverride && typeof resolvedProfile.apiSettingsOverride === 'object'
                ? resolvedProfile.apiSettingsOverride
                : {}),
            media_inlining: true,
        };
        if (effectiveMainApi !== 'openai' || mergedSettings.chat_completion_source) {
            acceptsImages = isImageInliningAllowed({
                mainApi: effectiveMainApi,
                settings: mergedSettings,
            });
            acceptsFiles = isFileInliningAllowed({
                mainApi: effectiveMainApi,
                settings: mergedSettings,
            });
        } else {
            acceptsImages = true;
            acceptsFiles = true;
        }
    }

    return { maxContext, maxTokens, acceptsImages, acceptsFiles };
}

/**
 * One model call with tools.
 * @returns {Promise<{ text: string, calls: { id: string, name: string, args: object }[], usage?: object | null, reasoning?: string, reasoningBlocks?: any[], reasoningDetails?: any[] }>}
 */
export async function aiRequest(role, { messages, tools = [], signal = null, activity = undefined, requestSource = undefined }) {
    const ctx = getContext();
    if (!ctx) throw new SourceError('unavailable', i18n('Luker context is unavailable'));
    if (!tools.length) throw new SourceError('bad-call', i18n('An AI call needs at least one tool'));
    const runnerFn = ctx.iterationLibrary?.runner?.requestToolTurn
        || (await import('../../iteration-library/runner.js')).requestToolTurn;
    const isAsk = role === 'ask';
    const effectiveSource = requestSource !== undefined
        ? requestSource
        : (isAsk ? WORKBENCH_AGENT_REQUEST_SOURCE : undefined);
    const runnerSettings = resolveRoleRunnerSettings(role, ctx, defaultRegistry);
    const result = await runnerFn(ctx, runnerSettings, {
        taskMessages: messages,
        runtimeWorldInfo: null,
        ...aiTarget(role),
        tools,
        abortSignal: signal,
        ...(isAsk ? { includeCharacterCard: false, isNonRetryableError: isContextOverflowError } : {}),
        ...(effectiveSource !== undefined ? { requestSource: effectiveSource } : {}),
        ...(activity !== undefined ? { activity } : {}),
    });
    const calls = (Array.isArray(result?.toolCalls) ? result.toolCalls : []).map((c, i) => {
        const callSig = typeof c?.signature === 'string' && c.signature.length > 0
            ? c.signature
            : (typeof c?.raw?.signature === 'string' && c.raw.signature.length > 0
                ? c.raw.signature
                : (typeof c?.raw?.thoughtSignature === 'string' && c.raw.thoughtSignature.length > 0 ? c.raw.thoughtSignature : undefined));
        const callExtra = c?.extra_content && typeof c.extra_content === 'object'
            ? structuredClone(c.extra_content)
            : (c?.raw?.extra_content && typeof c.raw.extra_content === 'object' ? structuredClone(c.raw.extra_content) : undefined);
        const args = c && Object.hasOwn(c, 'args') && c.args !== undefined ? c.args : {};
        return {
            id: String(c?.id || `wb_${Date.now().toString(36)}_${i}`),
            name: String(c?.name || ''),
            args,
            ...(callSig ? { signature: callSig } : {}),
            ...(callExtra ? { extra_content: callExtra } : {}),
        };
    });
    const reasoning = typeof result?.reasoning === 'string' && result.reasoning.length > 0 ? result.reasoning : '';
    const signature = typeof result?.signature === 'string' && result.signature.length > 0 ? result.signature : undefined;
    const reasoningBlocks = Array.isArray(result?.reasoningBlocks) && result.reasoningBlocks.length ? result.reasoningBlocks : undefined;
    const reasoningDetails = Array.isArray(result?.reasoningDetails) && result.reasoningDetails.length ? result.reasoningDetails : undefined;
    const nativeParts = Array.isArray(result?.nativeParts) && result.nativeParts.length ? result.nativeParts : undefined;
    const nativeContentBlocks = Array.isArray(result?.nativeContentBlocks) && result.nativeContentBlocks.length ? result.nativeContentBlocks : undefined;
    const responsesOutputItems = Array.isArray(result?.responsesOutputItems) && result.responsesOutputItems.length ? result.responsesOutputItems : undefined;
    const reasoningMeta = {
        ...(reasoning ? { reasoning } : {}),
        ...(signature ? { signature } : {}),
        ...(reasoningBlocks ? { reasoningBlocks } : {}),
        ...(reasoningDetails ? { reasoningDetails } : {}),
        ...(nativeParts ? { nativeParts } : {}),
        ...(nativeContentBlocks ? { nativeContentBlocks } : {}),
        ...(responsesOutputItems ? { responsesOutputItems } : {}),
    };
    const text = String(result?.assistantText || result?.text || '').trim();
    const usage = result?.usage && typeof result.usage === 'object' ? result.usage : null;
    return { text, calls, usage, ...reasoningMeta };
}

/**
 * Tool-free summarization call for session context compaction, routed directly
 * through `ctx.generateTask` with `requestSource: 'workbench-agent'`.
 */
export async function aiGenerateSummary({ systemPrompt, transcript, signal = null, role = 'ask' } = {}) {
    const ctx = getContext();
    if (!ctx || typeof ctx.generateTask !== 'function') {
        throw new SourceError('unavailable', i18n('Luker context is unavailable'));
    }
    const result = await ctx.generateTask({
        taskMessages: [
            { role: 'system', content: String(systemPrompt || '') },
            { role: 'user', content: String(transcript || '') },
        ],
        includeCharacterCard: false,
        worldInfoSource: 'none',
        runtimeWorldInfo: {},
        ...aiTarget(role),
        requestSource: WORKBENCH_AGENT_REQUEST_SOURCE,
        abortSignal: signal,
    });
    return String(result?.assistantText ?? result?.text ?? '').trim();
}

/** Quick connectivity test for a role. */
export async function aiTest(role) {
    const started = Date.now();
    const tools = [{ type: 'function', function: { name: 'wb_ok', description: 'Call this once to confirm the connection works.', parameters: { type: 'object', properties: {}, additionalProperties: false } } }];
    const { executeToolTurn } = await import('../../iteration-library/runner.js');
    const messages = [
        { role: 'system', content: '这是连接测试。调用 wb_ok 工具一次，不要输出别的。' },
        { role: 'user', content: '测试连接' },
    ];
    for (let attempt = 0; attempt <= 2; attempt += 1) {
        const resp = await aiRequest(role, { messages, tools, activity: false });
        if (!resp.calls.length) {
            if (attempt >= 2) throw new Error('Model response did not contain any matching tool calls.');
            continue;
        }
        const { assistantMessage, toolMessages, outcomes } = await executeToolTurn(resp, {
            tools,
            execute: () => ({ ok: true }),
        });
        if (outcomes.some(o => o.ok && o.name === 'wb_ok')) {
            return Date.now() - started;
        }
        if (attempt >= 2) {
            throw new Error(outcomes.find(o => !o.ok)?.error || 'Connectivity test failed.');
        }
        messages.push(assistantMessage, ...toolMessages);
    }
    return Date.now() - started;
}

// ---------------------------------------------------------------------------
// Ask: read-only readers (one per AI tool) + the overview sent first
// ---------------------------------------------------------------------------

async function inspectorList() {
    const ctx = getContext();
    const res = await fetch('/api/request-inspector/list', { headers: ctx?.getRequestHeaders?.() || {} });
    if (!res.ok) throw new SourceError('inspector', i18nFormat('Request inspector unreadable (HTTP ${0})', res.status));
    const list = await res.json();
    return Array.isArray(list) ? list : [];
}

export async function inspectorDetail(id) {
    const safeId = normalizeRequestId(id);
    if (!safeId) throw new SourceError('inspector', i18n('Invalid request ID'));
    const ctx = getContext();
    const res = await fetch(`/api/request-inspector/${encodeURIComponent(safeId)}`, { headers: ctx?.getRequestHeaders?.() || {} });
    if (!res.ok) throw new SourceError('inspector', i18nFormat('This request is unreadable (HTTP ${0})', res.status));
    const data = await res.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new SourceError('inspector', i18n('This request returned an invalid response'));
    }
    return data;
}

/** Request list, newest first, with a guessed source. */
export async function listRequests({ limit = null } = {}) {
    const sorted = (await inspectorList()).sort((a, b) => b.timestamp - a.timestamp);
    const list = isExplicitFiniteNumber(limit) && Number(limit) > 0
        ? sorted.slice(0, Math.floor(Number(limit)))
        : sorted;
    return list.map(e => ({ ...e, attr: attribute(e) }));
}

function formatLogTime(timestamp) {
    const locale = getContext()?.getCurrentLocale?.() || undefined;
    try {
        return new Date(timestamp).toLocaleTimeString(locale, { hour12: false });
    } catch {
        return new Date(timestamp).toLocaleTimeString(undefined, { hour12: false });
    }
}

export function frontendLogs({ limit = null, level = 'all', search = '' } = {}) {
    const levels = level === 'error' ? ['error'] : level === 'warn' ? ['warn', 'error'] : null;
    const needle = String(search || '').toLowerCase();
    const all = (getContext()?.getFrontendLogsSnapshot?.({ limit: Infinity }) || {}).entries || [];
    const filtered = all
        .filter(e => !levels || levels.includes(String(e.level)))
        .filter(e => !needle || String(e.message || '').toLowerCase().includes(needle));
    const picked = isExplicitFiniteNumber(limit) && Number(limit) > 0
        ? filtered.slice(-Math.floor(Number(limit)))
        : filtered;
    return picked.map(e => ({
        time: formatLogTime(e.timestamp),
        level: e.level,
        source: e.source,
        message: String(e.message || ''),
    }));
}

export function frontendLogCount() {
    return (getContext()?.getFrontendLogsSnapshot?.({ limit: Infinity }) || {}).entries?.length ?? null;
}

/** Whether Luker's frontend debug logging switch is on. */
export function debugLoggingOn() {
    if (typeof document === 'undefined') return null;
    const box = document.getElementById('frontend_debug_logging');
    if (box) return Boolean(box.checked);
    return null;
}

/** Turns the switch on through Luker's own control, so it is saved like a user click. */
export function enableDebugLogging() {
    const box = typeof document !== 'undefined' ? document.getElementById('frontend_debug_logging') : null;
    if (!box) throw new SourceError('logs', i18n('The "Frontend debug logging" switch was not found — turn it on in User Settings'));
    if (!box.checked) {
        box.checked = true;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
}

function isExplicitFiniteNumber(value) {
    return value !== null
        && value !== undefined
        && value !== ''
        && typeof value !== 'boolean'
        && Number.isFinite(Number(value));
}

export async function boundBooks(ctx = getContext()) {
    if (!ctx) return [];
    const names = new Set();
    const c = currentCharacter(ctx);
    if (c) {
        const full = ctx.characters[c.index];
        if (full?.data?.extensions?.world) names.add(String(full.data.extensions.world));
        const charaFile = full?.avatar?.replace(/\.[^.]+$/, '');
        if (charaFile && typeof ctx.getCharaAuxWorlds === 'function') {
            for (const n of ctx.getCharaAuxWorlds(charaFile) || []) names.add(String(n));
        }
    }
    if (typeof ctx.chatWorldInfo?.getNames === 'function') {
        for (const n of ctx.chatWorldInfo.getNames() || []) names.add(String(n));
    }
    const globalSel = ctx.chatWorldInfo?.globalSelection;
    if (globalSel && typeof globalSel[Symbol.iterator] === 'function') {
        for (const n of globalSel) names.add(String(n));
    }
    return [...names].filter(Boolean);
}

/** 打开请求检查器弹窗并定位到指定请求 ID。 */
export async function openRequestInspectorById(requestId = '') {
    const ctx = getContext();
    if (typeof ctx?.openRequestInspector === 'function') {
        return ctx.openRequestInspector(requestId);
    }
    return null;
}

/** Latest non-user, non-system reply in the active chat. */
export function lastReply(ctx = getContext()) {
    const chat = ctx?.chat || [];
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (m && !m.is_user && !m.is_system && m.mes) {
            return `${i18nFormat('(Floor ${0}, ${1})', i, m.name || i18n('Character'))}\n${String(m.mes)}`;
        }
    }
    return '';
}

/** 侧栏与总览页「+ 启用更多功能」快捷开关：来自各扩展声明的总开关。 */
export function listQuickFeatures(registry = defaultRegistry) {
    return listFeatureSwitches(registry);
}

/** 切换某个扩展声明的总开关，保存配置并通知注册表即时刷新。 */
export async function toggleQuickFeature(id, enabled, ctx = getContext(), registry = defaultRegistry) {
    const ok = await toggleFeatureSwitch(id, enabled, registry);
    if (ok) persistAndNotify(ctx, registry);
    return ok;
}

/** 判断是否存在已启用的运行面板生产者（由扩展 hooks.runPanelProducer 声明）。 */
export function hasEnabledRunPanelProducer(registry = defaultRegistry) {
    return hasRunPanelProducer(registry);
}

/** 打开原版 Luker 顶栏的连接配置抽屉（API Connections）并切到指定页签。 */
export function openConnectionManagerDrawer(mode = 'chat') {
    if (typeof document === 'undefined') return false;
    const panel = document.getElementById('rm_api_block');
    const iconEl = document.getElementById('API-status-top');
    if (iconEl && (!panel || !panel.classList.contains('openDrawer'))) {
        iconEl.click();
    }
    const targetMode = mode === 'embed' || mode === 'rerank' ? mode : 'chat';
    const modeTab = document.querySelector(`#rm_api_block .connection_profile_mode_tab[data-mode="${targetMode}"]`);
    if (modeTab && !modeTab.classList.contains('active')) {
        modeTab.click();
    }
    const target = document.getElementById('connection_profiles_settings')
        || document.getElementById('connection_profiles');
    if (target && typeof target.scrollIntoView === 'function') {
        globalThis.requestAnimationFrame?.(() => {
            target.scrollIntoView({ block: 'center', behavior: 'smooth' });
        });
    }
    return Boolean(iconEl || target);
}

/** Opens the User Settings drawer on the Notifications tab and focuses the global notification switch. */
export function openUserSettingsNotificationControl(doc = globalThis.document) {
    if (!doc) return false;
    const panel = doc.getElementById('user-settings-block');
    const drawerIcon = doc.querySelector('#user-settings-button .drawer-icon');
    if (drawerIcon && (!panel || !panel.classList.contains('openDrawer'))) {
        drawerIcon.click();
    }
    const tabBtn = doc.getElementById('us_tab_notifications');
    const notifPanel = doc.getElementById('us_panel_notifications');
    if (tabBtn && (tabBtn.getAttribute('aria-selected') !== 'true' || notifPanel?.hidden)) {
        tabBtn.click();
    }
    const target = doc.getElementById('message_complete_notification');
    if (target) {
        const focusAndScroll = () => {
            if (typeof target.scrollIntoView === 'function') {
                target.scrollIntoView({ block: 'center', behavior: 'smooth' });
            }
            target.focus?.({ preventScroll: true });
        };
        if (typeof globalThis.requestAnimationFrame === 'function') {
            globalThis.requestAnimationFrame(focusAndScroll);
        } else {
            focusAndScroll();
        }
    }
    return Boolean(drawerIcon || tabBtn || target);
}

/** 读取简易版主页所需的实时快捷状态（函数调用开关、全局后台辅助模型与预设）。 */
export function readSimpleControls(ctx = getContext()) {
    const cmState = getConnectionManagerApi(ctx)?.getState?.() || {};
    return {
        functionCalling: Boolean(ctx?.chatCompletionSettings?.function_calling),
        auxiliaryProfile: String(cmState.auxiliaryProfile || '').trim(),
        auxiliaryPreset: String(cmState.auxiliaryPreset || '').trim(),
    };
}

/** 切换主对话函数调用开关并同步 `#openai_function_calling` 原生控件。 */
export function setFunctionCalling(enabled, ctx = getContext(), registry = defaultRegistry) {
    if (!setCoreFunctionCalling(ctx, enabled)) return false;
    persistAndNotify(ctx, registry);
    return true;
}

/** 获取连接管理器（顶栏插头）注册的公开扩展 API（严格零跨边界 import）。 */
function getConnectionManagerApi(ctx = getContext()) {
    const api = ctx?.getExtensionApi?.('connection-manager');
    return api && typeof api === 'object' ? api : null;
}

function normalizeApiMode(mode) {
    const raw = String(mode || '').trim().toLowerCase();
    if (raw === 'cc' || raw === 'tc') return 'chat';
    return raw;
}

function normalizeApiWriteOutcome(res, fallbackError) {
    if (res && typeof res === 'object' && 'ok' in res) {
        if (res.ok) return { ...res, ok: true };
        return { ...res, ok: false, error: String(res.error || fallbackError) };
    }
    if (res === true) return { ok: true };
    return { ok: false, error: fallbackError };
}

/** 读取连接管理器快照（对话 / 向量嵌入 / 重排三类配置，不含明文密钥）。 */
export function readApiState(ctx = getContext()) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.getState === 'function') {
        const raw = api.getState() || {};
        return {
            available: true,
            selectedProfileId: String(raw.selectedProfileId || ''),
            auxiliaryProfile: String(raw.auxiliaryProfile || ''),
            auxiliaryPreset: String(raw.auxiliaryPreset || ''),
            profiles: Array.isArray(raw.profiles) ? raw.profiles : [],
            embedProfiles: Array.isArray(raw.embedProfiles) ? raw.embedProfiles : [],
            rerankProfiles: Array.isArray(raw.rerankProfiles) ? raw.rerankProfiles : [],
        };
    }
    return {
        available: false,
        selectedProfileId: '',
        auxiliaryProfile: '',
        auxiliaryPreset: '',
        profiles: [],
        embedProfiles: [],
        rerankProfiles: [],
    };
}

/** 读取快速新建支持的提供商能力目录。 */
export function getQuickProviderCatalog(mode, ctx = getContext()) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.getQuickProviderCatalog !== 'function') return [];
    const list = api.getQuickProviderCatalog(String(mode || '').trim());
    return Array.isArray(list) ? list : [];
}

/** 切换主聊天连接配置并通知工作台注册表刷新。 */
export async function selectMainApiProfile(id, ctx = getContext(), registry = defaultRegistry) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.selectMainProfile !== 'function') {
        return { ok: false, error: i18n('Connection Manager is not available yet') };
    }
    try {
        const res = await api.selectMainProfile(String(id ?? ''));
        const outcome = normalizeApiWriteOutcome(res, i18n('Failed to switch main chat connection'));
        if (outcome.ok) registry?.notify?.();
        return outcome;
    } catch (err) {
        return { ok: false, error: String(err?.message || err || i18n('Failed to switch main chat connection')) };
    }
}

/** 更新全局后台辅助模型或预设覆写并同步工作台。 */
export async function setAuxiliaryApiConfig(cfg = {}, ctx = getContext(), registry = defaultRegistry) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.setAuxiliaryConfig !== 'function') {
        return { ok: false, error: i18n('Connection Manager is not available yet') };
    }
    const payload = {};
    if (cfg && typeof cfg === 'object') {
        if (Object.hasOwn(cfg, 'profileName') && cfg.profileName !== undefined) {
            payload.profileName = String(cfg.profileName ?? '');
        }
        if (Object.hasOwn(cfg, 'presetName') && cfg.presetName !== undefined) {
            payload.presetName = String(cfg.presetName ?? '');
        }
    }
    try {
        const res = await api.setAuxiliaryConfig(payload);
        const outcome = normalizeApiWriteOutcome(res, i18n('Failed to update global auxiliary config'));
        if (outcome.ok) registry?.notify?.();
        return outcome;
    } catch (err) {
        return { ok: false, error: String(err?.message || err || i18n('Failed to update global auxiliary config')) };
    }
}

/** 通过 Connection Manager 快速创建连接配置。 */
export async function createQuickApiProfile(spec, ctx = getContext(), registry = defaultRegistry) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.createQuickProfile !== 'function') {
        return { ok: false, error: i18n('Connection Manager is not available yet') };
    }
    try {
        const res = await api.createQuickProfile(spec);
        const outcome = normalizeApiWriteOutcome(res, i18n('Failed to save API connection'));
        if (outcome.ok || outcome.profile) registry?.notify?.();
        return outcome;
    } catch (err) {
        return { ok: false, error: String(err?.message || err || i18n('Failed to save API connection')) };
    }
}

/** 通过 Connection Manager 原地更新连接配置；引用同步由各订阅者通过生命周期事件自治处理。 */
export async function updateQuickApiProfile(spec, ctx = getContext(), registry = defaultRegistry) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.updateQuickProfile !== 'function') {
        return { ok: false, error: i18n('Connection Manager is not available yet') };
    }
    try {
        const res = await api.updateQuickProfile(spec);
        const outcome = normalizeApiWriteOutcome(res, i18n('Failed to update API connection'));
        if (!outcome.ok) return outcome;
        registry?.notify?.();
        return outcome;
    } catch (err) {
        return { ok: false, error: String(err?.message || err || i18n('Failed to update API connection')) };
    }
}

/** 删除指定连接配置；引用清理由各订阅者通过生命周期事件自治处理。 */
export async function deleteApiProfile(target, ctx = getContext(), registry = defaultRegistry) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.deleteProfile !== 'function') {
        return { ok: false, error: i18n('Connection Manager is not available yet') };
    }
    const mode = normalizeApiMode(target?.mode);
    const id = String(target?.id || '').trim();
    try {
        const res = await api.deleteProfile({ mode, id });
        const outcome = normalizeApiWriteOutcome(res, i18n('Failed to delete API connection'));
        if (!outcome.ok) return outcome;
        registry?.notify?.();
        return outcome;
    } catch (err) {
        return { ok: false, error: String(err?.message || err || i18n('Failed to delete API connection')) };
    }
}

/** 探测未保存连接草稿的可用模型列表（支持 AbortSignal）。 */
export async function listModelsForDraft(spec, opts = {}, ctx = getContext()) {
    if (opts?.signal?.aborted) {
        return { ok: false, code: 'aborted', message: 'The operation was aborted.' };
    }
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.listModelsForDraft !== 'function') {
        return { ok: false, code: 'unavailable', message: i18n('Connection Manager is not available yet') };
    }
    try {
        const res = await api.listModelsForDraft(spec, opts);
        if (res && typeof res === 'object') return res;
        return { ok: false, code: 'probe_failed', message: 'Failed to fetch model list.' };
    } catch (err) {
        if (opts?.signal?.aborted || err?.name === 'AbortError') {
            return { ok: false, code: 'aborted', message: String(err?.message || 'The operation was aborted.') };
        }
        return {
            ok: false,
            code: typeof err?.code === 'string' && err.code ? err.code : 'connection_failed',
            message: String(err?.message || err || 'Failed to fetch model list.'),
        };
    }
}

/** 展开顶栏「插头（API 连接）」高级抽屉面板（embed/rerank 可选定位具体配置 ID）。 */
export function openPlugDrawer(mode = 'chat', profileId = '', ctx = getContext()) {
    let resolvedMode = mode;
    let resolvedProfileId = profileId;
    let resolvedCtx = ctx;
    if (mode && typeof mode === 'object') {
        resolvedCtx = mode;
        resolvedMode = 'chat';
        resolvedProfileId = '';
    } else if (profileId && typeof profileId === 'object') {
        resolvedCtx = profileId;
        resolvedProfileId = '';
    }
    const targetMode = resolvedMode === 'embed' || resolvedMode === 'rerank' ? resolvedMode : 'chat';
    const targetProfileId = String(resolvedProfileId || '').trim();
    const api = getConnectionManagerApi(resolvedCtx);
    if (typeof api?.openPlugDrawer === 'function') {
        try {
            const opened = targetProfileId
                ? api.openPlugDrawer(targetMode, targetProfileId)
                : api.openPlugDrawer(targetMode);
            if (opened !== false) return true;
        } catch (err) {
            console.warn('[workbench] connection-manager openPlugDrawer failed:', err);
        }
    }
    return openConnectionManagerDrawer(targetMode);
}

/** Creates the source object wired into `mountWorkbench()` by default. */
export function createLukerSource(registry = defaultRegistry) {
    return {
        getContext: () => getContext(),
        readSettings: () => readSettings(),
        writeSettings: (next) => writeSettings(next),
        loadSnapshot: () => loadSnapshot(registry),
        subscribe: (onChange) => subscribe(onChange),
        historyStorage: () => historyStorage(),
        createSessions: () => createSessions(),
        runRules: (snap, opts) => runRules(snap, opts),
        listRequests: (opts) => listRequests(opts),
        openRequestInspector: (id) => openRequestInspectorById(id),
        frontendLogCount: () => frontendLogCount(),
        debugLoggingOn: () => debugLoggingOn(),
        enableDebugLogging: () => enableDebugLogging(),
        resolveAskBudget: () => resolveAskBudget(),
        lastReply: () => lastReply(),
        aiRequest: (role, opts) => aiRequest(role, opts),
        aiGenerateSummary: (opts) => aiGenerateSummary(opts),
        aiTest: (role) => aiTest(role),
        listAiChoices: () => listAiChoices(),
        promptInfo: (role) => promptInfo(role, registry),
        listQuickFeatures: () => listQuickFeatures(registry),
        toggleQuickFeature: (id, enabled) => toggleQuickFeature(id, enabled, getContext(), registry),
        hasEnabledRunPanelProducer: () => hasEnabledRunPanelProducer(registry),
        openConnectionManagerDrawer: (mode) => openConnectionManagerDrawer(mode),
        openPlugDrawer: (mode, profileId) => openPlugDrawer(mode, profileId),
        openUserSettingsNotifications: () => openUserSettingsNotificationControl(),
        readGlobalNotificationSettings: () => readGlobalNotificationSettings(getContext()),
        readApiState: () => readApiState(),
        getQuickProviderCatalog: (mode) => getQuickProviderCatalog(mode),
        selectMainApiProfile: (id) => selectMainApiProfile(id, getContext(), registry),
        setAuxiliaryApiConfig: (cfg) => setAuxiliaryApiConfig(cfg, getContext(), registry),
        createQuickApiProfile: (spec) => createQuickApiProfile(spec, getContext(), registry),
        updateQuickApiProfile: (spec) => updateQuickApiProfile(spec, getContext(), registry),
        deleteApiProfile: (target) => deleteApiProfile(target, getContext(), registry),
        listModelsForDraft: (spec, opts) => listModelsForDraft(spec, opts),
        listOpenAIPresetNames: () => listOpenAIPresetNames(),
        saveOpenAIPreset: (name, preset, opts) => saveOpenAIPreset(name, preset, opts),
        listAiSlots: () => listAiSlots(registry),
        writeAiSlot: async (slotId, part, value) => {
            const ok = await writeAiSlot(slotId, part, value, registry);
            if (ok) persistAndNotify(getContext(), registry);
            return ok;
        },
        describeModules: () => describeModules(registry),
        applyModuleTier: async (id, tierId, facets = null) => {
            const ctx = getContext();
            const ok = await applyModule(id, { tier: tierId, facets, ctx }, registry);
            if (ok) await persistAndNotifyAsync(ctx, registry);
            return ok;
        },
        moduleAlerts: (id) => moduleAlerts(id, registry),
        readSimpleControls: () => readSimpleControls(),
        setFunctionCalling: (enabled) => setFunctionCalling(enabled, getContext(), registry),
    };
}
