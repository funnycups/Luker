// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Everything the workbench reads from (and writes to) Luker core via
// Luker.getContext() and registered platform providers (AskProvider,
// SuggestRuleProvider, IterateTarget). Zero direct extension imports.

import { BUILTIN_PRESET_REFS, resolvePluginPresetRef } from '../../lib/builtin-presets.js';
import { accountLocalStorage } from '../../lens-shared/current-account.js';
import { describeToolChoice, normalizeRequestId, normalizeWireTools } from '../../lib/request-inspector-tools.js';
import { joinReasoningDetailsText } from '../../lib/reasoning-details.js';
import { readMaster, resolveText } from '../../lens-shared/settings-schema/core.js';
import { i18n, i18nFormat } from './i18n.js';
import { askSystemPrompt } from './model/ask.js';
import { buildBudget } from './model/budget.js';
import { SourceError } from '../../lens-shared/model/errors.js';
import { listLukerDocs, readLukerDoc } from '../../iteration-library/tools/ctx-and-docs-discovery.js';
import { attribute, describeRequest, finishOverview, redactReaders } from '../../lib/request-attribution.js';
import { resolveAiRow } from './model/ai-source.js';
import { createSessionStore } from './model/sessions.js';
import { runRules } from './model/suggest.js';
import { defaultRegistry, resolveUiMode } from './registry.js';
import {
    applyModule,
    clearAiSlotsReferencing,
    renameAiSlotsReferencing,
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

const resolveDefText = (value) => resolveText(value);
const readMasterSafe = (def) => readMaster(def);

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
    builtinPrompt: true,
    reviewChanges: true,
    rules: {},
    dismissed: {},
    ask: {
        sources: { inspector: true, frontLogs: true, serverLogs: true, content: true, plugins: true },
        floors: 2,
        previewBeforeSend: false,
        redact: true,
    },
    hotkey: 'alt+w',
    pill: false,
    defaultSize: 'small',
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
    if (raw && raw.pill === false) return 'menu';
    return 'topbar';
}

