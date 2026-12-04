// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Everything the workbench reads from (and writes to) Luker core via
// Luker.getContext() and registered platform providers (AskProvider,
// SuggestRuleProvider, IterateTarget). Zero direct extension imports.

import { BUILTIN_PRESET_REFS, resolvePluginPresetRef } from '../lib/builtin-presets.js';
import { getFrontendLogsSnapshot } from '../frontend-log-manager.js';
import { accountLocalStorage } from '../lens-shared/current-account.js';
import { describeToolChoice, normalizeRequestId, normalizeWireTools } from '../request-inspector-tools.js';
import { joinReasoningDetailsText } from '../util/reasoning-details.js';
import { i18n, i18nFormat } from './i18n.js';
import { askSystemPrompt } from './model/ask.js';
import { simpleStateSummary } from './model/ask-actions.js';
import { testSimpleConnections } from './model/connection-test.js';
import { checkSimpleSetupHealth } from './model/setting-paths.js';
import {
    bindCurrentCard,
    currentCardAvatar,
    currentCardName,
    isCardBound,
    isWizardDone,
    markWizardDone,
    unbindCurrentCard,
} from './model/simple-state.js';
import { buildBudget } from './model/budget.js';
import { SourceError } from './model/errors.js';
import { listLukerDocs, readLukerDoc } from '../iteration-library/tools/ctx-and-docs-discovery.js';
import { attribute, describeRequest, finishOverview, redactReaders } from './model/requests.js';
import { resolveAiRow } from './model/ai-source.js';
import { createSessionStore } from './model/sessions.js';
import { runRules } from './model/suggest.js';
import { defaultRegistry } from './registry.js';
import {
    applyMemoryQuickTier,
    applyOrchQuickTier,
    applySdQuickTier,
    applySimplePresetBundle,
    applySearchSimplePreset,
    describeModuleSimplePresets,
    matchSimplePresetBundle,
    persistAndNotify,
    syncCheckboxEl,
    syncSelectEl,
} from './simple-presets.js';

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
    uiMode: 'simple',
    entryMode: 'topbar',
    ai: {
        default: { connection: '', preset: '' },
        ask: { connection: '', preset: '' },
        memory: { connection: '', preset: '' },
        memory_graph: { connection: '', preset: '' },
        orch: { connection: '', preset: '' },
        preset: { connection: '', preset: '' },
        card: { connection: '', preset: '' },
        world: { connection: '', preset: '' },
        sd: { connection: '', preset: '' },
    },
    builtinPrompt: true,
    reviewChanges: true,
    rules: {},
    dismissed: {},
    ask: {
        allowEdits: true,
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
    merged.uiMode = merged.uiMode === 'advanced' ? 'advanced' : 'simple';
    merged.entryMode = normalizeEntryModeFromRaw(raw);
    merged.pill = merged.entryMode === 'pill';
    return merged;
}

export function writeSettings(next, ctx = getContext()) {
    if (!ctx?.extensionSettings) return;
    const copy = clone(next) || {};
    copy.uiMode = copy.uiMode === 'advanced' ? 'advanced' : 'simple';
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
}

// ---------------------------------------------------------------------------
// Snapshot for the overview + suggestions
// ---------------------------------------------------------------------------

async function budgetPart(memoryTokens = 0) {
    try {
        const { itemizedParams, itemizedPrompts } = await import('../itemized-prompts.js');
        if (!Array.isArray(itemizedPrompts) || !itemizedPrompts.length) return null;
        const idx = itemizedPrompts.length - 1;
        const params = await itemizedParams(itemizedPrompts, idx, itemizedPrompts[idx]?.mesId);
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
        const handler = () => onChange(name);
        ctx.eventSource.on(type, handler);
        offs.push(() => ctx.eventSource.removeListener?.(type, handler) ?? ctx.eventSource.off?.(type, handler));
    }
    return () => { for (const off of offs.splice(0)) off(); };
}

