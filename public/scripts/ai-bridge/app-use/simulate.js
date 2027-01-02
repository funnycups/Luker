// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Lazy-loaded diagnostic & runtime probe RPC handlers for `/api/ai/ws-bridge`:
 * - `prompt_simulate` (`simulatePromptDryRun`)
 * - `regex_test` (`handleRegexTest`)
 * - `read_frontend_logs` (`handleReadFrontendLogs`)
 * - `read_world_info_trace` (`handleReadWorldInfoTrace`)
 * - `read_last_budget` (`handleReadLastBudget`)
 * - `read_plugin_regex` (`handleReadPluginRegex`)
 */

import { CHAT_SOURCE_MODEL_FIELDS } from '../../lib/connection-field-registry.js';
import { formatOpenAIChatMessages } from '../../lib/tool-turn-replay.js';

const DEFAULT_CHARACTER_NAMES_BEHAVIOR = Object.freeze({
    NONE: -1,
    DEFAULT: 0,
    COMPLETION: 1,
    CONTENT: 2,
});

const DEFAULT_SYSTEM_MESSAGE_TYPES = Object.freeze({
    NARRATOR: 'narrator',
});

function resolveCtx(deps = {}) {
    if (typeof deps.getContext === 'function') {
        return deps.getContext();
    }
    return globalThis.Luker?.getContext?.() || null;
}

function toCount(value) {
    return Math.max(0, Math.round(Number(value) || 0));
}

function splitMesExamplesString(examplesStr, name1 = 'User', name2 = 'Character') {
    const raw = String(examplesStr || '').trim();
    if (!raw) return [];
    const blocks = raw.split(/<START>/i).map((b) => b.trim()).filter(Boolean);
    const out = [];
    for (const block of blocks) {
        const lines = block.replace(/\r/g, '').split('\n');
        const messages = [];
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const userMatch = trimmed.match(/^(?:\{\{user\}\}|user)\s*:\s*(.*)$/i);
            const charMatch = trimmed.match(/^(?:\{\{char\}\}|char)\s*:\s*(.*)$/i);
            if (userMatch) {
                messages.push({ role: 'user', name: name1, content: userMatch[1] });
            } else if (charMatch) {
                messages.push({ role: 'assistant', name: name2, content: charMatch[1] });
            } else if (messages.length > 0) {
                messages[messages.length - 1].content += `\n${trimmed}`;
            } else {
                messages.push({ role: 'system', content: trimmed });
            }
        }
        if (messages.length > 0) {
            out.push(messages);
        }
    }
    return out;
}

function buildIsolatedExtensionPrompts(ctx, cardFields, wiRes) {
    const base = ctx?.extensionPrompts && typeof ctx.extensionPrompts === 'object'
        ? { ...ctx.extensionPrompts }
        : {};

    const personaText = String(cardFields?.persona || '').trim();
    if (personaText && !base.persona) {
        base.persona = { value: personaText, position: 0, depth: 0, role: 0, substitutedValue: personaText };
    }

    const depthPromptText = String(cardFields?.charDepthPrompt || '').trim();
    if (depthPromptText && !base.char_depth_prompt) {
        base.char_depth_prompt = {
            value: depthPromptText,
            position: 1,
            depth: Number.isFinite(Number(cardFields?.charDepthPromptDepth)) ? Number(cardFields.charDepthPromptDepth) : 4,
            role: Number.isFinite(Number(cardFields?.charDepthPromptRole)) ? Number(cardFields.charDepthPromptRole) : 0,
            substitutedValue: depthPromptText,
        };
    }

    const wiDepthList = Array.isArray(wiRes?.worldInfoDepth) ? wiRes.worldInfoDepth : [];
    for (let i = 0; i < wiDepthList.length; i++) {
        const entry = wiDepthList[i];
        const text = Array.isArray(entry?.entries)
            ? entry.entries.map((s) => String(s ?? '').trim()).filter(Boolean).join('\n')
            : String(entry?.content || '').trim();
        if (!text) continue;
        base[`__simulate_wi_depth_${i}`] = {
            value: text,
            position: 1,
            depth: Number.isFinite(Number(entry?.depth)) ? Number(entry.depth) : 4,
            role: Number.isFinite(Number(entry?.role)) ? Number(entry.role) : 0,
            substitutedValue: text,
        };
    }

    return base;
}