export function readSettings(ctx = getContext()) {
    const ext = ctx?.extensionSettings || {};
    const raw = ext[SETTINGS_KEY] ?? ext[LEGACY_SETTINGS_KEY];
    const merged = merge(DEFAULT_SETTINGS, raw);
    merged.uiMode = resolveUiMode(ctx);
    merged.entryMode = normalizeEntryModeFromRaw(raw);
    merged.pill = merged.entryMode === 'pill';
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
    copy.uiMode = copy.uiMode === 'simple' ? 'simple' : 'advanced';
    if (ENTRY_MODES.has(copy.entryMode)) {
        copy.pill = copy.entryMode === 'pill';
    } else if (copy.pill === false) {
        copy.entryMode = 'menu';
    } else if (copy.pill === true) {
        copy.entryMode = 'pill';
    } else {
        copy.entryMode = 'topbar';
        copy.pill = false;
    }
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
    const main = full.data?.extensions?.world;
    if (main) books.add(String(main));
    for (const extra of ctx.chatMetadata?.world_info ? [ctx.chatMetadata.world_info] : []) books.add(String(extra));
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

const profileMutationChains = new WeakMap();

function enqueueProfileMutation(registryKey, task) {
    const key = registryKey && typeof registryKey === 'object' ? registryKey : defaultRegistry;
    const prev = profileMutationChains.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    profileMutationChains.set(key, next);
    return next;
}

/** Synchronizes extension AI slots and workbench.ai when Connection Manager emits delete or chat-rename events. */
export function handleConnectionProfileMutation(eventName, args = [], ctx = getContext(), registry = defaultRegistry) {
    return enqueueProfileMutation(registry, async () => {
        if (!ctx) return false;
        if (eventName === 'CONNECTION_PROFILE_DELETED') {
            const profile = args[0];
            const needles = new Set([profile?.id, profile?.name].map(v => String(v || '').trim()).filter(Boolean));
            if (!needles.size) return false;
            const clearedExt = await clearAiSlotsReferencing([...needles], registry);
            const clearedWb = clearWorkbenchAiReferencing(ctx, needles);
            if (clearedExt > 0 || clearedWb > 0) {
                persistAndNotify(ctx, registry);
                return true;
            }
            return false;
        }
        if (eventName === 'CONNECTION_PROFILE_UPDATED') {
            const [oldProfile, newProfile] = args;
            const mode = String(oldProfile?.mode || newProfile?.mode || '').trim().toLowerCase();
            if (mode === 'embed' || mode === 'rerank') return false;
            const oldName = String(oldProfile?.name || '').trim();
            const newName = String(newProfile?.name || '').trim();
            if (!oldName || !newName || oldName === newName) return false;
            const renamedExt = await renameAiSlotsReferencing(oldName, newName, registry);
            const renamedWb = renameWorkbenchAiReferencing(ctx, oldName, newName);
            if (renamedExt > 0 || renamedWb > 0) {
                persistAndNotify(ctx, registry);
                return true;
            }
            return false;
        }
        return false;
    });
}

/** Subscribes to the Luker events that should refresh the window. */
export function subscribe(onChange, registry = defaultRegistry) {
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
        const handler = (...args) => {
            if (name === 'CONNECTION_PROFILE_DELETED' || name === 'CONNECTION_PROFILE_UPDATED') {
                void handleConnectionProfileMutation(name, args, getContext() || ctx, registry)
                    .catch((err) => console.error('[workbench/source-luker] profile mutation sync failed:', err))
                    .finally(() => onChange(name, ...args));
                return;
            }
            onChange(name, ...args);
        };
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

export async function listAiChoices(registry = defaultRegistry) {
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

    const native = {};
    for (const p of [...registry.getAskProviders({ enabledOnly: true, ctx }), ...registry.getIterateTargets({ enabledOnly: true, ctx })]) {
        if (typeof p.getNativeAi === 'function') {
            try {
                const info = p.getNativeAi(ctx);
                if (info) native[p.id] = { connection: String(info.connection || '').trim(), preset: String(info.preset || '').trim() };
            } catch (err) {
                console.error(`[workbench] getNativeAi failed for "${p.id}":`, err);
            }
        }
    }

    const cmState = getConnectionManagerApi(ctx)?.getState?.() || {};
    const auxiliary = {
        connection: String(cmState.auxiliaryProfile || '').trim(),
        preset: String(cmState.auxiliaryPreset || '').trim(),
    };

    return {
        connections,
        presets,
        native,
        auxiliary,
        currentConnection: connectionName(ctx),
        builtinToolCleanId: BUILTIN_PRESET_REFS.pluginOnly,
        errors,
    };
}

/** 解析工作台各角色的实际 AI 目标：单目标覆写 -> 插件自有 -> 工作台共用 -> 全局后台辅助模型 -> 官方内置 plugin-only 预设。 */
export function aiTarget(role, settings = readSettings(), registry = defaultRegistry) {
    const own = settings.ai?.[role] || {};
    const def = settings.ai?.default || {};
    let nat = { connection: '', preset: '' };
    const ctx = getContext();
    for (const p of [...registry.getIterateTargets(), ...registry.getAskProviders()]) {
        if (p.id === role && typeof p.getNativeAi === 'function') {
            try { nat = p.getNativeAi(ctx) || nat; } catch (err) {
                console.error(`[workbench] getNativeAi failed for "${p.id}":`, err);
            }
            break;
        }
    }
    if (typeof ctx?.resolveTaskAi === 'function') {
        const resolved = ctx.resolveTaskAi({
            role: 'auxiliary',
            ownConnection: own.connection || '',
            ownPreset: own.preset || '',
            pluginConnection: nat.connection || '',
            pluginPreset: nat.preset || '',
            fallbackConnection: def.connection || '',
            fallbackPreset: def.preset || '',
        });
        return {
            apiPresetName: String(resolved?.apiPresetName || '').trim(),
            llmPresetName: String(resolved?.llmPresetName || '').trim(),
        };
    }
    const cmState = getConnectionManagerApi(ctx)?.getState?.() || {};
    const auxiliary = {
        connection: String(cmState.auxiliaryProfile || '').trim(),
        preset: String(cmState.auxiliaryPreset || '').trim(),
    };
    const resolved = resolveAiRow({
        own,
        native: nat,
        shared: def,
        auxiliary,
        fallbackConnection: { scope: 'current' },
        fallbackPreset: { scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly },
    });
    const resolvePreset = ctx?.presets?.builtins?.resolvePluginPreset || resolvePluginPresetRef;
    return {
        apiPresetName: resolved.connection?.value || '',
        llmPresetName: resolvePreset(resolved.preset?.value),
    };
}

/** System prompt each role uses, for the settings page: { from, custom, text }. */
export async function promptInfo(role, registry = defaultRegistry) {
    if (role === 'ask') {
        return { from: i18n('Workbench built-in'), custom: false, text: askSystemPrompt() };
    }
    const ctx = getContext();
    for (const entry of [...registry.getIterateTargets(), ...registry.getAskProviders()]) {
        if (entry.id === role && typeof entry.promptInfo === 'function') {
            return entry.promptInfo(ctx);
        }
    }
    return { from: i18n('Not available yet'), custom: false, text: '' };
}

/**
 * One model call with tools.
 * @returns {Promise<{ text: string, calls: { id: string, name: string, args: object }[], reasoning?: string, reasoningBlocks?: any[], reasoningDetails?: any[] }>}
 */
export async function aiRequest(role, { messages, tools = [], signal = null, activity = undefined }) {
    const ctx = getContext();
    if (!ctx) throw new SourceError('unavailable', i18n('Luker context is unavailable'));
    if (!tools.length) throw new SourceError('bad-call', i18n('An AI call needs at least one tool'));
    const runnerFn = ctx.iterationLibrary?.runner?.requestToolTurn
        || (await import('../../iteration-library/runner.js')).requestToolTurn;
    const isAsk = role === 'ask';
    const result = await runnerFn(ctx, { toolCallRetryMax: 2 }, {
        taskMessages: messages,
        runtimeWorldInfo: null,
        ...aiTarget(role),
        tools,
        abortSignal: signal,
        // 「问问」属于诊断与咨询任务，不附带角色卡槽位，同时保留用户配置的生成预设（如 plugin-only / 纯破限预设）。
        ...(isAsk ? { includeCharacterCard: false } : {}),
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
    return { text, calls, ...reasoningMeta };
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

export async function serverLogs({ limit = null, search = '' } = {}) {
    const ctx = getContext();
    const payload = { searchTerm: String(search || '') };
    if (isExplicitFiniteNumber(limit) && Number(limit) > 0) {
        payload.limit = Math.floor(Number(limit));
    }
    const res = await fetch('/api/users/logs/get', {
        method: 'POST',
        headers: ctx?.getRequestHeaders?.() || {},
        body: JSON.stringify(payload),
    });
    if (res.status === 403 || res.status === 401) throw new SourceError('logs', i18n('Server logs need admin rights'));
    if (!res.ok) throw new SourceError('logs', i18nFormat('Server logs unreadable (HTTP ${0})', res.status));
    const data = await res.json();
    const entries = Array.isArray(data?.entries) ? data.entries : Array.isArray(data) ? data : [];
    return entries.map(e => ({
        time: formatLogTime(Number(e.timestamp) || Date.now()),
        level: e.level,
        message: String(e.message || ''),
    }));
}

function isExplicitFiniteNumber(value) {
    return value !== null
        && value !== undefined
        && value !== ''
        && typeof value !== 'boolean'
        && Number.isFinite(Number(value));
}

function chatMessages({ from, to, floors, search = '' } = {}) {
    const ctx = getContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (!chat.length) return { total: 0, messages: [] };
    const last = chat.length - 1;
    const configured = floors !== undefined ? floors : readSettings(ctx).ask?.floors;
    const isAll = configured === 'all';
    const hasNumericFloor = configured !== null && configured !== undefined && configured !== '' && Number.isFinite(Number(configured));
    const numFloors = isAll ? null : Math.max(0, hasNumericFloor ? Number(configured) : 2);
    const maxSpan = isAll ? chat.length : (numFloors === 0 ? 1 : numFloors * 2 + 1);

    const formatFloor = (i) => {
        const m = chat[i];
        if (!m) return null;
        const swipesCount = Array.isArray(m.swipes) ? m.swipes.length : 0;
        const varOpsCount = Array.isArray(m.extra?.var_ops) ? m.extra.var_ops.length : 0;
        return {
            floor: i,
            who: m.is_user ? i18n('User') : m.is_system ? i18n('System') : (m.name || i18n('Character')),
            text: String(m.mes || ''),
            model: m.extra?.model || '',
            ...(swipesCount > 1 ? { swipes: swipesCount, swipeId: Number(m.swipe_id || 0) } : {}),
            ...(varOpsCount > 0 ? { varOpsCount } : {}),
            ...(m.extra?.reasoning ? { hasReasoning: true } : {}),
        };
    };

    const needle = String(search || '').trim().toLowerCase();
    if (needle) {
        const hits = [];
        for (let i = 0; i <= last; i++) {
            const m = chat[i];
            if (!m) continue;
            const text = String(m.mes || '');
            if (text.toLowerCase().includes(needle)) hits.push(i);
        }
        const cappedBySetting = !isAll && hits.length > maxSpan;
        const picked = cappedBySetting ? hits.slice(-maxSpan) : hits;
        return {
            total: chat.length,
            search: String(search).trim(),
            totalMatches: hits.length,
            matchedFloors: hits,
            maxSpan,
            cappedBySetting,
            ...(cappedBySetting ? { hint: i18nFormat('Current setting limits each read to ${0} floors. Call again with from/to without search to read the remaining matched floors, or raise "Chat text floors to include" in Settings.', maxSpan) } : {}),
            messages: picked.map(formatFloor).filter(Boolean),
        };
    }

    let start;
    let end;
    let cappedBySetting = false;
    const hasFrom = isExplicitFiniteNumber(from);
    const hasTo = isExplicitFiniteNumber(to);
    if (hasFrom || hasTo) {
        const fromNum = hasFrom ? Math.floor(Number(from)) : null;
        const toNum = hasTo ? Math.floor(Number(to)) : null;
        start = hasFrom ? Math.max(0, fromNum) : Math.max(0, toNum - maxSpan + 1);
        end = hasTo ? Math.min(last, toNum) : Math.min(last, start + maxSpan - 1);
        if (!isAll && end - start + 1 > maxSpan) {
            end = Math.min(last, start + maxSpan - 1);
            cappedBySetting = true;
        }
    } else {
        start = isAll ? 0 : Math.max(0, last - maxSpan + 1);
        end = last;
        cappedBySetting = !isAll && chat.length > maxSpan;
    }

    const out = [];
    for (let i = start; i <= end && i <= last; i++) {
        const row = formatFloor(i);
        if (row) out.push(row);
    }
    return {
        total: chat.length,
        returnedRange: out.length ? [out[0].floor, out[out.length - 1].floor] : [],
        maxSpan,
        cappedBySetting,
        ...(cappedBySetting ? { hint: i18nFormat('Current setting limits a single read to ${0} floors (returned floors ${1}–${2}). Pass search or read earlier ranges with from/to.', maxSpan, start, end) } : {}),
        messages: out,
    };
}

function characterFields({ fields } = {}) {
    const ctx = getContext();
    const c = currentCharacter(ctx);
    if (!c) return { error: i18n('No character card selected (or currently in a group chat)') };
    const full = ctx.characters[c.index] || {};
    const data = full.data || {};
    const all = {
        name: full.name,
        description: full.description ?? data.description,
        personality: full.personality ?? data.personality,
        scenario: full.scenario ?? data.scenario,
        first_mes: full.first_mes ?? data.first_mes,
        mes_example: full.mes_example ?? data.mes_example,
        creator_notes: data.creator_notes,
        system_prompt: data.system_prompt,
        post_history_instructions: data.post_history_instructions,
        world: data.extensions?.world || '',
    };
    const want = Array.isArray(fields) && fields.length ? fields : Object.keys(all);
    return Object.fromEntries(want.filter(k => k in all).map(k => [k, String(all[k] ?? '')]));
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

async function worldInfo({ search = '', book = '', only_enabled = false, offset = 0, limit = null } = {}) {
    const ctx = getContext();
    const books = await boundBooks(ctx);
    const bookNeedle = String(book || '').trim().toLowerCase();
    const targetBooks = bookNeedle ? books.filter(b => b.toLowerCase().includes(bookNeedle)) : books;
    const needle = String(search || '').trim().toLowerCase();
    const skip = Math.max(0, Math.floor(Number(offset) || 0));
    const maxEntries = isExplicitFiniteNumber(limit) && Number(limit) > 0 ? Math.floor(Number(limit)) : Infinity;
    const out = [];
    const errors = [];
    let totalMatched = 0;
    for (const name of targetBooks) {
        let data = null;
        try {
            data = await ctx.loadWorldInfo?.(name);
        } catch (err) {
            console.error(`[workbench] failed to load world book "${name}":`, err);
            errors.push({ book: name, error: String(err?.message || err) });
            continue;
        }
        const entries = Object.values(data?.entries || {});
        for (const e of entries) {
            const enabled = !e.disable;
            if (only_enabled && !enabled) continue;
            const keys = [...(e.key || []), ...(e.keysecondary || [])].map(String);
            const hay = `${keys.join(' ')} ${e.comment || ''} ${e.content || ''}`.toLowerCase();
            if (needle && !hay.includes(needle)) continue;
            totalMatched++;
            if (totalMatched <= skip) continue;
            if (out.length >= maxEntries) continue;
            out.push({
                book: name,
                uid: e.uid,
                title: e.comment || keys[0] || `#${e.uid}`,
                keys,
                enabled,
                constant: Boolean(e.constant),
                position: e.position ?? null,
                depth: e.depth ?? null,
                order: e.order ?? null,
                probability: e.useProbability ? (e.probability ?? 100) : 100,
                content: needle ? String(e.content || '') : undefined,
            });
        }
    }
    return {
        books,
        totalMatched,
        ...(skip ? { offset: skip } : {}),
        entries: out,
        ...(errors.length ? { errors } : {}),
    };
}

/** 读取当前聊天的世界书激活链路追踪快照，用于诊断为何某条目触发或未触发。 */
async function worldInfoTrace({ search = '', only_activated = false, limit = null } = {}) {
    const ctx = getContext();
    const snap = await ctx?.chatWorldInfo?.getActivationTrace?.();
    if (!snap || !Array.isArray(snap.entries)) {
        return { available: false, message: i18n('World book activation trace is not available in this environment') };
    }
    if (!snap.entries.length) {
        return { scopeKey: snap.scopeKey, total: 0, entries: [], message: i18n('No world book scan trace recorded in this chat yet (at least one reply must be generated first)') };
    }

    const maxItems = isExplicitFiniteNumber(limit) && Number(limit) > 0 ? Math.floor(Number(limit)) : Infinity;
    const needle = String(search || '').trim().toLowerCase();

    // 尝试批量关联书内条目标题与关键词，便于模型直呼条目名而非仅看 uid。
    const titleIndex = new Map();
    const bookNames = [...new Set(snap.entries.map(e => String(e.world || '')).filter(Boolean))];
    await Promise.all(bookNames.map(async (bookName) => {
        try {
            const data = await ctx.loadWorldInfo?.(bookName);
            for (const entry of Object.values(data?.entries || {})) {
                titleIndex.set(`${bookName}.${entry.uid}`, {
                    title: entry.comment || (entry.key || [])[0] || `#${entry.uid}`,
                    keys: [...(entry.key || []), ...(entry.keysecondary || [])].map(String),
                });
            }
        } catch (err) {
            console.error(`[workbench] failed to load world book "${bookName}" for activation trace:`, err);
        }
    }));

    const rows = [];
    for (const item of snap.entries) {
        const realScan = Array.isArray(item.recentScans) && item.recentScans.length ? item.recentScans[0] : null;
        const dryScan = Array.isArray(item.recentDryRunScans) && item.recentDryRunScans.length ? item.recentDryRunScans[0] : null;
        const latest = realScan || dryScan;
        const activated = Boolean(latest?.activated);
        if (only_activated && !activated) continue;

        const meta = titleIndex.get(`${item.world}.${item.uid}`) || {};
        const activation = activated ? (latest?.lastActivation || null) : null;
        const lastActivation = item.lastActivation || item.lastDryRunActivation || null;
        const attempts = Array.isArray(latest?.attempts) ? latest.attempts : [];
        const hay = `${item.world} ${item.uid} ${meta.title || ''} ${(meta.keys || []).join(' ')} ${JSON.stringify(activation || '')} ${JSON.stringify(lastActivation || '')} ${JSON.stringify(attempts)}`.toLowerCase();
        if (needle && !hay.includes(needle)) continue;

        rows.push({
            world: item.world,
            uid: item.uid,
            title: meta.title || `#${item.uid}`,
            keys: meta.keys || [],
            activated,
            dryRunOnly: !realScan && Boolean(dryScan),
            lastActivatedAt: item.lastActivatedAt ? formatLogTime(item.lastActivatedAt) : null,
            activation,
            lastActivation,
            attempts,
        });
    }

    // 激活的条目优先排在前面，其次按世界书与 uid 排序。
    rows.sort((a, b) => Number(b.activated) - Number(a.activated) || a.world.localeCompare(b.world) || a.uid - b.uid);
    return {
        scopeKey: snap.scopeKey,
        totalTracked: snap.entries.length,
        matched: rows.length,
        activatedCount: rows.filter(r => r.activated).length,
        entries: Number.isFinite(maxItems) ? rows.slice(0, maxItems) : rows,
    };
}

/** 读取当前聊天变量、可选全局变量与最近带变量操作的楼层日志（Variable Op Log）。 */
function readVariables({ search = '', include_global = false, op_floors = null } = {}) {
    const ctx = getContext();
    if (!ctx) return { error: i18n('Luker context is unavailable') };
    const needle = String(search || '').trim().toLowerCase();
    const maxOpFloors = isExplicitFiniteNumber(op_floors) && Number(op_floors) > 0
        ? Math.floor(Number(op_floors))
        : Infinity;

    const filterObject = (obj) => {
        if (!obj || typeof obj !== 'object') return {};
        const entries = Object.entries(obj);
        if (!needle) return Object.fromEntries(entries);
        return Object.fromEntries(entries.filter(([k, v]) => {
            const text = `${k} ${typeof v === 'string' ? v : JSON.stringify(v ?? '')}`.toLowerCase();
            return text.includes(needle);
        }));
    };

    const rawLocal = ctx.chatMetadata?.variables && typeof ctx.chatMetadata.variables === 'object'
        ? ctx.chatMetadata.variables
        : {};
    const localKeysTotal = Object.keys(rawLocal).length;
    const localVariables = filterObject(rawLocal);

    const out = {
        localTotalKeys: localKeysTotal,
        localVariables,
    };

    if (include_global) {
        const rawGlobal = ctx.extensionSettings?.variables?.global && typeof ctx.extensionSettings.variables.global === 'object'
            ? ctx.extensionSettings.variables.global
            : {};
        out.globalTotalKeys = Object.keys(rawGlobal).length;
        out.globalVariables = filterObject(rawGlobal);
    }

    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    const floorOps = [];
    for (let i = chat.length - 1; i >= 0 && floorOps.length < maxOpFloors; i--) {
        const m = chat[i];
        const ops = Array.isArray(m?.extra?.var_ops) ? m.extra.var_ops : [];
        if (!ops.length) continue;
        const filteredOps = needle
            ? ops.filter(op => `${op?.key || ''} ${op?.path || ''} ${op?.op || ''} ${JSON.stringify(op?.value ?? '')}`.toLowerCase().includes(needle))
            : ops;
        if (needle && !filteredOps.length) continue;
        floorOps.push({
            floor: i,
            who: m.is_user ? i18n('User') : (m.name || i18n('Character')),
            ops: filteredOps,
        });
    }
    out.recentFloorOps = floorOps;
    return out;
}

/** 读取 Luker 生效的正则脚本（全局/角色/预设/插件通道），排查吞字、乱码或状态栏异常。 */
function readRegexScripts({ scope = 'all', search = '', only_enabled = true, id = '' } = {}) {
    const ctx = getContext();
    if (!ctx?.regex) return { available: false, message: i18n('Regex interface is not available in this environment') };
    const regexDisabled = Array.isArray(ctx.extensionSettings?.disabledExtensions)
        && ctx.extensionSettings.disabledExtensions.includes('regex');
    const types = ctx.regex.SCRIPT_TYPES || { GLOBAL: 0, SCOPED: 1, PRESET: 2 };
    const targetId = String(id || '').trim();
    const needle = String(search || '').trim().toLowerCase();
    const scriptKey = (s) => `${String(s?.id || '')}|${String(s?.scriptName || '')}`;

    const buckets = [];
    const pushList = (bucketScope, list, allowedKeys = null) => {
        for (const s of Array.isArray(list) ? list : []) {
            if (!s || typeof s !== 'object') continue;
            if (targetId) {
                if (String(s.id || '') !== targetId) continue;
            } else {
                if (only_enabled && s.disabled) continue;
                const hay = `${s.scriptName || ''} ${s.findRegex || ''} ${s.replaceString || ''} ${s.__runtime_owner || ''}`.toLowerCase();
                if (needle && !hay.includes(needle)) continue;
            }
            const lanes = typeof ctx.regex.getPluginLanes === 'function'
                ? ctx.regex.getPluginLanes(s)
                : (Array.isArray(s.pluginLanes) ? s.pluginLanes : (s.pluginOnly ? ['request', 'reply'] : []));
            buckets.push({
                scope: bucketScope,
                id: String(s.id || ''),
                name: String(s.scriptName || s.id || i18n('Unnamed regex script')),
                enabled: !s.disabled,
                ...(bucketScope === 'character' || bucketScope === 'preset' ? { allowed: Boolean(allowedKeys?.has(scriptKey(s))) } : {}),
                ...(bucketScope === 'plugin' ? { owner: String(s.__runtime_owner || '') } : {}),
                findRegex: String(s.findRegex || ''),
                replaceString: String(s.replaceString || ''),
                placement: Array.isArray(s.placement) ? s.placement : [],
                markdownOnly: Boolean(s.markdownOnly),
                promptOnly: Boolean(s.promptOnly),
                minDepth: s.minDepth ?? null,
                maxDepth: s.maxDepth ?? null,
                ...(Array.isArray(lanes) && lanes.length ? { pluginLanes: lanes } : {}),
            });
        }
    };

    try {
        if (scope === 'all' || scope === 'global') pushList('global', ctx.regex.getScriptsByType?.(types.GLOBAL, { allowedOnly: false }));
        if (scope === 'all' || scope === 'character') {
            const scopedAll = ctx.regex.getScriptsByType?.(types.SCOPED, { allowedOnly: false }) || [];
            const scopedAllowed = ctx.regex.getScriptsByType?.(types.SCOPED, { allowedOnly: true }) || [];
            pushList('character', scopedAll, new Set(scopedAllowed.map(scriptKey)));
        }
        if (scope === 'all' || scope === 'preset') {
            const presetAll = ctx.regex.getScriptsByType?.(types.PRESET, { allowedOnly: false }) || [];
            const presetAllowed = ctx.regex.getScriptsByType?.(types.PRESET, { allowedOnly: true }) || [];
            pushList('preset', presetAll, new Set(presetAllowed.map(scriptKey)));
        }
        if (scope === 'all' || scope === 'plugin') {
            const allScripts = ctx.regex.getScripts?.({ allowedOnly: false }) || [];
            const runtimeOnly = allScripts.filter(s => Boolean(s?.__runtime_owner));
            pushList('plugin', runtimeOnly);
        }
    } catch (err) {
        return { regexExtensionEnabled: !regexDisabled, error: String(err?.message || err), scripts: buckets };
    }

    return {
        regexExtensionEnabled: !regexDisabled,
        totalMatched: buckets.length,
        scripts: buckets,
    };
}

function parseProfileBool(value) {
    if (typeof value === 'boolean') return value;
    const norm = String(value ?? '').trim().toLowerCase();
    return norm === 'true' || norm === '1' || norm === 'yes' || norm === 'on';
}

/** 读取脱敏后的 API 连接配置列表、当前活动连接与工作台问问目标。 */
function readConnections(registry = defaultRegistry) {
    const ctx = getContext();
    if (!ctx) return { error: i18n('Luker context is unavailable') };
    const list = ctx.connectionProfiles?.list?.() || [];
    const profiles = list.map(p => ({
        name: String(p?.name || ''),
        api: String(p?.api || p?.mode || ''),
        model: String(p?.model || ''),
        proxy: String(p?.proxy || ''),
        plainTextFunctionCalling: parseProfileBool(p?.['function-calling-plain-text']),
        rpmLimit: p?.['rpm-limit'] ?? null,
        requestTimeout: p?.['request-timeout'] ?? null,
        maxRetries: p?.['max-request-retries'] ?? null,
        hasCustomUrl: Boolean(String(p?.['api-url'] || '').trim()),
        hasNetworkProxy: Boolean(String(p?.['network-proxy'] || '').trim()),
    }));
    return {
        activeConnection: connectionName(ctx),
        mainSource: String(ctx.chatCompletionSettings?.chat_completion_source || ''),
        workbenchAskTarget: aiTarget('ask', readSettings(ctx), registry),
        profiles,
    };
}

/** 读取跨作用域（全局/预设/编排方案/角色卡）的 Skills 技能清单。 */
async function readSkills() {
    const ctx = getContext();
    if (!ctx) return { error: i18n('Luker context is unavailable') };
    if (typeof ctx.skills?.list !== 'function') return { available: false };
    try {
        const items = await ctx.skills.list({ scope: 'all' });
        const list = Array.isArray(items) ? items : [];
        return {
            available: true,
            total: list.length,
            skills: list.map(s => ({
                name: String(s?.name || ''),
                scope: s?.scope || null,
                description: String(s?.description || ''),
            })),
        };
    } catch (err) {
        return { available: false, error: String(err?.message || err) };
    }
}

/** 读取脱敏后的 Luker 运行环境与扩展状态（扩展清单、Hook Order、搜索工具、同步）。 */
async function readLukerEnv({ part = 'summary' } = {}, registry = defaultRegistry) {
    const ctx = getContext();
    if (!ctx) return { error: i18n('Luker context is unavailable') };

    const safeExtensions = () => {
        const installed = ctx.listExtensionNames?.() || [];
        const disabled = Array.isArray(ctx.extensionSettings?.disabledExtensions)
            ? ctx.extensionSettings.disabledExtensions.map(String)
            : [];
        const disabledSet = new Set(disabled);
        let hookOrder = null;
        try {
            hookOrder = ctx.getExtensionApi?.('hook-order')?.getOrderByEvent?.() || null;
        } catch { /* ignore */ }
        return {
            installedCount: installed.length,
            enabled: installed.filter(n => !disabledSet.has(n)),
            disabled,
            ...(hookOrder && Object.keys(hookOrder).length ? { hookOrder } : {}),
        };
    };

    const safeFeatures = () => registry.getSettingsDefs().map((def) => {
        let snapshot;
        if (typeof def.hooks?.askSnapshot === 'function') {
            try {
                snapshot = def.hooks.askSnapshot(def.store);
            } catch (err) {
                snapshot = { error: String(err?.message || err) };
            }
        }
        const status = def.quickTiers ? describeModules(registry)[def.id] : null;
        return {
            id: def.id,
            title: resolveDefText(def.title),
            ...(def.master ? { enabled: Boolean(readMasterSafe(def)) } : {}),
            ...(status ? { mode: status.statusText || status.tierId } : {}),
            ...(snapshot !== undefined ? { settings: snapshot } : {}),
        };
    });

    const safeSync = async () => {
        try {
            const res = await fetch('/api/sync/v1/status', { headers: ctx.getRequestHeaders?.() || {} });
            if (!res.ok) return { available: false, httpStatus: res.status };
            const data = await res.json();
            const backends = Object.entries(data?.backends || {}).map(([id, b]) => ({
                id,
                kind: b?.kind || b?.type || '',
                label: String(b?.label || ''),
                running: Boolean(b?.running),
                lastSyncAt: b?.lastSync?.at || b?.lastSync?.finishedAt || null,
                lastError: b?.lastSync?.error || '',
                pendingError: typeof b?.pendingError === 'string'
                    ? b.pendingError
                    : String(b?.pendingError?.message || b?.pendingError?.code || ''),
                stalledCount: Array.isArray(b?.lastSync?.stalled) ? b.lastSync.stalled.length : 0,
            }));
            const errors = Array.isArray(data?.errors)
                ? data.errors
                : (data?.errors && typeof data.errors === 'object'
                    ? Object.entries(data.errors).map(([backendId, err]) => ({
                        backendId,
                        ...(err && typeof err === 'object' ? err : { message: String(err) }),
                    }))
                    : []);
            return {
                available: true,
                backendCount: backends.length,
                backends,
                pendingConflicts: Array.isArray(data?.conflicts) ? data.conflicts.length : 0,
                pendingNotices: Array.isArray(data?.notices) ? data.notices.length : 0,
                errors,
            };
        } catch (err) {
            return { available: false, error: String(err?.message || err) };
        }
    };

    if (part === 'extensions') return safeExtensions();
    if (part === 'features') return safeFeatures();
    if (part === 'sync') return safeSync();

    const ext = safeExtensions();
    return {
        accountsEnabled: Boolean(ctx.accountsEnabled),
        isMobile: typeof ctx.isMobile === 'function' ? Boolean(ctx.isMobile()) : false,
        locale: typeof ctx.getCurrentLocale === 'function' ? ctx.getCurrentLocale() : '',
        enabledExtensionsCount: ext.enabled.length,
        disabledExtensionsCount: ext.disabled.length,
        features: safeFeatures().map(f => ({ id: f.id, title: f.title, ...(f.enabled !== undefined ? { enabled: f.enabled } : {}), ...(f.mode ? { mode: f.mode } : {}) })),
        registeredAskProviders: registry.getAskProviders({ enabledOnly: true, ctx }).map(p => ({ id: p.id, label: p.label })),
    };
}

function presetDetail({ entry = '' } = {}) {
    const ctx = getContext();
    const live = ctx?.presets?.getLive?.('openai');
    const body = live?.body || {};
    const order = (body.prompt_order || []).find(o => Number(o.character_id) === 100001) || (body.prompt_order || [])[0];
    const byId = new Map((body.prompts || []).map(p => [p.identifier, p]));
    const items = (order?.order || []).map(o => ({ ...byId.get(o.identifier), enabled: o.enabled })).filter(p => p.identifier);
    if (entry) {
        const needle = String(entry).trim();
        const needleLower = needle.toLowerCase();
        let hit = items.find(p => p.name === needle || p.identifier === needle);
        if (!hit) {
            hit = items.find(p => String(p.name || '').toLowerCase() === needleLower || String(p.identifier || '').toLowerCase() === needleLower);
        }
        if (!hit) {
            const fuzzy = items.filter(p => String(p.name || '').toLowerCase().includes(needleLower) || String(p.identifier || '').toLowerCase().includes(needleLower));
            if (fuzzy.length === 1) {
                hit = fuzzy[0];
            } else if (fuzzy.length > 1) {
                return {
                    error: i18nFormat('"${0}" matched multiple entries — please specify a more exact name', entry),
                    candidates: fuzzy.map(p => ({ name: p.name || p.identifier, identifier: p.identifier, enabled: p.enabled })),
                };
            }
        }
        return hit
            ? { name: hit.name, identifier: hit.identifier, enabled: hit.enabled, role: hit.role, injection_position: hit.injection_position ?? null, injection_depth: hit.injection_depth ?? null, content: String(hit.content || '') }
            : { error: i18nFormat('No preset entry named "${0}"', entry), available: items.map(p => p.name || p.identifier) };
    }
    const pl = body.extensions?.preset_lorebook;
    let presetLorebook = null;
    if (pl && typeof pl === 'object' && (pl.name || pl.data)) {
        const plName = String(pl.name || '');
        const rawGlobal = ctx?.chatWorldInfo?.globalSelection;
        const globalSel = rawGlobal && typeof rawGlobal[Symbol.iterator] === 'function' ? [...rawGlobal].map(String) : [];
        presetLorebook = {
            name: plName,
            entryCount: pl.data?.entries && typeof pl.data.entries === 'object' ? Object.keys(pl.data.entries).length : 0,
            activeInGlobal: Boolean(plName && globalSel.includes(plName)),
        };
    }
    return {
        name: live?.ref?.name || '',
        origin: live?.ref?.origin?.kind || 'global',
        settings: {
            temperature: body.temperature ?? body.temp_openai,
            top_p: body.top_p ?? body.top_p_openai,
            top_k: body.top_k ?? body.top_k_openai,
            min_p: body.min_p,
            frequency_penalty: body.frequency_penalty ?? body.freq_pen_openai,
            presence_penalty: body.presence_penalty ?? body.pres_pen_openai,
            repetition_penalty: body.repetition_penalty,
            max_context: body.openai_max_context,
            max_tokens: body.openai_max_tokens,
            stream: body.stream_openai,
            show_thoughts: body.show_thoughts,
            reasoning_effort: body.reasoning_effort,
            function_calling: body.function_calling,
            enable_web_search: body.enable_web_search,
            squash_system_messages: body.squash_system_messages,
            has_assistant_prefill: Boolean(String(body.assistant_prefill || '').trim()),
        },
        ...(presetLorebook ? { presetLorebook } : {}),
        entries: items.map(p => ({
            name: p.name || p.identifier,
            identifier: p.identifier,
            enabled: p.enabled,
            marker: Boolean(p.marker),
            chars: p.marker ? 0 : String(p.content || '').length,
        })),
    };
}

export function askToolsForProviders(registry = defaultRegistry) {
    const ctx = getContext();
    const tools = [];
    for (const p of registry.getAskProviders({ enabledOnly: true, ctx })) {
        for (const t of Array.isArray(p.tools) ? p.tools : []) {
            tools.push(t);
        }
    }
    return tools;
}

/** 将消息 content 转为诊断可读文本，将多模态图片块替换为 [image] 避免 base64 占满预算。 */
function formatInspectorContent(content) {
    if (typeof content === 'string') return content;
    if (content == null) return '';
    if (Array.isArray(content)) {
        const parts = [];
        for (const part of content) {
            if (typeof part === 'string') {
                parts.push(part);
                continue;
            }
            if (!part || typeof part !== 'object') continue;
            if (part.type === 'text' || typeof part.text === 'string') {
                parts.push(String(part.text ?? ''));
                continue;
            }
            if (
                part.type === 'image_url'
                || part.type === 'image'
                || part.type === 'input_image'
                || part.inlineData
                || part.inline_data
                || part.fileData
                || part.file_data
            ) {
                parts.push('[image]');
                continue;
            }
            parts.push(JSON.stringify(part));
        }
        return parts.join('\n');
    }
    return JSON.stringify(content);
}

/** 将单条请求消息格式化为适合模型诊断的文本。 */
function formatInspectorMessage(m, index) {
    const raw = formatInspectorContent(m?.content);
    return {
        index,
        role: m?.role || '',
        ...(m?.name ? { name: String(m.name) } : {}),
        ...(m?.tool_call_id ? { toolCallId: String(m.tool_call_id) } : {}),
        chars: raw.length,
        content: raw,
        ...(Array.isArray(m?.tool_calls) && m.tool_calls.length
            ? { toolCalls: m.tool_calls.map(tc => tc?.function?.name || tc?.name || '') }
            : {}),
    };
}

/** 从请求检查器记录的 responseParts 中提取可读明文思考内容（跳过加密块与签名）。 */
function extractInspectorReasoningText(detail) {
    const parts = Array.isArray(detail?.responseParts) ? detail.responseParts : [];
    const chunks = [];
    for (const p of parts) {
        if (p?.type !== 'reasoning') continue;
        if ((p.kind === 'text' || p.kind === 'thinking') && typeof p.text === 'string' && p.text) {
            chunks.push(p.text);
        } else if (p.kind === 'details' && Array.isArray(p.details)) {
            const text = joinReasoningDetailsText(p.details);
            if (text) chunks.push(text);
        }
    }
    return chunks.join('\n').trim();
}

/** 从请求检查器记录的 responseParts 中提取模型发出的工具调用。 */
function extractInspectorReplyToolCalls(detail) {
    const parts = Array.isArray(detail?.responseParts) ? detail.responseParts : [];
    const calls = [];
    for (const p of parts) {
        if (p?.type !== 'tool_call') continue;
        const rawArgs = p.args == null ? '' : (typeof p.args === 'string' ? p.args : JSON.stringify(p.args));
        calls.push({
            ...(p.id ? { id: String(p.id) } : {}),
            name: String(p.name || ''),
            args: rawArgs,
        });
    }
    return calls;
}

/** Reader functions keyed by tool name (see model/ask.js), gated by `sources`. */
export function askReaders({ redactText = true, suggestions = () => [], sources = null, registry = defaultRegistry } = {}) {
    const on = (key) => !sources || sources[key] !== false;
    const readers = {};

    if (on('inspector')) {
        readers.wb_list_requests = async ({ limit = null, only_errors = false } = {}) => {
            const list = await listRequests();
            const filtered = list.filter(e => !only_errors || e.status === 'error' || e.error);
            const pick = isExplicitFiniteNumber(limit) && Number(limit) > 0
                ? filtered.slice(0, Math.floor(Number(limit)))
                : filtered;
            return pick.map(e => describeRequest(e, e.attr));
        };
        readers.wb_read_request = async ({
            id,
            part = 'both',
            tail_messages = 0,
            message_index = null,
            include_reasoning = false,
            include_tools = false,
        } = {}) => {
            const d = await inspectorDetail(id);
            const reqType = d.type || 'chat';
            const out = {
                id: d.id,
                type: reqType,
                source: d.source || '',
                model: d.model,
                status: d.status,
                httpStatus: d.httpStatus,
                error: d.error,
                abortKind: d.abortKind || '',
                durationMs: d.durationMs,
            };
            if (reqType === 'image') {
                if (d.prompt) out.prompt = String(d.prompt);
                if (d.negativePrompt) out.negativePrompt = String(d.negativePrompt);
                if (d.width != null) out.width = d.width;
                if (d.height != null) out.height = d.height;
                if (d.steps != null) out.steps = d.steps;
                if (d.sampler) out.sampler = d.sampler;
                return out;
            }
            if (reqType === 'embedding') {
                if (d.operation) out.operation = d.operation;
                if (d.routeKind) out.routeKind = d.routeKind;
                if (d.collectionId != null) out.collectionId = d.collectionId;
                if (Array.isArray(d.collectionIds) && d.collectionIds.length) out.collectionIds = d.collectionIds;
                if (d.query) out.query = String(d.query);
                if (d.inputCount != null) out.inputCount = d.inputCount;
                if (d.inputCharTotal != null) out.inputCharTotal = d.inputCharTotal;
                if (Array.isArray(d.inputTexts) && d.inputTexts.length) {
                    out.inputTexts = d.inputTexts.map((item, idx) => ({
                        index: item?.index ?? idx,
                        text: String(typeof item === 'string' ? item : (item?.text ?? '')),
                    }));
                }
                if (d.topK != null) out.topK = d.topK;
                if (d.threshold != null) out.threshold = d.threshold;
                if (d.resultCount != null) out.resultCount = d.resultCount;
                if (d.vectorDim != null) out.vectorDim = d.vectorDim;
                if (Array.isArray(d.hits) && d.hits.length) {
                    out.hits = d.hits.map(hit => ({
                        ...(hit?.collectionId != null ? { collectionId: hit.collectionId } : {}),
                        ...(hit?.index != null ? { index: hit.index } : {}),
                        ...(hit?.hash != null ? { hash: hit.hash } : {}),
                        ...(hit?.score != null ? { score: hit.score } : {}),
                        text: String(hit?.text ?? ''),
                    }));
                }
                return out;
            }
            const allMsgs = Array.isArray(d.fullMessages) ? d.fullMessages : [];
            out.promptCharLength = d.promptCharLength ?? null;
            out.totalMessages = allMsgs.length;
            out.usage = d.usage;
            out.finishReason = d.finishReason;
            if (part !== 'reply') {
                if (isExplicitFiniteNumber(message_index)) {
                    const idx = Math.floor(Number(message_index));
                    if (idx >= 0 && idx < allMsgs.length) {
                        out.messages = [formatInspectorMessage(allMsgs[idx], idx)];
                    } else {
                        out.messages = [];
                        out.messageError = i18nFormat('Message index ${0} is out of range (${1} total, valid range 0–${2})', idx, allMsgs.length, Math.max(0, allMsgs.length - 1));
                    }
                } else if (Number(tail_messages) > 0) {
                    const tailCount = Math.max(1, Math.floor(Number(tail_messages)));
                    const startIdx = Math.max(0, allMsgs.length - tailCount);
                    out.omittedHeadMessages = startIdx;
                    out.messages = allMsgs.slice(startIdx).map((m, i) => formatInspectorMessage(m, startIdx + i));
                } else {
                    out.messages = allMsgs.map((m, idx) => formatInspectorMessage(m, idx));
                }
            }
            if (part !== 'messages') {
                out.reply = String(d.responseText || '');
                const replyToolCalls = extractInspectorReplyToolCalls(d);
                if (replyToolCalls.length) {
                    out.replyToolCalls = replyToolCalls;
                }
            }
            if (include_reasoning) {
                const reasoning = extractInspectorReasoningText(d);
                if (reasoning) {
                    out.reasoning = reasoning;
                }
            }
            if (include_tools) {
                const { tools: wireTools, toolChoice } = normalizeWireTools(d.wireRequest);
                if (wireTools.length) {
                    out.tools = wireTools.map(t => ({
                        name: t.name,
                        description: String(t.description || ''),
                    }));
                }
                const choiceLabel = describeToolChoice(toolChoice);
                if (choiceLabel) out.toolChoice = choiceLabel;
            }
            return out;
        };
    }

    if (on('frontLogs')) {
        readers.wb_read_frontend_logs = async (args) => frontendLogs(args);
    }

    if (on('serverLogs')) {
        readers.wb_read_server_logs = async (args) => serverLogs(args);
    }

    if (on('content')) {
        readers.wb_read_chat = async (args) => chatMessages(args);
        readers.wb_read_character = async (args) => characterFields(args);
        readers.wb_read_world_info = async (args) => worldInfo(args);
        readers.wb_read_world_info_trace = async (args) => worldInfoTrace(args);
        readers.wb_read_preset = async (args) => presetDetail(args);
        readers.wb_read_last_prompt = async () => {
            const snap = await loadSnapshot(registry);
            return snap?.budget || { error: i18n('No prompt budget data yet (generate at least one reply using a Chat Completion API first)') };
        };
        readers.wb_read_variables = async (args) => readVariables(args);
        readers.wb_read_regex = async (args) => readRegexScripts(args);
        readers.wb_read_connections = async () => readConnections(registry);
        readers.wb_read_skills = async () => readSkills();
    }

    if (on('plugins')) {
        readers.wb_read_luker_env = async (args) => readLukerEnv(args, registry);
        readers.wb_read_suggestions = async () => suggestions().map(s => ({ text: s.text, why: s.why }));
        const ctx = getContext();
        for (const p of registry.getAskProviders({ enabledOnly: true, ctx })) {
            if (p.readers && typeof p.readers === 'object') {
                for (const [toolName, fn] of Object.entries(p.readers)) {
                    if (typeof fn === 'function') {
                        readers[toolName] = (args) => fn(args, ctx);
                    }
                }
            }
        }
    }

    const redacted = redactReaders(readers, redactText);
    // Built-in product docs come from Luker's docs/ tree and contain no user secrets;
    // keep them available regardless of local-data source toggles and do not mangle doc URLs.
    redacted.wb_list_luker_docs = async ({ filter = '', include_translations = false } = {}) =>
        listLukerDocs({ filter, includeTranslations: Boolean(include_translations) });
    redacted.wb_read_luker_doc = async ({ path = '' } = {}) =>
        readLukerDoc({ path });
    return redacted;
}

/** Compact overview sent with every question, filtered by `sources` & redaction. */
export async function askOverview({
    sources = null,
    inspector,
    frontLogs,
    content,
    plugins,
    redactText = true,
    registry = defaultRegistry,
} = {}) {
    const src = sources && typeof sources === 'object' ? sources : {};
    const allow = (key, explicit) => (explicit !== undefined ? explicit !== false : src[key] !== false);
    const effectiveSources = {
        inspector: allow('inspector', inspector),
        frontLogs: allow('frontLogs', frontLogs),
        content: allow('content', content),
        plugins: allow('plugins', plugins),
    };

    const ctx = getContext();
    const raw = {};
    const pluginKeys = [];

    if (effectiveSources.content && ctx) {
        const chat = chatInfo(ctx);
        const card = cardPart(ctx, chat);
        const preset = presetPart(ctx);
        const books = await boundBooks(ctx);
        let memoryTokens = 0;
        if (effectiveSources.plugins) {
            const { memoryTokens: mTok } = await collectProviderSnapshots(ctx, registry);
            memoryTokens = mTok;
        }
        const budget = chat.chatId && chat.floors > 0 ? await budgetPart(memoryTokens) : null;
        raw.chat = chat.label
            ? (chat.group
                ? i18nFormat('${0} (group chat), ${1} floors', chat.label, chat.floors)
                : i18nFormat('${0}, ${1} floors', chat.label, chat.floors))
            : i18n('No chat open');
        raw.character = card?.name || i18n('None selected');
        raw.worldBooks = books.length ? books : i18n('None bound');
        raw.preset = preset?.name || '';
        raw.connection = connectionName(ctx);
        raw.promptBudget = budget
            ? Object.fromEntries([[i18n('Prompt total'), budget.total], [i18n('Context limit'), budget.max], ...budget.parts.map(p => [p.label, p.tokens])])
            : i18n('No data');
        const vars = variablesPart(ctx);
        if (vars.count > 0 || vars.opFloors > 0) {
            raw.variables = {
                [i18n('Chat variables')]: vars.count,
                [i18n('Floors with variable ops')]: vars.opFloors,
            };
        }
        const regexInfo = regexPart(ctx);
        if (regexInfo.disabled) {
            raw.regex = i18n('Extension disabled');
        } else if (regexInfo.enabledCount !== null) {
            raw.regex = i18nFormat('${0} scripts enabled', regexInfo.enabledCount);
        }
    }

    if (effectiveSources.plugins && ctx) {
        for (const p of registry.getAskProviders({ enabledOnly: true, ctx })) {
            if (typeof p.getOverview !== 'function') continue;
            const key = String(p.overviewKey || p.label || p.id);
            pluginKeys.push(key);
            try {
                const value = await p.getOverview(ctx);
                if (value !== undefined && value !== null) raw[key] = value;
            } catch (err) {
                console.error(`[workbench] AskProvider overview failed for "${p.id}":`, err);
                raw[key] = i18n('Unreadable');
            }
        }
        const installedExt = ctx.listExtensionNames?.();
        if (Array.isArray(installedExt) && installedExt.length) {
            const disabled = new Set(Array.isArray(ctx.extensionSettings?.disabledExtensions) ? ctx.extensionSettings.disabledExtensions : []);
            raw.environment = {
                [i18n('Enabled extensions')]: installedExt.filter(n => !disabled.has(n)).length,
            };
            for (const f of listFeatureSwitches(registry)) {
                raw.environment[f.label] = f.active ? i18n('On') : i18n('Off');
            }
        }
    }

    if (effectiveSources.inspector) {
        try {
            raw.requests = (await listRequests({ limit: 8 })).map(e => describeRequest(e, e.attr));
        } catch (err) {
            console.error('[workbench] failed to list recent requests for overview:', err);
            raw.requests = i18n('Unreadable');
        }
    }

    if (effectiveSources.frontLogs) {
        const debug = debugLoggingOn();
        raw.debugLogging = debug === null ? i18n('Unknown') : debug ? i18n('On') : i18n('Off');
    }

    return finishOverview(raw, {
        sources: effectiveSources,
        pluginKeys,
        redactText,
    });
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
        try {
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
        } catch (err) {
            console.warn('[workbench] connection-manager getState failed:', err);
        }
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

function renameWorkbenchAiReferencing(ctx, oldName, newName) {
    const prev = String(oldName || '').trim();
    const next = String(newName || '').trim();
    if (!prev || !next || prev === next) return 0;
    const wbAi = ctx?.extensionSettings?.workbench?.ai;
    if (!wbAi || typeof wbAi !== 'object' || Array.isArray(wbAi)) return 0;
    let updated = 0;
    const renameBag = (bag) => {
        if (!bag || typeof bag !== 'object' || Array.isArray(bag)) return;
        for (const [k, slotObj] of Object.entries(bag)) {
            if (!slotObj || typeof slotObj !== 'object' || Array.isArray(slotObj)) continue;
            const conn = String(slotObj.connection || '').trim();
            if (conn === prev) {
                slotObj.connection = next;
                updated++;
            }
            if (k === 'targets') renameBag(slotObj);
        }
    };
    renameBag(wbAi);
    return updated;
}

/** 通过 Connection Manager 原地更新连接配置，并在改名时同步引用该名称的 AI 槽位。 */
export async function updateQuickApiProfile(spec, ctx = getContext(), registry = defaultRegistry) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.updateQuickProfile !== 'function') {
        return { ok: false, error: i18n('Connection Manager is not available yet') };
    }
    try {
        const res = await api.updateQuickProfile(spec);
        const outcome = normalizeApiWriteOutcome(res, i18n('Failed to update API connection'));
        if (!outcome.ok) return outcome;

        let wbRenamed = 0;
        const nextName = String(outcome.profile?.name || spec?.name || '').trim();
        const specMode = String(spec?.mode || '').trim().toLowerCase();
        if (outcome.renamed && outcome.previousName && nextName && outcome.previousName !== nextName && specMode !== 'embed' && specMode !== 'rerank') {
            await renameAiSlotsReferencing(outcome.previousName, nextName, registry);
            wbRenamed = renameWorkbenchAiReferencing(ctx, outcome.previousName, nextName);
        }
        if (wbRenamed > 0) {
            persistAndNotify(ctx, registry);
        } else {
            registry?.notify?.();
        }
        return outcome;
    } catch (err) {
        return { ok: false, error: String(err?.message || err || i18n('Failed to update API connection')) };
    }
}

function clearWorkbenchAiReferencing(ctx, needles) {
    const wbAi = ctx?.extensionSettings?.workbench?.ai;
    if (!wbAi || typeof wbAi !== 'object' || Array.isArray(wbAi)) return 0;
    let cleared = 0;
    const clearBag = (bag) => {
        if (!bag || typeof bag !== 'object' || Array.isArray(bag)) return;
        for (const [k, slotObj] of Object.entries(bag)) {
            if (!slotObj || typeof slotObj !== 'object' || Array.isArray(slotObj)) continue;
            const conn = String(slotObj.connection || '').trim();
            if (conn && needles.has(conn)) {
                slotObj.connection = '';
                cleared++;
            }
            if (k === 'targets') clearBag(slotObj);
        }
    };
    clearBag(wbAi);
    return cleared;
}

/** 删除指定连接配置并清理引用该配置的扩展 AI 槽位与工作台槽位（同时匹配 ID 与名称）。 */
export async function deleteApiProfile(target, ctx = getContext(), registry = defaultRegistry) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.deleteProfile !== 'function') {
        return { ok: false, error: i18n('Connection Manager is not available yet') };
    }
    const mode = normalizeApiMode(target?.mode);
    const id = String(target?.id || '').trim();
    const needles = new Set([id].filter(Boolean));
    try {
        const st = api.getState?.() || {};
        const allProfiles = [
            ...(Array.isArray(st.profiles) ? st.profiles : []),
            ...(Array.isArray(st.embedProfiles) ? st.embedProfiles : []),
            ...(Array.isArray(st.rerankProfiles) ? st.rerankProfiles : []),
        ];
        for (const p of allProfiles) {
            const pid = String(p?.id || '').trim();
            const pname = String(p?.name || '').trim();
            if (id && (pid === id || pname === id)) {
                if (pid) needles.add(pid);
                if (pname) needles.add(pname);
            }
        }
    } catch (err) {
        console.warn('[workbench] failed to read state before delete:', err);
    }

    try {
        const res = await api.deleteProfile({ mode, id });
        const outcome = normalizeApiWriteOutcome(res, i18n('Failed to delete API connection'));
        if (!outcome.ok) return outcome;
        if (outcome.deletedId) needles.add(String(outcome.deletedId).trim());
        if (outcome.deletedName) needles.add(String(outcome.deletedName).trim());

        await clearAiSlotsReferencing([...needles], registry);
        const wbCleared = clearWorkbenchAiReferencing(ctx, needles);
        if (wbCleared > 0) {
            persistAndNotify(ctx, registry);
        } else {
            registry?.notify?.();
        }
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
        subscribe: (onChange) => subscribe(onChange, registry),
        historyStorage: () => historyStorage(),
        createSessions: () => createSessions(),
        runRules: (snap, opts) => runRules(snap, opts),
        listRequests: (opts) => listRequests(opts),
        openRequestInspector: (id) => openRequestInspectorById(id),
        frontendLogCount: () => frontendLogCount(),
        debugLoggingOn: () => debugLoggingOn(),
        enableDebugLogging: () => enableDebugLogging(),
        askOverview: (opts) => askOverview({ ...opts, registry }),
        askReaders: (opts) => askReaders({ ...opts, registry }),
        askToolsForProviders: () => askToolsForProviders(registry),
        lastReply: () => lastReply(),
        aiRequest: (role, opts) => aiRequest(role, opts),
        aiTest: (role) => aiTest(role),
        listAiChoices: () => listAiChoices(registry),
        promptInfo: (role) => promptInfo(role, registry),
        listQuickFeatures: () => listQuickFeatures(registry),
        toggleQuickFeature: (id, enabled) => toggleQuickFeature(id, enabled, getContext(), registry),
        hasEnabledRunPanelProducer: () => hasEnabledRunPanelProducer(registry),
        openConnectionManagerDrawer: (mode) => openConnectionManagerDrawer(mode),
        openPlugDrawer: (mode, profileId) => openPlugDrawer(mode, profileId),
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