// ---------------------------------------------------------------------------
// AI connections (shared by Ask and AI iteration)
// ---------------------------------------------------------------------------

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
        const refs = ctx?.presets?.list?.('openai');
        if (Array.isArray(refs) && refs.length) {
            presets = [...new Set(refs.map(r => String(r?.name || r || '').trim()).filter(Boolean))];
        } else {
            const names = ctx?.getPresetManager?.('openai')?.getAllPresets?.();
            presets = Array.isArray(names) ? [...new Set(names.map(n => String(n || '').trim()).filter(Boolean))] : [];
        }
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

    const cm = ctx?.extensionSettings?.connectionManager || {};
    const auxiliary = {
        connection: String(cm.auxiliaryProfile || '').trim(),
        preset: String(cm.auxiliaryPreset || '').trim(),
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

/** 解析工作台各角色的实际 AI 目标：单目标覆写 -> 插件自有 -> 工作台共用 -> 全局后台打杂模型 -> 官方内置 plugin-only 预设。 */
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
    const cm = ctx?.extensionSettings?.connectionManager || {};
    const auxiliary = {
        connection: String(cm.auxiliaryProfile || '').trim(),
        preset: String(cm.auxiliaryPreset || '').trim(),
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
    if (!ctx) throw new SourceError('unavailable', 'Luker context is unavailable');
    if (!tools.length) throw new SourceError('bad-call', i18n('An AI call needs at least one tool'));
    const runnerFn = ctx.iterationLibrary?.runner?.requestToolTurn
        || (await import('../iteration-library/runner.js')).requestToolTurn;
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
    const { executeToolTurn } = await import('../iteration-library/runner.js');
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

export function frontendLogs({ limit = null, level = 'all', search = '' } = {}) {
    const levels = level === 'error' ? ['error'] : level === 'warn' ? ['warn', 'error'] : null;
    const needle = String(search || '').toLowerCase();
    const all = getFrontendLogsSnapshot({ limit: Infinity }).entries || [];
    const filtered = all
        .filter(e => !levels || levels.includes(String(e.level)))
        .filter(e => !needle || String(e.message || '').toLowerCase().includes(needle));
    const picked = isExplicitFiniteNumber(limit) && Number(limit) > 0
        ? filtered.slice(-Math.floor(Number(limit)))
        : filtered;
    return picked.map(e => ({
        time: new Date(e.timestamp).toLocaleTimeString('zh-CN', { hour12: false }),
        level: e.level,
        source: e.source,
        message: String(e.message || ''),
    }));
}

export function frontendLogCount() {
    return getFrontendLogsSnapshot({ limit: Infinity }).entries?.length ?? null;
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
        time: new Date(Number(e.timestamp) || Date.now()).toLocaleTimeString('zh-CN', { hour12: false }),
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
            who: m.is_user ? '用户' : m.is_system ? '系统' : (m.name || i18n('Character')),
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
            ...(cappedBySetting ? { hint: `当前设置限制每次最多读取 ${maxSpan} 楼；可不带 search 指定 from/to 分段读取其余命中楼层，或在设置中调大「聊天原文最多带几楼」。` } : {}),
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
        ...(cappedBySetting ? { hint: `当前设置限制单次最多读取 ${maxSpan} 楼（已返回 ${start}–${end} 楼）；如需查更早内容可传 search 或分段传 from/to。` } : {}),
        messages: out,
    };
}

function characterFields({ fields } = {}) {
    const ctx = getContext();
    const c = currentCharacter(ctx);
    if (!c) return { error: '未选择角色卡（或在群聊里）' };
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
        return { available: false, message: '当前环境未提供世界书激活追踪数据' };
    }
    if (!snap.entries.length) {
        return { scopeKey: snap.scopeKey, total: 0, entries: [], message: '当前聊天尚未产生世界书扫描追踪记录（至少生成一次回复后才会记录）' };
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
            lastActivatedAt: item.lastActivatedAt ? new Date(item.lastActivatedAt).toLocaleTimeString('zh-CN', { hour12: false }) : null,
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
    if (!ctx) return { error: 'Luker 上下文不可用' };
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
            who: m.is_user ? '用户' : (m.name || i18n('Character')),
            ops: filteredOps,
        });
    }
    out.recentFloorOps = floorOps;
    return out;
}