/**
 * Runs a dry-run main-chat prompt assembly & World Info activation scan
 * against current persisted state without mutating live chat messages.
 *
 * Drives Luker's full `ctx.generate('normal', {}, true)` pipeline when
 * available so depth-positioned World Info, Memory Graph finalization hooks,
 * persona/depth prompts, prompt-only regexes, example dialogues, and non-OpenAI
 * APIs are all exercised identically to live generation.
 *
 * Rejects immediately with `generation_in_flight` when main-chat generation is
 * active, or `no_active_chat` when no character/group chat is open.
 *
 * @param {{ user_message?: string }} [params]
 * @param {{
 *   getContext?: () => any,
 *   isGenerationInFlight?: () => boolean,
 *   generate?: Function,
 *   prepareOpenAIMessages?: Function,
 *   signal?: AbortSignal | null,
 * }} [deps]
 */
export async function simulatePromptDryRun({ user_message = '' } = {}, deps = {}) {
    if (deps.signal?.aborted) {
        return { ok: false, code: 'aborted', error: 'Prompt simulation cancelled.' };
    }

    const ctx = resolveCtx(deps);
    const inFlight = typeof deps.isGenerationInFlight === 'function'
        ? Boolean(deps.isGenerationInFlight())
        : Boolean(ctx?.isGenerating?.());
    if (inFlight) {
        return {
            ok: false,
            code: 'generation_in_flight',
            error: 'Cannot simulate prompt while a main-chat generation is in flight.',
        };
    }

    const hasActiveTarget = Boolean(
        ctx
        && (
            (ctx.groupId != null && ctx.groupId !== '')
            || (ctx.characterId !== undefined && ctx.characterId !== null && ctx.characterId !== '')
        ),
    );
    if (!hasActiveTarget) {
        return {
            ok: false,
            code: 'no_active_chat',
            error: 'No active character or group chat is open.',
        };
    }

    const syntheticUserMessage = typeof user_message === 'string' && user_message.trim()
        ? {
            name: String(ctx.name1 || 'User'),
            is_user: true,
            is_system: false,
            mes: user_message,
            send_date: Date.now(),
        }
        : null;

    // Preferred path: drive Luker's real dry-run generation pipeline so every
    // hook (WI depth, Memory Graph, persona, prompt regexes, non-OpenAI APIs)
    // executes identically without mutating `ctx.chat`.
    const generateFn = deps.generate ?? ctx.generate ?? ctx.Generate;
    const eventSource = ctx.eventSource;
    const eventTypes = ctx.eventTypes || {};

    if (typeof generateFn === 'function' && eventSource && typeof eventSource.on === 'function') {
        let capturedMessages = null;
        let capturedPromptText = null;

        const onContextReady = (payload) => {
            if (!payload || payload.dryRun !== true) return;
            if (syntheticUserMessage && Array.isArray(payload.coreChat)) {
                payload.coreChat = [...payload.coreChat, syntheticUserMessage];
            }
        };

        const onChatCompletionReady = (eventData) => {
            if (eventData?.dryRun !== true) return;
            if (Array.isArray(eventData.chat)) {
                capturedMessages = eventData.chat.map((m) => (m && typeof m === 'object' ? { ...m } : m));
            }
        };

        const onGenerateAfterData = (generateData, isDryRun) => {
            if (isDryRun !== true) return;
            if (capturedMessages === null && Array.isArray(generateData?.prompt)) {
                capturedMessages = generateData.prompt.map((m) => (m && typeof m === 'object' ? { ...m } : m));
            } else if (capturedMessages === null) {
                const rawText = typeof generateData?.prompt === 'string'
                    ? generateData.prompt
                    : (typeof generateData?.input === 'string' ? generateData.input : null);
                if (rawText !== null) {
                    capturedPromptText = rawText;
                }
            }
        };

        const ctxEvent = eventTypes.GENERATION_CONTEXT_READY;
        const ccEvent = eventTypes.CHAT_COMPLETION_PROMPT_READY;
        const afterDataEvent = eventTypes.GENERATE_AFTER_DATA;

        if (ctxEvent) {
            if (typeof eventSource.makeFirst === 'function') {
                eventSource.makeFirst(ctxEvent, onContextReady);
            } else {
                eventSource.on(ctxEvent, onContextReady);
            }
        }
        if (ccEvent) eventSource.on(ccEvent, onChatCompletionReady);
        if (afterDataEvent) eventSource.on(afterDataEvent, onGenerateAfterData);

        try {
            await generateFn('normal', {}, true);
        } finally {
            if (ctxEvent) eventSource.off?.(ctxEvent, onContextReady);
            if (ccEvent) eventSource.off?.(ccEvent, onChatCompletionReady);
            if (afterDataEvent) eventSource.off?.(afterDataEvent, onGenerateAfterData);
        }

        const activation = typeof ctx.chatWorldInfo?.getActivationTrace === 'function'
            ? await ctx.chatWorldInfo.getActivationTrace()
            : { scopeKey: '', entries: [] };

        const rawCounts = ctx.promptManager?.tokenHandler?.counts;
        const breakdown = rawCounts && typeof rawCounts === 'object' ? { ...rawCounts } : {};
        const totalTokens = Object.values(breakdown)
            .reduce((sum, val) => sum + (Number.isFinite(Number(val)) ? Number(val) : 0), 0);

        if (Array.isArray(capturedMessages)) {
            return {
                ok: true,
                messages: capturedMessages,
                breakdown,
                totalTokens,
                maxContext: Number(ctx.maxContext) || 0,
                activation: activation || { scopeKey: '', entries: [] },
            };
        }

        if (typeof capturedPromptText === 'string') {
            return {
                ok: true,
                messages: [{ role: 'user', content: capturedPromptText }],
                prompt: capturedPromptText,
                breakdown,
                totalTokens,
                maxContext: Number(ctx.maxContext) || 0,
                activation: activation || { scopeKey: '', entries: [] },
            };
        }

        return {
            ok: false,
            code: 'simulation_unavailable',
            error: 'Dry-run generation finished without producing an assembled prompt.',
        };
    }

    // Direct OpenAI assembly path (used in headless/unit-test environments where
    // `ctx.generate` is not wired): formats raw ST floors via the real
    // `formatOpenAIChatMessages` helper so `prepareOpenAIMessages` receives
    // valid `{ role, content }` entries and parsed example dialogues.
    const baseChat = Array.isArray(ctx.chat) ? ctx.chat.slice() : [];
    const simulatedChat = syntheticUserMessage ? [...baseChat, syntheticUserMessage] : baseChat;

    const wiRes = typeof ctx.simulateWorldInfoActivation === 'function'
        ? await ctx.simulateWorldInfoActivation({
            coreChat: simulatedChat,
            dryRun: true,
            type: 'normal',
        })
        : {
            worldInfoBeforeEntries: [],
            worldInfoAfterEntries: [],
            worldInfoDepth: [],
            worldInfoExamples: [],
            anBefore: [],
            anAfter: [],
        };

    const prepareFn = typeof deps.prepareOpenAIMessages === 'function'
        ? deps.prepareOpenAIMessages
        : (await import('../../openai.js')).prepareOpenAIMessages;

    const cardFields = typeof ctx.getCharacterCardFields === 'function'
        ? (ctx.getCharacterCardFields({ chid: ctx.characterId }) || {})
        : {};

    const oaiSettings = ctx.chatCompletionSettings || {};
    const currentApi = oaiSettings.chat_completion_source || 'openai';
    const modelField = CHAT_SOURCE_MODEL_FIELDS[currentApi] || 'openai_model';
    const currentModel = String(oaiSettings[modelField] ?? oaiSettings.openai_model ?? '');
    const formattedMessages = formatOpenAIChatMessages(simulatedChat, {
        currentApi,
        currentModel,
        namesBehavior: oaiSettings.names_behavior ?? DEFAULT_CHARACTER_NAMES_BEHAVIOR.DEFAULT,
        selectedGroup: ctx.groupId || null,
        name1: String(ctx.name1 || 'User'),
        name2: String(ctx.name2 || ''),
        characterNamesBehavior: DEFAULT_CHARACTER_NAMES_BEHAVIOR,
        systemMessageTypes: DEFAULT_SYSTEM_MESSAGE_TYPES,
        ignoreSymbol: ctx.symbols?.ignore || Symbol.for('luker.ignore'),
        getMediaDisplay: typeof ctx.getMediaDisplay === 'function' ? ctx.getMediaDisplay : () => null,
        getMediaIndex: typeof ctx.getMediaIndex === 'function' ? ctx.getMediaIndex : () => 0,
    });

    const formattedExamples = Array.isArray(cardFields.mesExamples)
        ? cardFields.mesExamples
        : splitMesExamplesString(cardFields.mesExamples, String(ctx.name1 || 'User'), String(ctx.name2 || 'Character'));

    const extensionPrompts = buildIsolatedExtensionPrompts(ctx, cardFields, wiRes);

    const prepared = await prepareFn({
        name2: String(ctx.name2 || ''),
        charDescription: String(cardFields.description || ''),
        charPersonality: String(cardFields.personality || ''),
        scenario: String(cardFields.scenario || ''),
        worldInfoBeforeEntries: Array.isArray(wiRes?.worldInfoBeforeEntries) ? wiRes.worldInfoBeforeEntries : [],
        worldInfoAfterEntries: Array.isArray(wiRes?.worldInfoAfterEntries) ? wiRes.worldInfoAfterEntries : [],
        bias: '',
        type: 'normal',
        quietPrompt: '',
        quietImage: null,
        extensionPrompts,
        cyclePrompt: '',
        systemPromptOverride: String(cardFields.system || ''),
        jailbreakPromptOverride: String(cardFields.jailbreak || ''),
        messages: formattedMessages,
        messageExamples: formattedExamples,
    }, true);

    const [messages, tokenCounts] = Array.isArray(prepared) ? prepared : [null, null];
    if (!Array.isArray(messages)) {
        return {
            ok: false,
            code: 'simulation_unavailable',
            error: 'Prompt manager could not assemble a dry-run prompt for the active chat.',
        };
    }

    const activation = typeof ctx.chatWorldInfo?.getActivationTrace === 'function'
        ? await ctx.chatWorldInfo.getActivationTrace()
        : { scopeKey: '', entries: [] };

    const breakdown = tokenCounts && typeof tokenCounts === 'object' ? { ...tokenCounts } : {};
    const totalTokens = Object.values(breakdown).reduce((sum, val) => sum + (Number.isFinite(Number(val)) ? Number(val) : 0), 0);

    return {
        ok: true,
        messages,
        breakdown,
        totalTokens,
        maxContext: Number(ctx.maxContext) || 0,
        activation: activation || { scopeKey: '', entries: [] },
    };
}

