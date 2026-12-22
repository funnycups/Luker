/**
 * Skill-resolution helpers for orchestrator runtimes.
 *
 * Bridges Luker's skill inventory (`skillsApi.list`) with the orchestrator's
 * per-agent visibility model. Each orchestrator mode profile (director / loop /
 * spec / agenda) plus each per-agent config (sub-agent, spec node, agenda
 * worker, loop's single agent) carries an optional `skills: { visible, deny }`
 * field that filters which installed skills the agent sees.
 *
 * Three responsibilities:
 *
 *   - `resolveAgentVisibleSkills({ modeProfile, agentConfig, runtimeContext })`
 *     — load the inventory (with brief in-memory cache), merge the four
 *     scope layers (global → oai-preset → orch-preset → character,
 *     last-wins), then filter by the effective visible/deny lists. Agent-
 *     level visible starting with `"+"` inherits the mode default and
 *     appends; otherwise it replaces. Returns the SkillIndexEntry[] the
 *     agent can see.
 *
 *   - `buildAvailableSkillsBlock(visibleSkills)` — render the
 *     `<available_skills>` system-message block injected into agent task
 *     messages so the model knows which skills exist + their descriptions.
 *
 *   - `invalidateSkillInventory()` — drop the cache. Called on mode switch
 *     and after any skill mutation that arrives from outside this module.
 *
 * The cache is module-global and short-lived (TTL ~5s) — long enough to amortize
 * the four resolver calls a single director turn typically makes (main agent +
 * up to N sub-agents dispatched in the same round) but short enough that user-
 * driven changes (install / delete via UI) become visible without a manual
 * refresh.
 */

import { isAnyBuiltinPresetRefSyntax, isCurrentPresetSentinel } from '../../lib/builtin-presets.js';
import { resolveModeAwarePromptPreset, resolveOrchestratorPromptPreset } from './agent-preset-resolver.js';

const skillsApi = Luker.getContext().skills;

let cachedInventory = null;
let cacheStamp = 0;
const CACHE_TTL_MS = 5000;

// 随出厂附带的导演模式子代理专用 Skills（非 `director-` 前缀的 14 个配套方法论技能）
const DIRECTOR_DEDICATED_SKILL_NAMES = new Set([
    'canon-scout-method-zh',
    'chat-scout-method-zh',
    'continuity-critic-method-zh',
    'draft-writer-style-zh',
    'epistemic-scout-method-zh',
    'event-summary-rules-zh',
    'intent-scout-method-zh',
    'lorebook-scout-method-zh',
    'memory-curator-method-zh',
    'memory-scout-method-zh',
    'notes-curator-method-zh',
    'notes-pickup-scout-method-zh',
    'plot-brainstormer-method-zh',
    'voice-critic-method-zh',
]);

/**
 * 判断某个 Skill 名是否属于导演模式（Director）专属内置技能。
 * 非导演模式在使用通配符 `*` 时默认屏蔽这些技能，避免污染 Spec / Loop / Agenda 的系统提示词；
 * 若用户在 `visible` 中显式写出技能名，则依然按白名单放行。
 *
 * @param {string} name
 * @returns {boolean}
 */
export function isDirectorDedicatedSkillName(name) {
    const value = String(name || '').trim();
    if (!value) return false;
    return value.startsWith('director-') || DIRECTOR_DEDICATED_SKILL_NAMES.has(value);
}

/**
 * Resolve the list of skills visible to an agent.
 *
 * Pipeline:
 *   1. Load (and briefly cache) the full inventory via `skillsApi.list({ scope: 'all' })`.
 *      Network/transport failure collapses to an empty inventory so the
 *      orchestrator never fails closed for a transient REST error — the agent
 *      sees no skills, not a crash.
 *   2. Merge the four scope layers (global → oai-preset → orch-preset →
 *      character) using a Map keyed by skill name. Character-scope wins
 *      by virtue of arriving last in the merge order. orch-preset overrides
 *      oai-preset because orchestration-run-specific bindings are more
 *      specialized than generic chat-completion-preset-wide bindings.
 *   3. Compute effective visible/deny by combining mode and agent lists.
 *      Agent visible starting with `'+'` means "inherit mode default and
 *      append the rest"; otherwise the agent list replaces the mode default
 *      entirely. Deny lists always union (agent deny adds to mode deny).
 *   4. Filter the merged inventory by visible (wildcard `*` matches all)
 *      and deny.
 *
 * @param {object} args
 * @param {object} args.modeProfile - orchestrator mode profile (director, loop, etc.)
 * @param {object|null} args.agentConfig - per-agent config or null for mode-only
 * @param {object} args.runtimeContext - { presetName, characterFile, orchPreset }
 * @returns {Promise<Array>} visible skills (SkillIndexEntry shape)
 */