/** 读取 Luker 生效的正则脚本（全局/角色/预设/插件通道），排查吞字、乱码或状态栏异常。 */
function readRegexScripts({ scope = 'all', search = '', only_enabled = true, id = '' } = {}) {
    const ctx = getContext();
    if (!ctx?.regex) return { available: false, message: '当前环境未暴露正则接口' };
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
                name: String(s.scriptName || s.id || '未命名正则'),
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
    if (!ctx) return { error: 'Luker 上下文不可用' };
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
    if (!ctx) return { error: 'Luker 上下文不可用' };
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
    if (!ctx) return { error: 'Luker 上下文不可用' };

    const safeExtensions = () => {
        const installed = ctx.listExtensionNames?.() || [];
        const disabled = Array.isArray(ctx.extensionSettings?.disabledExtensions)
            ? ctx.extensionSettings.disabledExtensions.map(String)
            : [];
        const disabledSet = new Set(disabled);
        const hookOrder = ctx.extensionSettings?.hook_order?.orderByEvent || null;
        return {
            installedCount: installed.length,
            enabled: installed.filter(n => !disabledSet.has(n)),
            disabled,
            ...(hookOrder && Object.keys(hookOrder).length ? { hookOrder } : {}),
        };
    };

    const safeSearchTools = () => {
        const st = ctx.extensionSettings?.search_tools;
        if (!st || typeof st !== 'object') return { installed: false };
        return {
            installed: true,
            enabled: Boolean(st.enabled),
            preRequestEnabled: Boolean(st.preRequestEnabled),
            provider: String(st.provider || ''),
            lorebookPosition: st.lorebookPosition ?? null,
            lorebookDepth: st.lorebookDepth ?? null,
        };
    };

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
    if (part === 'search_tools') return safeSearchTools();
    if (part === 'sync') return safeSync();

    const ext = safeExtensions();
    const st = safeSearchTools();
    return {
        accountsEnabled: Boolean(ctx.accountsEnabled),
        isMobile: typeof ctx.isMobile === 'function' ? Boolean(ctx.isMobile()) : false,
        locale: typeof ctx.getCurrentLocale === 'function' ? ctx.getCurrentLocale() : '',
        enabledExtensionsCount: ext.enabled.length,
        disabledExtensionsCount: ext.disabled.length,
        searchTools: st,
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
                    error: `「${entry}」匹配到多个条目，请指定更精确的名称`,
                    candidates: fuzzy.map(p => ({ name: p.name || p.identifier, identifier: p.identifier, enabled: p.enabled })),
                };
            }
        }
        return hit
            ? { name: hit.name, identifier: hit.identifier, enabled: hit.enabled, role: hit.role, injection_position: hit.injection_position ?? null, injection_depth: hit.injection_depth ?? null, content: String(hit.content || '') }
            : { error: `没有叫「${entry}」的条目`, available: items.map(p => p.name || p.identifier) };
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
                        out.messageError = `消息索引 ${idx} 越界（共 ${allMsgs.length} 条，范围 0–${Math.max(0, allMsgs.length - 1)}）`;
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
            return snap?.budget || { error: '还没有提示词数据（要先生成一次回复，且是对话补全接口）' };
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
        raw.聊天 = chat.label ? `${chat.label}${chat.group ? '（群聊）' : ''}，${chat.floors} 楼` : '没有打开聊天';
        raw.角色卡 = card?.name || i18n('None selected');
        raw.世界书 = books.length ? books : '无绑定';
        raw.预设 = preset?.name || '';
        raw.连接 = connectionName(ctx);
        raw.提示词 = budget
            ? Object.fromEntries([['合计', budget.total], ['上限', budget.max], ...budget.parts.map(p => [p.label, p.tokens])])
            : '没有数据';
        const vars = variablesPart(ctx);
        if (vars.count > 0 || vars.opFloors > 0) {
            raw.变量 = { 聊天变量数: vars.count, 含操作日志楼层数: vars.opFloors };
        }
        const regexInfo = regexPart(ctx);
        if (regexInfo.disabled) {
            raw.正则 = '扩展已关闭';
        } else if (regexInfo.enabledCount !== null) {
            raw.正则 = `启用 ${regexInfo.enabledCount} 条`;
        }
    }

    if (ctx && (effectiveSources.content || effectiveSources.plugins)) {
        // 与「问问」修改卡片使用同一套识别函数与文案，AI 文字和卡片读的是同一份当前状态
        const tiers = simpleStateSummary(ctx);
        if (tiers) raw.功能档位 = tiers;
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
        const searchToolsCfg = ctx.extensionSettings?.search_tools;
        const searchOn = Boolean(searchToolsCfg?.enabled || searchToolsCfg?.preRequestEnabled);
        if (Array.isArray(installedExt) && installedExt.length) {
            const disabled = new Set(Array.isArray(ctx.extensionSettings?.disabledExtensions) ? ctx.extensionSettings.disabledExtensions : []);
            raw.环境 = {
                启用扩展数: installedExt.filter(n => !disabled.has(n)).length,
                联网搜索: searchOn ? '开' : '关',
            };
        }
    }

    if (effectiveSources.inspector) {
        try {
            raw.最近的请求 = (await listRequests({ limit: 8 })).map(e => describeRequest(e, e.attr));
        } catch (err) {
            console.error('[workbench] failed to list recent requests for overview:', err);
            raw.最近的请求 = i18n('Unreadable');
        }
    }

    if (effectiveSources.frontLogs) {
        const debug = debugLoggingOn();
        raw.调试日志开关 = debug === null ? '未知' : debug ? '开' : '关';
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
    const mod = await import('../request-inspector.js');
    return mod.openRequestInspector?.(requestId);
}

/** Latest non-user, non-system reply in the active chat. */
export function lastReply(ctx = getContext()) {
    const chat = ctx?.chat || [];
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (m && !m.is_user && !m.is_system && m.mes) {
            return `（第 ${i} 楼，${m.name || i18n('Character')}）\n${String(m.mes)}`;
        }
    }
    return '';
}