/**
 * Runs `ctx.regex.testScript` over an explicit regex definition or a stored
 * script referenced by `scope` + `script_id`, optionally pulling `sample_text`
 * from `chat[floor_index]`.
 */
export async function handleRegexTest(params = {}, deps = {}) {
    const ctx = resolveCtx(deps);
    if (!ctx?.regex || typeof ctx.regex.testScript !== 'function') {
        return { ok: false, code: 'regex_unavailable', error: 'ctx.regex.testScript is unavailable.' };
    }

    let script = null;
    if (params.script && typeof params.script === 'object') {
        script = params.script;
    } else if (params.script_id) {
        const types = ctx.regex.SCRIPT_TYPES || { GLOBAL: 0, SCOPED: 1, PRESET: 2 };
        const scope = String(params.scope || 'all').toLowerCase();
        const candidates = [];
        if (scope === 'all' || scope === 'global') {
            candidates.push(...(ctx.regex.getScriptsByType?.(types.GLOBAL, { allowedOnly: false }) || []));
        }
        if (scope === 'all' || scope === 'character' || scope === 'scoped') {
            candidates.push(...(ctx.regex.getScriptsByType?.(types.SCOPED, { allowedOnly: false }) || []));
        }
        if (scope === 'all' || scope === 'preset') {
            candidates.push(...(ctx.regex.getScriptsByType?.(types.PRESET, { allowedOnly: false }) || []));
        }
        if (scope === 'all' || scope === 'plugin') {
            const allScripts = ctx.regex.getScripts?.({ allowedOnly: false }) || [];
            candidates.push(...allScripts.filter((s) => Boolean(s && typeof s === 'object' && s.__runtime_owner)));
        }
        script = candidates.find((s) => String(s?.id || '') === String(params.script_id)) || null;
        if (!script) {
            return {
                ok: false,
                code: 'script_not_found',
                error: `Regex script "${params.script_id}" was not found in scope "${scope}".`,
            };
        }
    } else {
        script = {
            findRegex: String(params.find_regex ?? params.findRegex ?? ''),
            replaceString: String(params.replace_string ?? params.replaceString ?? ''),
            trimStrings: Array.isArray(params.trim_strings ?? params.trimStrings)
                ? (params.trim_strings ?? params.trimStrings)
                : [],
            substituteRegex: Number(params.substitute_regex ?? params.substituteRegex ?? 0),
            placement: Array.isArray(params.placement) ? params.placement : [],
        };
    }

    let sampleText = params.sample_text ?? params.sampleText;
    if ((sampleText === undefined || sampleText === null) && params.floor_index !== undefined && params.floor_index !== null) {
        const idx = Math.floor(Number(params.floor_index));
        const floor = Array.isArray(ctx.chat) ? ctx.chat[idx] : null;
        if (!floor) {
            return {
                ok: false,
                code: 'floor_not_found',
                error: `Chat floor index ${idx} does not exist.`,
            };
        }
        sampleText = String(floor.mes ?? '');
    }

    return await ctx.regex.testScript({
        script,
        sampleText: String(sampleText ?? ''),
        signal: deps.signal || null,
    });
}