export async function resolveAgentVisibleSkills({ modeProfile, agentConfig, runtimeContext }) {
    const now = Date.now();
    if (!cachedInventory || (now - cacheStamp) > CACHE_TTL_MS) {
        try {
            cachedInventory = await skillsApi.list({ scope: 'all' });
            cacheStamp = now;
        } catch (e) {
            console.warn('[skill-resolution] failed to load skill inventory:', e?.message || e);
            cachedInventory = [];
            cacheStamp = now;
        }
    }
    const inventoryRaw = Array.isArray(cachedInventory) ? cachedInventory : [];

    // Physical scope merge (later-wins). Building a Map keyed by name gives
    // O(N) merge and natural collision handling — a character-scope skill
    // with the same name as a preset-scope one supersedes it for this turn.
    //
    // Precedence: character > orch-preset > oai-preset > global.
    // orch-preset overrides oai-preset because an orchestration preset is
    // the more specialized binding for an orchestration run — skills
    // deliberately attached to a specific recipe should win over generic
    // preset-wide skills.
    const merged = new Map();
    for (const e of inventoryRaw) {
        if (e?.scope?.kind === 'global') merged.set(e.name, e);
    }
    const presetName = String(runtimeContext?.presetName || '').trim();
    if (presetName && !isAnyBuiltinPresetRefSyntax(presetName) && !isCurrentPresetSentinel(presetName)) {
        for (const e of inventoryRaw) {
            if (e?.scope?.kind === 'preset'
                && e.scope.name === presetName) {
                merged.set(e.name, e);
            }
        }
    }
    if (runtimeContext?.orchPreset) {
        for (const e of inventoryRaw) {
            if (e?.scope?.kind === 'orch-preset'
                && e.scope.mode === runtimeContext.orchPreset.mode
                && e.scope.name === runtimeContext.orchPreset.name) {
                merged.set(e.name, e);
            }
        }
    }
    if (runtimeContext?.characterFile) {
        for (const e of inventoryRaw) {
            if (e?.scope?.kind === 'character'
                && e.scope.characterFile === runtimeContext.characterFile) {
                merged.set(e.name, e);
            }
        }
    }
    const inventory = Array.from(merged.values());

    // Read-only on the inputs: the iteration studio passes its live working
    // profile here, and any field added to it would leak into proposals.
    const modeVisible = Array.isArray(modeProfile?.skills?.visible)
        ? modeProfile.skills.visible : ['*'];
    const modeDeny = Array.isArray(modeProfile?.skills?.deny)
        ? modeProfile.skills.deny : [];
    const agentVisible = Array.isArray(agentConfig?.skills?.visible)
        ? agentConfig.skills.visible : null;
    const agentDeny = Array.isArray(agentConfig?.skills?.deny)
        ? agentConfig.skills.deny : [];

    let effectiveVisible;
    if (!agentVisible || agentVisible.length === 0) {
        effectiveVisible = modeVisible;
    } else if (agentVisible[0] === '+') {
        effectiveVisible = [...modeVisible, ...agentVisible.slice(1)];
    } else {
        effectiveVisible = agentVisible;
    }
    const effectiveDeny = [...new Set([...modeDeny, ...agentDeny])];

    const visibleSet = new Set(effectiveVisible);
    const denySet = new Set(effectiveDeny);
    const wildcard = visibleSet.has('*');

    // 推断当前运行模式：当明确处于非导演模式（spec / loop / agenda / single）时，
    // 通配符 `*` 默认过滤导演模式专用 Skills；显式写入 visible 白名单的技能不受影响。
    const resolvedMode = String(
        runtimeContext?.orchPreset?.mode
        || modeProfile?.mode
        || (Array.isArray(modeProfile?.stages) ? 'spec' : '')
        || (modeProfile?.planner && modeProfile?.agents ? 'agenda' : ''),
    ).trim().toLowerCase();
    const excludeDirectorDedicated = Boolean(resolvedMode && resolvedMode !== 'director');

    return inventory.filter((s) => {
        if (!s || typeof s.name !== 'string') return false;
        if (denySet.has(s.name)) return false;
        const explicitlyVisible = visibleSet.has(s.name);
        if (!wildcard && !explicitlyVisible) return false;
        if (excludeDirectorDedicated && !explicitlyVisible && isDirectorDedicatedSkillName(s.name)) {
            return false;
        }
        return true;
    });
}

/**
 * Build the `<available_skills>` system-message block appended to an
 * agent's task messages.
 *
 * Empty / null input collapses to an empty string so callers can do
 * `systemPrompt + (block ? '\n\n' + block : '')` without conditional guards.
 *
 * @param {Array} visibleSkills
 * @returns {string}
 */
export function buildAvailableSkillsBlock(visibleSkills) {
    if (!Array.isArray(visibleSkills) || visibleSkills.length === 0) return '';
    const lines = visibleSkills
        .filter(s => s && typeof s.name === 'string')
        .map(s => `- ${s.name}: ${String(s.description || '')}`)
        .join('\n');
    if (!lines) return '';
    return [
        '<available_skills>',
        lines,
        '</available_skills>',
        '',
        '(Use skill_read to consult specific content; skill_search to grep within a skill.)',
    ].join('\n');
}

/**
 * Drop the inventory cache. Call on mode switch and after any skill mutation
 * (install / delete / rename / move) that the resolver did not initiate.
 */