/** 读取侧栏与总览页「+ 启用更多功能」快捷开关的当前状态（零扩展导入，仅读 extensionSettings）。 */
export function listQuickFeatures(ctx = getContext()) {
    const ext = ctx?.extensionSettings || {};
    const disabled = new Set(Array.isArray(ext.disabledExtensions) ? ext.disabledExtensions.map(String) : []);
    const installed = typeof ctx?.listExtensionNames === 'function' ? new Set(ctx.listExtensionNames().map(String)) : null;
    const isAvailable = (extName, settingKey) => {
        if (disabled.has(extName)) return false;
        if (installed && installed.size > 0) return installed.has(extName) || Boolean(ext[settingKey]);
        return true;
    };
    const items = [
        {
            id: 'memory',
            extName: 'memory-graph',
            settingKey: 'memory_graph',
            label: i18n('Memory graph'),
            note: i18n('Automatically track characters, events and facts across long chats'),
            tone: 'memory',
            advanced: false,
            wsId: 'memory',
            enabled: Boolean(ext.memory_graph?.enabled),
        },
        {
            id: 'orch',
            extName: 'orchestrator',
            settingKey: 'orchestrator',
            label: i18n('Orchestration'),
            note: i18n('Multi-step story direction and plot guidance before replies'),
            tone: 'orch',
            advanced: true,
            wsId: 'orch',
            enabled: Boolean(ext.orchestrator?.enabled),
        },
        {
            id: 'sd',
            extName: 'stable-diffusion',
            settingKey: 'sd',
            label: i18n('Image Generation'),
            note: i18n('Generate story illustrations and manage image studio workflows'),
            tone: 'sd',
            advanced: false,
            wsId: 'sd',
            enabled: Boolean(
                ext.sd?.illustration?.enabled
                || ext.sd?.interactive_mode
                || ext.sd?.function_tool,
            ),
        },
        {
            id: 'search_tools',
            extName: 'search-tools',
            settingKey: 'search_tools',
            label: i18n('Web Search'),
            note: i18n('Let the AI look up online information when needed'),
            tone: 'other',
            advanced: false,
            wsId: '',
            enabled: Boolean(ext.search_tools?.enabled),
        },
    ];
    return items.filter(item => isAvailable(item.extName, item.settingKey));
}