/**
 * Reads in-memory frontend console log entries via `getFrontendLogsSnapshot`.
 */
export async function handleReadFrontendLogs(params = {}, deps = {}) {
    const ctx = resolveCtx(deps);
    if (typeof ctx?.getFrontendLogsSnapshot !== 'function') {
        return { ok: false, code: 'logs_unavailable', error: 'Frontend log buffer is unavailable.' };
    }
    const snapshot = ctx.getFrontendLogsSnapshot({ limit: Infinity }) || {};
    const rawEntries = Array.isArray(snapshot.entries) ? snapshot.entries : [];
    const level = String(params.level || 'all').toLowerCase();
    const needle = String(params.search || '').toLowerCase();
    const levels = level === 'error' ? ['error'] : level === 'warn' ? ['warn', 'error'] : null;

    const filtered = rawEntries
        .filter((e) => !levels || levels.includes(String(e?.level || '')))
        .filter((e) => !needle || String(e?.message || '').toLowerCase().includes(needle));

    const limitNum = Number(params.limit);
    const entries = Number.isFinite(limitNum) && limitNum > 0
        ? filtered.slice(-Math.floor(limitNum))
        : filtered;

    return {
        ok: true,
        total: rawEntries.length,
        matched: filtered.length,
        entries: entries.map((e) => ({
            timestamp: e?.timestamp || null,
            level: String(e?.level || 'log'),
            source: String(e?.source || ''),
            message: String(e?.message || ''),
        })),
    };
}

