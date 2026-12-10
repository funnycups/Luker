/**
 * Agent / preset / connection-profile resolution for the orchestrator.
 *
 * The orchestrator decides at runtime which connection profile (Chat
 * Completion API config) and which prompt preset to use for each
 * planner / worker / review node. This module owns the pure helpers for
 * that resolution layer:
 *
 *   - Connection-profile listing + sanitization (`getConnectionProfiles`,
 *     `sanitizeConnectionProfileName`, `sanitizeConnectionProfilesForAiPrompt`)
 *   - OpenAI preset listing (`getOpenAIPresetNames`, `sanitizeOpenAIPresetNamesForAiPrompt`)
 *   - Per-preset name extractors (`getPresetApiPresetName`,
 *     `getPresetPromptPresetName`, plus the matching string sanitizers)
 *   - Resolution entry points (`resolveOrchestrationAgentApiPresetName`,
 *     `resolveOrchestrationAgentPromptPresetName`) that fall back to
 *     `settings.llmNodeApiPresetName` / `settings.llmNodePresetName` when
 *     the per-preset values are empty. Both return
 *     `{name, preset, origin}` records (or `null` when nothing is
 *     configured); `origin` is `'card'` for card-embedded matches,
 *     `'global'` for local-global matches, and `null` when the name is
 *     unknown to both sets (in which case `name` is preserved for
 *     display and `preset` is `null`). Callers that only need the name
 *     pass `resolved?.name || ''` straight into
 *     `context.generateTask({ apiPresetName, llmPresetName })`, which
 *     owns connection-profile resolution. `preset` / `origin` are exposed
 *     so downstream code (e.g. the Save To Character Override summary
 *     popup that flags unembedded preset references) can distinguish
 *     card-embedded vs local-global vs unknown references without
 *     another round trip. `resolveOrchestrationAgentApiPresetName`
 *     delegates to `resolveCardFirstPresetName` and
 *     `resolveOrchestrationAgentPromptPresetName` delegates to
 *     `resolveModeAwarePromptPreset` in `agent-preset-resolver.js` —
 *     those same helpers are what director-runtime / director-tools
 *     call so all three orchestrator modes share one resolution path.
 *   - Routing data for the iteration studio (`buildAgentApiRoutingPromptData`,
 *     `buildAgentPromptPresetRoutingPromptData`, combined by
 *     `readAgentPresetRouting`): the available profiles, preset names and
 *     global defaults the `luker_orch_list_preset_routing` tool returns
 *   - `<select>` option renderer (`renderConnectionProfileOptions`)
 *
 * The async `resolveOrchestrationRuntimeWorldInfo` lives here too — it
 * pre-resolves the runtime world-info snapshot once per dispatch so
 * callers can pass the same object to every retry of `generateTask`
 * without re-simulating world info each attempt.
 */

const extension_settings = Luker.getContext().extensionSettings;
import {
    getOpenAIPresetNames,
    renderConnectionProfileOptions as renderSharedConnectionProfileOptions,
} from '../../lens-shared/preset-selectors.js';
import { throwIfAborted } from './abort-utils.js';
import { i18n } from './i18n.js';
import { resolveCardFirstPresetName, resolveModeAwarePromptPreset, resolveOrchestratorTaskAi } from './agent-preset-resolver.js';
import { BUILTIN_PRESET_REFS, CURRENT_PRESET_SENTINEL } from '../../lib/builtin-presets.js';
import {
    hasEffectiveRuntimeWorldInfo,
    normalizeRuntimeWorldInfo,
    normalizeWorldInfoResolverMessages,
    rewriteDepthWorldInfoToAfter,
} from './world-info.js';