function syncCheckboxElement(id, checked) {
    if (typeof document === 'undefined') return false;
    const box = document.getElementById(id);
    if (!box || box.type !== 'checkbox') return false;
    if (Boolean(box.checked) !== Boolean(checked)) {
        box.checked = Boolean(checked);
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
}

/** 切换工作台「+ 启用更多功能」快捷开关，保存配置并通知注册表即时刷新。 */
export function toggleQuickFeature(id, enabled, ctx = getContext(), registry = defaultRegistry) {
    if (!ctx?.extensionSettings || typeof ctx.extensionSettings !== 'object') return false;
    const next = Boolean(enabled);
    const ext = ctx.extensionSettings;
    if (id === 'memory') {
        ext.memory_graph = ext.memory_graph && typeof ext.memory_graph === 'object' ? ext.memory_graph : {};
        ext.memory_graph.enabled = next;
        syncCheckboxElement('memory_graph_drawer_enabled', next);
    } else if (id === 'orch') {
        ext.orchestrator = ext.orchestrator && typeof ext.orchestrator === 'object' ? ext.orchestrator : {};
        ext.orchestrator.enabled = next;
        syncCheckboxElement('orchestrator_drawer_enabled', next);
    } else if (id === 'sd') {
        ext.sd = ext.sd && typeof ext.sd === 'object' ? ext.sd : {};
        ext.sd.illustration = ext.sd.illustration && typeof ext.sd.illustration === 'object' ? ext.sd.illustration : {};
        ext.sd.illustration.enabled = next;
        ext.sd.illustration.autoGenerate = next;
        syncCheckboxElement('sd_illustration_enabled', next);
        syncCheckboxElement('sd_illustration_auto_generate', next);
        if (!next) {
            ext.sd.interactive_mode = false;
            ext.sd.function_tool = false;
            syncCheckboxElement('sd_interactive_mode', false);
            syncCheckboxElement('sd_function_tool', false);
        }
    } else if (id === 'search_tools') {
        ext.search_tools = ext.search_tools && typeof ext.search_tools === 'object' ? ext.search_tools : {};
        ext.search_tools.enabled = next;
        syncCheckboxElement('search_tools_enabled', next);
    } else {
        return false;
    }
    ctx.saveSettingsDebounced?.();
    if (ctx.eventSource) {
        try {
            if (ctx.eventTypes?.SETTINGS_UPDATED) {
                ctx.eventSource.emit?.(ctx.eventTypes.SETTINGS_UPDATED);
            }
            if (id === 'orch') {
                ctx.eventSource.emit?.('luker.orchestrator.config-changed');
            }
        } catch (err) {
            console.warn('[workbench] failed to emit SETTINGS_UPDATED:', err);
        }
    }
    registry?.notify?.();
    return true;
}

/** 判断是否存在已启用的运行面板生产者（编排 / 预请求搜索 / AI 插图）。 */
export function hasEnabledRunPanelProducer(ctx = getContext()) {
    const ext = ctx?.extensionSettings || {};
    return Boolean(
        ext.orchestrator?.enabled
        || ext.search_tools?.preRequestEnabled
        || ext.sd?.illustration?.enabled,
    );
}

/** 打开原版 Luker 顶栏的连接配置抽屉（API Connections）并切回 Chat 页签。 */
export function openConnectionManagerDrawer() {
    if (typeof document === 'undefined') return false;
    const panel = document.getElementById('rm_api_block');
    const iconEl = document.getElementById('API-status-top');
    if (iconEl && (!panel || !panel.classList.contains('openDrawer'))) {
        iconEl.click();
    }
    const chatTab = document.querySelector('#rm_api_block .connection_profile_mode_tab[data-mode="chat"]');
    if (chatTab && !chatTab.classList.contains('active')) {
        chatTab.click();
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

/** 读取奶人版主页所需的实时快捷状态（搜索引擎、函数调用开关、全局后台辅助模型与预设）。 */
export function readSimpleControls(ctx = getContext()) {
    const ext = ctx?.extensionSettings || {};
    const cm = ext.connectionManager || {};
    return {
        searchProvider: String(ext.search_tools?.provider || 'ddg').trim() || 'ddg',
        functionCalling: Boolean(ctx?.chatCompletionSettings?.function_calling),
        auxiliaryProfile: String(cm.auxiliaryProfile || '').trim(),
        auxiliaryPreset: String(cm.auxiliaryPreset || '').trim(),
    };
}

/** 切换联网搜索引擎并同步原生扩展抽屉下拉框。 */
export function setSearchProvider(providerId, ctx = getContext(), registry = defaultRegistry) {
    if (!ctx?.extensionSettings || typeof ctx.extensionSettings !== 'object') return false;
    const next = String(providerId || '').trim() || 'ddg';
    const ext = ctx.extensionSettings;
    ext.search_tools = ext.search_tools && typeof ext.search_tools === 'object' ? ext.search_tools : {};
    ext.search_tools.provider = next;
    syncSelectEl('search_tools_provider', next);
    persistAndNotify(ctx, registry);
    return true;
}

/** 切换主对话函数调用开关并同步 `#openai_function_calling` 原生控件。 */
export function setFunctionCalling(enabled, ctx = getContext(), registry = defaultRegistry) {
    if (!ctx?.chatCompletionSettings || typeof ctx.chatCompletionSettings !== 'object') return false;
    const next = Boolean(enabled);
    ctx.chatCompletionSettings.function_calling = next;
    syncCheckboxEl('openai_function_calling', next);
    persistAndNotify(ctx, registry);
    return true;
}

/** 更新全局后台辅助模型与拒答覆写预设，落盘并通知工作台刷新。 */
export function setAuxiliaryAi({ profile, preset } = {}, ctx = getContext(), registry = defaultRegistry) {
    if (!ctx?.extensionSettings || typeof ctx.extensionSettings !== 'object') return false;
    const ext = ctx.extensionSettings;
    ext.connectionManager = ext.connectionManager && typeof ext.connectionManager === 'object' ? ext.connectionManager : {};
    if (profile !== undefined) {
        ext.connectionManager.auxiliaryProfile = String(profile || '').trim();
    }
    if (preset !== undefined) {
        ext.connectionManager.auxiliaryPreset = String(preset || '').trim();
    }
    persistAndNotify(ctx, registry);
    return true;
}

/** 打开联网搜索的 API Key 配置入口（优先直点扩展内 Key 管理按钮，否则打开扩展抽屉并定位搜索设置块）。 */
export function openSearchKeySettings() {
    if (typeof document === 'undefined') return false;
    const directBtn = document.querySelector('#search_tools_settings .manage-api-keys[data-key="api_key_tavily"]')
        || document.querySelector('#search_tools_settings .manage-api-keys');
    if (directBtn instanceof HTMLElement) {
        directBtn.click();
        return true;
    }
    const panel = document.getElementById('rm_extensions_block');
    const iconEl = document.querySelector('#extensions-settings-button .drawer-icon');
    if (iconEl instanceof HTMLElement && (!panel || !panel.classList.contains('openDrawer'))) {
        iconEl.click();
    }
    const block = document.getElementById('search_tools_settings');
    if (block) {
        const content = block.querySelector('.inline-drawer-content');
        const toggle = block.querySelector('.inline-drawer-toggle');
        if (toggle instanceof HTMLElement && content && getComputedStyle(content).display === 'none') {
            toggle.click();
        }
        globalThis.requestAnimationFrame?.(() => {
            block.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
        });
    }
    return Boolean(iconEl || block);
}

/** 获取连接管理器（顶栏插头）注册的公开扩展 API（严格零跨边界 import）。 */
function getConnectionManagerApi(ctx = getContext()) {
    const api = ctx?.getExtensionApi?.('connection-manager');
    return api && typeof api === 'object' ? api : null;
}

/** 读取插头连接配置快照（含对话 / 向量嵌入 / 重排三类配置，绝不暴露明文密钥）。 */
export function getApiConnectionsState(ctx = getContext()) {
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
    const cm = ctx?.extensionSettings?.connectionManager || {};
    const selectedProfileId = String(cm.selectedProfile || '');
    const auxiliaryProfile = String(cm.auxiliaryProfile || '');
    const auxiliaryPreset = String(cm.auxiliaryPreset || '');
    const rawProfiles = Array.isArray(cm.profiles) ? cm.profiles : [];
    const mapEntry = (p, mode) => ({
        id: String(p.id || ''),
        name: String(p.name || ''),
        mode,
        api: String(p.api || p.source || ''),
        apiUrl: String(p['api-url'] || p['base-url'] || ''),
        model: String(p.model || ''),
        hasSecret: Boolean(p['secret-id'] || p['proxy-password']),
        isMain: mode === 'cc' && Boolean(selectedProfileId && p.id === selectedProfileId),
        isAuxiliary: mode === 'cc' && Boolean(auxiliaryProfile && p.name === auxiliaryProfile),
    });
    const profiles = rawProfiles.filter(p => p && p.mode === 'cc').map(p => mapEntry(p, 'cc'));
    const embedProfiles = rawProfiles.filter(p => p && p.mode === 'embed').map(p => mapEntry(p, 'embed'));
    const rerankProfiles = rawProfiles.filter(p => p && p.mode === 'rerank').map(p => mapEntry(p, 'rerank'));
    return {
        available: Boolean(api),
        selectedProfileId,
        auxiliaryProfile,
        auxiliaryPreset,
        profiles,
        embedProfiles,
        rerankProfiles,
    };
}

/** 通过服务端代理拉取远端可用模型列表（支持未保存临时 Key 或已有配置 ID，绝不落盘或打印密钥）。 */
export async function fetchApiModels(payload = {}, ctx = getContext()) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.fetchModels !== 'function') {
        return { ok: false, error: i18n('Connection Manager is not available yet') };
    }
    try {
        const res = await api.fetchModels(payload);
        if (res && typeof res === 'object') {
            if (res.ok) {
                return { ok: true, models: Array.isArray(res.models) ? res.models.map(String).filter(Boolean) : [] };
            }
            return { ok: false, error: String(res.error || i18n('Failed to fetch models')) };
        }
        return { ok: false, error: i18n('Failed to fetch models') };
    } catch (err) {
        return { ok: false, error: String(err?.message || err || i18n('Failed to fetch models')) };
    }
}

/** 切换顶栏插头主聊天 API 连接配置并刷新工作台注册表。 */
export async function selectMainApiProfile(idOrName, ctx = getContext(), registry = defaultRegistry) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.selectMainProfile !== 'function') {
        return { ok: false, error: i18n('Connection Manager is not available yet') };
    }
    const res = await api.selectMainProfile(String(idOrName ?? ''));
    registry?.notify?.();
    if (res && typeof res === 'object' && 'ok' in res) return res;
    return { ok: res !== false };
}