/**
 * Reads the active chat's World Info activation trace snapshot.
 */
export async function handleReadWorldInfoTrace(_params = {}, deps = {}) {
    const ctx = resolveCtx(deps);
    if (typeof ctx?.chatWorldInfo?.getActivationTrace !== 'function') {
        return { ok: false, code: 'trace_unavailable', error: 'World Info activation trace is unavailable.' };
    }
    const snapshot = await ctx.chatWorldInfo.getActivationTrace();
    return {
        ok: true,
        scopeKey: snapshot?.scopeKey || '',
        entries: Array.isArray(snapshot?.entries) ? snapshot.entries : [],
    };
}

/**
 * Reads the last itemized prompt token breakdown from `getLastItemizedPromptParams`.
 */
export async function handleReadLastBudget(_params = {}, deps = {}) {
    const ctx = resolveCtx(deps);
    if (typeof ctx?.getLastItemizedPromptParams !== 'function') {
        return { ok: false, code: 'budget_unavailable', error: 'Last prompt budget is unavailable.' };
    }
    const p = await ctx.getLastItemizedPromptParams();
    if (!p || typeof p !== 'object') {
        return { ok: true, available: false, budget: null };
    }

    const total = toCount(p.finalPromptTokens);
    const max = toCount(p.thisPrompt_max_context);
    const card = toCount(p.charDescriptionTokens)
        + toCount(p.charPersonalityTokens)
        + toCount(p.scenarioTextTokens)
        + toCount(p.examplesStringTokens);
    const oaiPrompt = toCount(p.oaiPromptTokens);
    const presetText = Math.max(0, oaiPrompt - card);
    const system = toCount(p.oaiSystemTokens)
        || (toCount(p.oaiMainTokens)
            + toCount(p.oaiJailbreakTokens)
            + toCount(p.oaiNudgeTokens)
            + toCount(p.oaiStartTokens)
            + toCount(p.oaiNsfwTokens)
            + toCount(p.oaiImpersonateTokens));
    const world = toCount(p.worldInfoStringTokens);
    const anchors = toCount(p.beforeScenarioAnchorTokens)
        + toCount(p.afterScenarioAnchorTokens)
        + toCount(p.oaiBiasTokens);
    const chat = toCount(p.ActualChatHistoryTokens);

    return {
        ok: true,
        available: true,
        budget: {
            mainApi: p.this_main_api || null,
            total,
            max,
            parts: {
                preset: presetText + system,
                card: Math.min(card, oaiPrompt),
                world,
                other: anchors,
                chat,
            },
            raw: p,
        },
    };
}