// Character-bound preset access is routed through the ctx layer
// (`Luker.getContext().character.presets.*`, wired in st-context.js).
// Direct imports from `/scripts/character/presets.js` cannot be used
// here — that module pulls in `/scripts/st-context.js` →
// `RossAscends-mods.js` → Bowser, which is absent from the Jest lib
// bundle and would break every orchestrator suite that transitively
// imports this module (agenda-profile, editable-spec, editor-persist-
// presets, …).  The ctx layer is the same three-layer surface used by
// third-party extensions (per feedback_api_layered_exposure), so
// consuming it here also proves the surface out.
function getLukerContext() {
    return (typeof Luker !== 'undefined') ? Luker.getContext() : null;
}
function getActiveCharacter(override = null) {
    if (override) return override;
    const ctx = getLukerContext();
    return ctx?.characters?.[ctx?.characterId] ?? null;
}
function listCardBoundPresets(character) {
    const list = getLukerContext()?.character?.presets?.list;
    if (typeof list !== 'function' || !character) return [];
    const result = list(character);
    return Array.isArray(result) ? result : [];
}

const MODULE_NAME = 'orchestrator';

export { getOpenAIPresetNames };

export function getConnectionProfiles() {
    return Luker.getContext().connectionProfiles.list();
}

export function sanitizeConnectionProfileName(value = '') {
    return String(value || '').trim();
}

export function getPresetApiPresetName(preset = null) {
    return sanitizeConnectionProfileName(
        preset?.apiPresetName
        ?? preset?.apiPreset
        ?? preset?.agentApiPresetName
        ?? '',
    );
}

export function sanitizePromptPresetName(value = '') {
    return String(value || '').trim();
}

export function getPresetPromptPresetName(preset = null) {
    return sanitizePromptPresetName(
        preset?.promptPresetName
        ?? preset?.llmPresetName
        ?? preset?.chatCompletionPresetName
        ?? preset?.openAIPresetName
        ?? preset?.agentPromptPresetName
        ?? '',
    );
}

function sanitizeConnectionProfilesForAiPrompt(profiles = getConnectionProfiles()) {
    return (Array.isArray(profiles) ? profiles : [])
        .map((profile) => {
            const name = sanitizeConnectionProfileName(profile?.name);
            if (!name) {
                return null;
            }
            return {
                name,
                api: String(profile?.api || '').trim(),
                model: String(profile?.model || '').trim(),
            };
        })
        .filter(Boolean);
}

/**
 * Return chat-completion preset names available to the AI builder,
 * split by origin so the builder can reason about scope:
 *
 *   - `local_global` — names in the user's global preset library.
 *     Persist across chats and characters. Safe to reference from any
 *     agent profile.
 *   - `card_bound` — names embedded on the currently active character
 *     card only. Travel with the card on export; resolve to the card
 *     copy at runtime (card wins over a same-named local global).
 *     Referencing one of these names from a profile intended for a
 *     different card will fail to resolve on that card.
 *
 * `getOpenAIPresetNames` reads the flat DOM which includes card-bound
 * ghost options (see openai.js:upsertCharacterBoundRuntimeOptions),
 * so we subtract the card set to derive the local-global-only list —
 * mirrors the split used by the `getLocalPresetNames` helper in
 * manage-bound-presets-dialog.js.
 *
 * @param {object} context Luker context
 * @returns {{local_global: string[], card_bound: string[]}}
 */
export function sanitizeOpenAIPresetNamesForAiPrompt(context) {
    const flatNames = getOpenAIPresetNames(context);
    const character = context?.characters?.[context?.characterId];
    const cardList = character ? listCardBoundPresets(character) : [];
    const cardBoundNames = [...new Set(cardList.map(p => String(p?.name || '').trim()).filter(Boolean))];
    const cardNameSet = new Set(cardBoundNames);
    const localGlobalNames = flatNames.filter(name => !cardNameSet.has(name));
    return { local_global: localGlobalNames, card_bound: cardBoundNames };
}

export function buildAgentApiRoutingPromptData(settings = extension_settings[MODULE_NAME]) {
    return {
        global_orchestration_api_preset: sanitizeConnectionProfileName(settings?.llmNodeApiPresetName || ''),
        empty_value_behavior: 'Empty apiPresetName falls back to the global orchestration API preset. If that is also empty, runtime uses the current chat API configuration.',
        default_policy: 'Do not set planner/agent apiPresetName unless the user explicitly asks for a specific provider/model route for that planner or agent.',
        available_connection_profiles: sanitizeConnectionProfilesForAiPrompt(getConnectionProfiles()),
    };
}