/** 更新全局后台打杂 API 与覆写预设并同步顶栏插头。 */
export async function setAuxiliaryApiConfig({ profileName, presetName } = {}, ctx = getContext(), registry = defaultRegistry) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.setAuxiliaryConfig === 'function') {
        const payload = {};
        if (profileName !== undefined) payload.profileName = String(profileName ?? '');
        if (presetName !== undefined) payload.presetName = String(presetName ?? '');
        const res = await api.setAuxiliaryConfig(payload);
        registry?.notify?.();
        if (res && typeof res === 'object' && 'ok' in res) return res;
        return { ok: res !== false };
    }
    const ok = setAuxiliaryAi({ profile: profileName, preset: presetName }, ctx, registry);
    return { ok };
}

/** 在顶栏插头中快速新建对话 / 向量嵌入 / 重排 API 连接并同步到插头。 */
export async function createQuickApiProfile(payload, ctx = getContext(), registry = defaultRegistry) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.createQuickProfile !== 'function') {
        return { ok: false, error: i18n('Connection Manager is not available yet') };
    }
    const res = await api.createQuickProfile(payload);
    if (res?.ok) {
        registry?.notify?.();
    }
    return res || { ok: false, error: i18n('Failed to save API connection') };
}

/** 删除顶栏插头中的指定 API 连接配置并同步清理引用（含记忆图嵌入/重排残留 ID）。 */
export async function deleteApiProfile(profileId, ctx = getContext(), registry = defaultRegistry) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.deleteProfile !== 'function') {
        return { ok: false, error: i18n('Connection Manager is not available yet') };
    }
    const idStr = String(profileId || '');
    const res = await api.deleteProfile(idStr);
    if (res !== false && res?.ok !== false) {
        const mg = ctx?.extensionSettings?.memory_graph;
        let clearedMg = false;
        if (mg && typeof mg === 'object' && idStr) {
            if (mg.embeddingProfileId === idStr) {
                mg.embeddingProfileId = '';
                clearedMg = true;
            }
            if (mg.rerankProfileId === idStr) {
                mg.rerankProfileId = '';
                clearedMg = true;
            }
        }
        if (clearedMg) {
            persistAndNotify(ctx, registry);
        } else {
            registry?.notify?.();
        }
    }
    if (res && typeof res === 'object' && 'ok' in res) return res;
    return { ok: res !== false };
}