/**
 * Reads live plugin-registered runtime regex scripts (non-persisted providers).
 */
export async function handleReadPluginRegex(_params = {}, deps = {}) {
    const ctx = resolveCtx(deps);
    if (typeof ctx?.regex?.getScripts !== 'function') {
        return { ok: false, code: 'regex_unavailable', error: 'ctx.regex is unavailable.' };
    }
    const all = ctx.regex.getScripts({ allowedOnly: false }) || [];
    const pluginScripts = all
        .filter((s) => Boolean(s && typeof s === 'object' && s.__runtime_owner))
        .map((s) => ({
            owner: String(s.__runtime_owner),
            id: String(s.id || ''),
            scriptName: String(s.scriptName || ''),
            disabled: Boolean(s.disabled),
            findRegex: String(s.findRegex || ''),
            replaceString: String(s.replaceString || ''),
            placement: Array.isArray(s.placement) ? s.placement : [],
            markdownOnly: Boolean(s.markdownOnly),
            promptOnly: Boolean(s.promptOnly),
            minDepth: s.minDepth ?? null,
            maxDepth: s.maxDepth ?? null,
            pluginLanes: typeof ctx.regex.getPluginLanes === 'function' ? ctx.regex.getPluginLanes(s) : [],
        }));
    return {
        ok: true,
        total: pluginScripts.length,
        scripts: pluginScripts,
    };
}