export function invalidateSkillInventory() {
    cachedInventory = null;
    cacheStamp = 0;
}

/**
 * Build a `runtimeContext` bag from a SillyTavern context + agent profile.
 *
 * The resolver uses three fields:
 *   - `presetName`  — the chat-completion preset name (e.g. 'rp4'); matched
 *     against `e.scope.name` for preset-scope skills
 *   - `characterFile` — the active character's avatar filename (e.g. 'alice.png')
 *   - `orchPreset`  — active orchestration preset `{mode, name}`; matched
 *     against `e.scope.mode` + `e.scope.name` for orch-preset-scope skills
 *
 * Each is optional; missing values just skip the corresponding scope layer.
 * Callers that want only the character context (no preset routing) can pass
 * a `null` agentProfile. `orchPreset` is only set when the caller supplies
 * a `{mode, name}` pair with non-empty strings on both fields — the four
 * mode-runtime dispatchers (spec / agenda / loop / director) supply this
 * so orch-preset-bound skills merge into the run.
 *
 * @param {object|null} sillyTavernContext - typically `getContext()`
 * @param {object|null} agentProfile - agent config with `promptPresetName`
 * @param {{mode:string, name:string}|null} [orchPreset] - active orchestration
 *   preset scope, if any.
 * @returns {{ presetName?: string, characterFile?: string, orchPreset?: {mode:string, name:string} }}
 */
export function buildSkillRuntimeContext(sillyTavernContext, agentProfile = null, orchPreset = null, options = {}) {
    const ctx = {};
    // Character: read avatar filename from the live characters array if available.
    // `characterId` is the index; `characters[characterId].avatar` is the filename
    // we expose as skill scope id. Defensive fallback for partial contexts.
    try {
        const cid = sillyTavernContext?.characterId;
        if (cid !== undefined && cid !== null && Array.isArray(sillyTavernContext?.characters)) {
            const avatar = sillyTavernContext.characters[cid]?.avatar;
            if (typeof avatar === 'string' && avatar.length > 0) {
                ctx.characterFile = avatar;
            }
        }
    } catch (_) { /* tolerate sparse context shapes */ }

    // Preset: resolve through the same fallback chain used at LLM dispatch time
    // (explicit agent override -> plugin llmNodePresetName -> Workbench/global
    // auxiliary preset, or active main preset when CURRENT_PRESET_SENTINEL is
    // selected), excluding virtual built-in refs.
    if (agentProfile && typeof agentProfile === 'object') {
        const hostCtx = sillyTavernContext || (typeof globalThis.Luker?.getContext === 'function' ? globalThis.Luker.getContext() : null);
        const orchSettings = options?.settings ?? hostCtx?.extensionSettings?.orchestrator;
        const mode = String(orchPreset?.mode || orchSettings?.executionMode || '').trim();
        const role = options?.role === 'main' ? 'main' : 'auxiliary';
        const cid = hostCtx?.characterId;
        const character = (cid !== undefined && cid !== null && Array.isArray(hostCtx?.characters))
            ? (hostCtx.characters[cid] ?? null)
            : null;
        const resolveByName = hostCtx?.character?.presets?.resolveByName;
        const explicitName = String(agentProfile.promptPresetName || '').trim();
        const pluginPreset = String(orchSettings?.llmNodePresetName || '').trim();
        const resolved = role === 'main'
            ? resolveModeAwarePromptPreset({
                explicitName,
                fallbackName: pluginPreset,
                mode: mode || 'director',
                character,
                resolveByName,
            })
            : resolveOrchestratorPromptPreset(hostCtx, {
                role: 'auxiliary',
                mode,
                explicitName,
                pluginPreset,
                character,
                resolveByName,
            });
        if (resolved?.origin === 'current') {
            const activeMainPreset = String(
                hostCtx?.getPresetManager?.('openai')?.getSelectedPresetName?.()
                || hostCtx?.chatCompletionSettings?.preset_settings_openai
                || '',
            ).trim();
            if (activeMainPreset && !isAnyBuiltinPresetRefSyntax(activeMainPreset) && !isCurrentPresetSentinel(activeMainPreset)) {
                ctx.presetName = activeMainPreset;
            }
        } else if (resolved?.name && !isAnyBuiltinPresetRefSyntax(resolved.name) && !isCurrentPresetSentinel(resolved.name)) {
            ctx.presetName = resolved.name;
        }
    }

    // Orch-preset: only lift when the caller supplies a well-formed
    // `{mode, name}` pair. Malformed / partial input silently omits the
    // field so callers can pass `null` / `{}` / stale editor drafts
    // without accidentally activating orch-preset scope filtering with
    // an empty name (which would collide with any orch-preset skill
    // that also has an empty name).
    if (orchPreset && typeof orchPreset === 'object'
        && typeof orchPreset.mode === 'string' && orchPreset.mode.length > 0
        && typeof orchPreset.name === 'string' && orchPreset.name.length > 0) {
        ctx.orchPreset = { mode: orchPreset.mode, name: orchPreset.name };
    }

    return ctx;
}