export function buildAgentPromptPresetRoutingPromptData(context, settings = extension_settings[MODULE_NAME]) {
    const split = sanitizeOpenAIPresetNamesForAiPrompt(context);
    return {
        global_orchestration_prompt_preset: sanitizePromptPresetName(settings?.llmNodePresetName || ''),
        empty_value_behavior: `Empty promptPresetName inherits the global orchestration chat completion preset. If that is also empty, runtime uses the built-in preset for the active mode: ${BUILTIN_PRESET_REFS.agentDirector} in director mode, or ${BUILTIN_PRESET_REFS.pluginOnly} in single/spec/agenda/loop modes. Use ${CURRENT_PRESET_SENTINEL} to follow the user's active main chat completion preset.`,
        default_policy: 'Do not set planner/agent promptPresetName unless the user explicitly asks for a specific chat completion preset route for that planner or agent.',
        available_builtin_chat_completion_presets: [
            BUILTIN_PRESET_REFS.pluginOnly,
            BUILTIN_PRESET_REFS.agentDirector,
        ],
        current_preset_sentinel: CURRENT_PRESET_SENTINEL,
        // Split by origin so the AI can reason about scope. Card-bound
        // names only resolve on the currently active character card and
        // travel with the card on export; local-global names live in the
        // user's preset library and are safe to reference from any card.
        available_local_global_chat_completion_presets: split.local_global,
        available_card_bound_chat_completion_presets: split.card_bound,
    };
}

/**
 * Result of the iteration studio's `luker_orch_list_preset_routing` tool:
 * the API and prompt-preset routing data, computed on every call from the
 * live settings and the active character card.
 *
 * @param {object} context Luker context
 * @param {object} [settings] orchestrator settings slot
 * @returns {{api: object, prompt: object}}
 */
export function readAgentPresetRouting(context, settings = extension_settings[MODULE_NAME]) {
    return {
        api: buildAgentApiRoutingPromptData(settings),
        prompt: buildAgentPromptPresetRoutingPromptData(context, settings),
    };
}

/**
 * Resolve the API connection profile name an agent should use.
 *
 * For orchestrator agent binding, name resolution is card-first:
 *   1. If the agent's preset object carries an explicit apiPresetName,
 *      look it up on the active card; card-bound match wins over a
 *      same-name local global preset.
 *   2. Otherwise fall back to `settings.llmNodeApiPresetName`.
 *
 * Return shape mirrors `resolveCharacterBoundPresetByName`:
 *   `{ name, preset, origin: 'card' | 'global' | null } | null`
 *
 * `origin: null` marks names that are known to NEITHER the card nor the
 * local global set — the raw name is preserved so callers can surface a
 * "(missing)" hint downstream, and the null tag prevents classifiers
 * (e.g. the Save-to-Character unembedded-preset detector) from misreading
 * an unknown reference as a local-global one.
 *
 * Callers that only need the name string do `resolved?.name || ''` —
 * `context.generateTask` accepts the empty string to mean "inherit
 * runtime defaults", so a null resolve stays backward-compatible.
 *
 * @param {object} settings orchestrator settings slot
 * @param {object|null} preset agent record with optional apiPresetName
 * @param {object|null} [characterOverride] override the active-character
 *        lookup (used by callers that resolve against a specific card,
 *        e.g. Save To Character Override detection)
 * @returns {{name: string, preset: object|null, origin: 'card'|'global'|null} | null}
 */
/**
 * 解析编排节点使用的 API 连接配置名。
 * 默认按 `role: 'auxiliary'` 接入 `context.resolveTaskAi`，留空时自动继承全局后台辅助模型；
 * 若显式传入 `role: 'main'` 则保留主聊天模型。
 *
 * @param {object} settings 编排器设置
 * @param {object|null} preset 节点配置
 * @param {object|null} [characterOverride] 指定角色卡覆盖
 * @param {{role?: 'auxiliary'|'main'}} [options]
 * @returns {{name: string, preset: object|null, origin: 'builtin'|'card'|'global'|null} | null}
 */