function ensureSettingObj(parent, key) {
    if (!parent[key] || typeof parent[key] !== 'object' || Array.isArray(parent[key])) {
        parent[key] = {};
    }
    return parent[key];
}

/** 读取「分开设置各功能后台模型与预设」开关与各子模块真实覆写配置。 */
export function readSplitAuxiliaryModels(ctx = getContext()) {
    const ext = ctx?.extensionSettings || {};
    const mg = ext.memory_graph || {};
    const orch = ext.orchestrator || {};
    const st = ext.search_tools || {};
    const wb = ext.workbench || {};
    const overrides = {
        memoryExtract: String(mg.extractApiPresetName || '').trim(),
        memoryRecall: String(mg.recallApiPresetName || '').trim(),
        memoryEmbedding: String(mg.embeddingProfileId || '').trim(),
        memoryRerank: String(mg.rerankProfileId || '').trim(),
        orchSubagent: String(orch.llmNodeApiPresetName || '').trim(),
        searchAgent: String(st.agentApiPresetName || '').trim(),
        workbenchAi: String(wb.ai?.default?.connection || '').trim(),
    };
    const presetOverrides = {
        memoryExtract: String(mg.extractPresetName || '').trim(),
        memoryRecall: String(mg.recallPresetName || '').trim(),
        orchSubagent: String(orch.llmNodePresetName || '').trim(),
        searchAgent: String(st.agentPresetName || '').trim(),
        workbenchAi: String(wb.ai?.default?.preset || '').trim(),
    };
    const overrideCount = Object.values(overrides).filter(Boolean).length;
    const presetOverrideCount = Object.values(presetOverrides).filter(Boolean).length;
    const hasAnyOverride = overrideCount > 0 || presetOverrideCount > 0;
    const storedFlag = typeof wb.splitAuxiliaryModels === 'boolean' ? wb.splitAuxiliaryModels : null;
    return {
        splitEnabled: storedFlag === null ? hasAnyOverride : storedFlag,
        hasAnyOverride,
        overrideCount,
        presetOverrideCount,
        overrides,
        presetOverrides,
    };
}

/** 切换「分开设置各功能后台模型」开关并持久化到 `extension_settings.workbench.splitAuxiliaryModels`。 */
export function setSplitAuxiliaryEnabled(enabled, ctx = getContext(), registry = defaultRegistry) {
    if (!ctx?.extensionSettings || typeof ctx.extensionSettings !== 'object') return false;
    const wb = ensureSettingObj(ctx.extensionSettings, 'workbench');
    wb.splitAuxiliaryModels = Boolean(enabled);
    persistAndNotify(ctx, registry);
    return true;
}

/** 读写 7 项分功能后台模型的真实配置字段并立即落盘与通知刷新。 */
export function updateSplitAuxiliaryModel(slot, value, ctx = getContext(), registry = defaultRegistry) {
    if (!ctx?.extensionSettings || typeof ctx.extensionSettings !== 'object') return false;
    const ext = ctx.extensionSettings;
    const next = String(value || '').trim();
    if (slot === 'memoryExtract') {
        ensureSettingObj(ext, 'memory_graph').extractApiPresetName = next;
    } else if (slot === 'memoryRecall') {
        ensureSettingObj(ext, 'memory_graph').recallApiPresetName = next;
    } else if (slot === 'memoryEmbedding') {
        ensureSettingObj(ext, 'memory_graph').embeddingProfileId = next;
    } else if (slot === 'memoryRerank') {
        ensureSettingObj(ext, 'memory_graph').rerankProfileId = next;
    } else if (slot === 'orchSubagent') {
        ensureSettingObj(ext, 'orchestrator').llmNodeApiPresetName = next;
    } else if (slot === 'searchAgent') {
        ensureSettingObj(ext, 'search_tools').agentApiPresetName = next;
    } else if (slot === 'workbenchAi') {
        const wb = ensureSettingObj(ext, 'workbench');
        const ai = ensureSettingObj(wb, 'ai');
        const def = ensureSettingObj(ai, 'default');
        def.connection = next;
    } else {
        return false;
    }
    persistAndNotify(ctx, registry, { emitOrchChanged: slot === 'orchSubagent' });
    return true;
}

/** 读写 5 项分功能后台预设的真实配置字段（留空即跟随全局 / 内置默认）并立即落盘与通知刷新。 */
export function updateSplitAuxiliaryPreset(slot, value, ctx = getContext(), registry = defaultRegistry) {
    if (!ctx?.extensionSettings || typeof ctx.extensionSettings !== 'object') return false;
    const ext = ctx.extensionSettings;
    const next = String(value || '').trim();
    if (slot === 'memoryExtract') {
        ensureSettingObj(ext, 'memory_graph').extractPresetName = next;
    } else if (slot === 'memoryRecall') {
        ensureSettingObj(ext, 'memory_graph').recallPresetName = next;
    } else if (slot === 'orchSubagent') {
        ensureSettingObj(ext, 'orchestrator').llmNodePresetName = next;
    } else if (slot === 'searchAgent') {
        ensureSettingObj(ext, 'search_tools').agentPresetName = next;
    } else if (slot === 'workbenchAi') {
        const wb = ensureSettingObj(ext, 'workbench');
        const ai = ensureSettingObj(wb, 'ai');
        const def = ensureSettingObj(ai, 'default');
        def.preset = next;
    } else {
        return false;
    }
    persistAndNotify(ctx, registry, { emitOrchChanged: slot === 'orchSubagent' });
    return true;
}

/** 展开顶栏「插头（API 连接）」高级抽屉面板。 */
export function openPlugDrawer(ctx = getContext()) {
    const api = getConnectionManagerApi(ctx);
    if (typeof api?.openPlugDrawer === 'function') {
        try {
            const opened = api.openPlugDrawer();
            if (opened !== false) return true;
        } catch (err) {
            console.warn('[workbench] connection-manager openPlugDrawer failed:', err);
        }
    }
    return openConnectionManagerDrawer();
}

/** Creates the source object wired into `mountWorkbench()` by default. */
export function createLukerSource(registry = defaultRegistry) {
    return {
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
        askOverview: (opts) => askOverview({ ...opts, registry }),
        askReaders: (opts) => askReaders({ ...opts, registry }),
        askToolsForProviders: () => askToolsForProviders(registry),
        lastReply: () => lastReply(),
        aiRequest: (role, opts) => aiRequest(role, opts),
        aiTest: (role) => aiTest(role),
        listAiChoices: () => listAiChoices(registry),
        promptInfo: (role) => promptInfo(role, registry),
        listQuickFeatures: () => listQuickFeatures(),
        toggleQuickFeature: (id, enabled) => toggleQuickFeature(id, enabled, getContext(), registry),
        hasEnabledRunPanelProducer: () => hasEnabledRunPanelProducer(),
        openConnectionManagerDrawer: () => openConnectionManagerDrawer(),
        openPlugDrawer: () => openPlugDrawer(),
        openSearchKeySettings: () => openSearchKeySettings(),
        getApiConnectionsState: () => getApiConnectionsState(),
        fetchApiModels: (payload) => fetchApiModels(payload),
        selectMainApiProfile: (idOrName) => selectMainApiProfile(idOrName, getContext(), registry),
        setAuxiliaryApiConfig: (patch) => setAuxiliaryApiConfig(patch, getContext(), registry),
        createQuickApiProfile: (payload) => createQuickApiProfile(payload, getContext(), registry),
        deleteApiProfile: (id) => deleteApiProfile(id, getContext(), registry),
        readSplitAuxiliaryModels: () => readSplitAuxiliaryModels(),
        setSplitAuxiliaryEnabled: (enabled) => setSplitAuxiliaryEnabled(enabled, getContext(), registry),
        updateSplitAuxiliaryModel: (slot, val) => updateSplitAuxiliaryModel(slot, val, getContext(), registry),
        updateSplitAuxiliaryPreset: (slot, val) => updateSplitAuxiliaryPreset(slot, val, getContext(), registry),
        applySimplePreset: (id) => applySimplePresetBundle(id, getContext(), registry),
        matchSimplePreset: () => matchSimplePresetBundle(getContext()),
        describeModuleSimplePresets: () => describeModuleSimplePresets(getContext()),
        applyMemoryQuickTier: (tierId) => applyMemoryQuickTier(tierId, getContext(), registry),
        applySearchSimplePreset: (tierId) => applySearchSimplePreset(tierId, getContext(), registry),
        applySdQuickTier: (tierId) => applySdQuickTier(tierId, getContext(), registry),
        applyOrchQuickTier: (tierId) => applyOrchQuickTier(tierId, getContext(), registry),
        readSimpleControls: () => readSimpleControls(),
        setSearchProvider: (providerId) => setSearchProvider(providerId, getContext(), registry),
        setFunctionCalling: (enabled) => setFunctionCalling(enabled, getContext(), registry),
        setAuxiliaryAi: (patch) => setAuxiliaryAi(patch, getContext(), registry),
        testSimpleConnections: () => testSimpleConnections(getContext()),
        checkSimpleSetupHealth: () => checkSimpleSetupHealth(getContext()),
        readCardBinding: () => {
            const ctx = getContext();
            const avatar = currentCardAvatar(ctx);
            return { avatar, name: currentCardName(ctx), bound: isCardBound(ctx, avatar) };
        },
        bindCurrentCard: () => bindCurrentCard(getContext(), registry),
        unbindCurrentCard: () => unbindCurrentCard(getContext(), registry),
        isWizardDone: () => isWizardDone(getContext()),
        markWizardDone: () => markWizardDone(getContext()),
    };
}