export function resolveOrchestrationAgentApiPresetName(settings, preset = null, characterOverride = null, { role = 'auxiliary' } = {}) {
    const ctx = getLukerContext();
    const character = getActiveCharacter(characterOverride);
    const resolveByName = ctx?.character?.presets?.resolveByName;
    const routed = resolveOrchestratorTaskAi(ctx, {
        role,
        ownConnection: getPresetApiPresetName(preset),
        pluginConnection: sanitizeConnectionProfileName(settings?.llmNodeApiPresetName || ''),
    });
    return resolveCardFirstPresetName({
        explicitName: routed?.apiPresetName || '',
        fallbackName: '',
        character,
        resolveByName,
    });
}

/**
 * 解析编排节点使用的对话补全预设名（角色卡优先 + 模式感知内置预设回退）：
 * 按「节点显式设置 → 编排全局默认 `llmNodePresetName` → 全局后台预设 `auxiliaryPreset` → 模式默认内置预设」解析；
 * 其中 director 模式默认回退到 `luker:builtin:agent-director`，其他模式默认回退到 `luker:builtin:plugin-only`。
 *
 * @param {object} settings
 * @param {object|null} preset
 * @param {object|null} [characterOverride]
 * @param {{ mode?: string, role?: 'auxiliary'|'main' }} [options]
 * @returns {{name: string, preset: object|null, origin: 'card'|'global'|'builtin'|'current'|null}}
 */
export function resolveOrchestrationAgentPromptPresetName(
    settings,
    preset = null,
    characterOverride = null,
    { mode = '', role = 'auxiliary' } = {},
) {
    const ctx = getLukerContext();
    const character = getActiveCharacter(characterOverride);
    const resolveByName = ctx?.character?.presets?.resolveByName;
    const effectiveMode = String(mode || settings?.executionMode || '').trim();
    const auxPreset = role === 'main'
        ? ''
        : sanitizePromptPresetName(ctx?.getExtensionApi?.('connection-manager')?.getState?.()?.auxiliaryPreset || '');
    return resolveModeAwarePromptPreset({
        explicitName: getPresetPromptPresetName(preset),
        fallbackName: sanitizePromptPresetName(settings?.llmNodePresetName || '') || auxPreset,
        mode: effectiveMode,
        character,
        resolveByName,
    });
}

export function renderConnectionProfileOptions(selectedName = '', emptyLabel = i18n('(Current API config)')) {
    return renderSharedConnectionProfileOptions(getConnectionProfiles(), sanitizeConnectionProfileName(selectedName), {
        emptyLabel: String(emptyLabel || i18n('(Current API config)')),
        missingLabel: i18n('(missing)'),
    });
}

export async function resolveOrchestrationRuntimeWorldInfo(context, settings, {
    worldInfoMessages = null,
    runtimeWorldInfo = null,
    forceWorldInfoResimulate = false,
    worldInfoType = 'quiet',
    abortSignal = null,
} = {}) {
    const includeWorldInfoWithPreset = settings?.includeWorldInfoWithPreset !== false;
    if (!includeWorldInfoWithPreset) {
        return {};
    }
    throwIfAborted(abortSignal, 'Orchestration aborted.');
    if (!forceWorldInfoResimulate && hasEffectiveRuntimeWorldInfo(runtimeWorldInfo)) {
        return normalizeRuntimeWorldInfo(runtimeWorldInfo);
    }
    const resolverMessages = normalizeWorldInfoResolverMessages(worldInfoMessages);
    if (resolverMessages.length === 0 || typeof context?.resolveWorldInfoForMessages !== 'function') {
        return {};
    }
    const resolved = await context.resolveWorldInfoForMessages(resolverMessages, {
        type: String(worldInfoType || 'quiet'),
        fallbackToCurrentChat: false,
        postActivationHook: rewriteDepthWorldInfoToAfter,
    });
    throwIfAborted(abortSignal, 'Orchestration aborted.');
    return normalizeRuntimeWorldInfo(resolved);
}
