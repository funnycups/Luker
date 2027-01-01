/**
 * Floor-state adapter for the orchestrator extension.
 *
 * Replaces the legacy two-tier persistence scheme (an index namespace
 * `luker_orchestrator_state` listing anchor playable floors, plus one
 * sidecar namespace `luker_orchestrator_anchor_<N>` per anchor) with a
 * single floor-state-managed data namespace `luker_orchestrator_anchors`
 * whose contents are `{ [chatIndex]: snapshot }`.
 *
 * Each commit tags itself at `(userMessageChatIndex, userMessageSwipeId)`
 * and applies one `add /<chatIndex>` patch op. Keying by 0-based
 * `chatIndex` matches `floor-state`'s own `commit.floor` invariant:
 *
 *   - `/hide` toggling `is_system` on earlier messages does NOT shift
 *     `chatIndex`, so prior snapshots remain valid and never collide
 *   - swipe of the anchored user turn → commit filtered out by floor-state's
 *     swipe map → the snapshot disappears, exactly what we want
 *   - tail truncation past the anchored floor → commit filtered out by
 *     `truncateCommits` → the snapshot disappears
 *   - branch creation → floor-state's CHAT_BRANCH_CREATED handler copies
 *     surviving commits into the new chat's log → snapshots follow the branch
 *
 * Edit invalidation (the user changes the anchored message text without
 * deleting it) is NOT handled here. The orchestrator stores the anchor's
 * content hash inside each snapshot, and consumers re-validate the hash
 * against the live message before reuse — so stale entries simply fail
 * the validity check instead of being proactively scrubbed. The trade-off
 * is a few orphan KB in the sidecar until the floor is itself deleted /
 * overwritten by a new orchestration; it buys ~150 lines of removed range-
 * invalidation code.
 *
 * Legacy upgrade is one-shot per chat (schema v0 → v2 and v1 → v2):
 *   - v0 (pre-floor-state sidecars) replays each legacy anchor directly
 *     at its resolved 0-based `chatIndex` and deletes the legacy sidecars.
 *   - v1 (floor-state logs keyed by `/<playableFloor>`) rewrites every
 *     surviving commit's patch path to `/<commit.floor>` via `fs.reset()`,
 *     recovering any turns that had collided under sliding-window `/hide`.
 * A `__schema` sidecar marks `SCHEMA_VERSION` complete so the upgrade is
 * idempotent across reloads.
 */

import {
    isStoredOrchestrationSnapshotValidForMessages,
    normalizeAnchorChatIndex,
    normalizeOrchestrationSnapshot,
} from './anchors.js';
import { DEFAULT_LOOP_SYSTEM_PROMPT } from './loop-default-prompt.js';
import { sanitizeCustomTools } from './custom-tools-sanitize.js';
import { seedDefaultCustomToolsIfNeeded } from './seed-default-custom-tools.js';
import { getChatStateTargetKey } from '../../lib/chat-integrity-recovery.js';
import { STATE_ERROR_REASONS } from '../../lib/state-errors.js';
import { sanitizeLorebookFilter } from './lorebook-filter.js';

const STATE_NAMESPACE = 'luker_orchestrator_anchors';
const FLOOR_LOG_NAMESPACE = `${STATE_NAMESPACE}__floor_log`;
const SCHEMA_NAMESPACE = `${STATE_NAMESPACE}__schema`;
const LEGACY_INDEX_NAMESPACE = 'luker_orchestrator_state';
const LEGACY_ANCHOR_NAMESPACE_PREFIX = 'luker_orchestrator_anchor_';
const SCHEMA_VERSION = 2;

/**
 * Canonical Layer-2 memory tool names. Mirrors the `MEMORY_TOOL_NAMES`
 * frozen export in `memory-graph/orchestrator-tools.js`. Inlined here
 * (rather than imported) to avoid coupling orchestrator persistence to
 * the memory-graph extension's internal module — orchestrator already
 * treats Layer-2 names as an external contract for the legacy-flag
 * translator path. If a memory tool is added / removed, update BOTH
 * lists; the registration test in
 * `tests/memory-graph/orchestrator-tools-register.test.js` will catch
 * drift on the memory-graph side.
 */
const MEMORY_TOOL_NAMES = Object.freeze([
    'memory_list_candidates',
    'memory_edge_summary',
    'memory_node_brief',
    'memory_expand_seeds',
    'memory_schema',
    'memory_keyword_search',
    'memory_vector_search',
    'memory_find_by_name',
    'memory_compaction_candidates',
    'memory_node_create',
    'memory_node_edit',
    'memory_node_delete',
    'memory_link_upsert',
    'memory_link_delete',
    'memory_compact_nodes',
]);

/**
 * Canonical Layer-2 search tool names. Mirrors the `SEARCH_TOOL_NAMES`
 * frozen export in `search-tools/orchestrator-tools.js`. Inlined here
 * (rather than imported) to keep the legacy-flag translator path
 * loosely coupled — same rationale as MEMORY_TOOL_NAMES above. If a
 * search tool is added / removed, update BOTH lists; the registration
 * test in `tests/search-tools/orchestrator-tools-register.test.js`
 * will catch drift on the search-tools side.
 */
const SEARCH_TOOL_NAMES = Object.freeze([
    'search_search',
    'search_visit',
]);

/**
 * Loop execution mode marker (V3 profile schema). Lives next to
 * `ORCH_EXECUTION_MODE_SPEC` / `ORCH_EXECUTION_MODE_AGENDA` defined in
 * `defaults.js`; we keep the loop literal here because the loop profile's
 * canonical sanitizer (`sanitizeLoopProfile`) is colocated with the
 * floor-state binding it ultimately persists into.
 */
export const ORCH_EXECUTION_MODE_LOOP = 'loop';

/**
 * Frozen V3 default profile. Callers should always run input through
 * `sanitizeLoopProfile` rather than mutating this object — the freeze is
 * a guardrail, not the contract.
 *
 * Field semantics:
 *
 *   - mode                  literal 'loop'; coerced on every sanitize
 *   - apiPresetName         Connection Manager profile (empty = global)
 *   - promptPresetName      chat completion preset (empty = global)
 *   - system_prompt         agent system instruction; missing falls back to
 *                            `DEFAULT_LOOP_SYSTEM_PROMPT` so fresh installs
 *                            ship with a usable RP director prompt. Existing
 *                            user-authored values (including explicit empty
 *                            string) are preserved verbatim.
 *   - tools.note.{open, close}  persistent note tool (per-chat, cross-run);
 *                            `close` lets the agent prune notes whose role
 *                            is exhausted (foreshadowing fired, setting
 *                            superseded) so the system-prompt note block
 *                            doesn't degenerate into noise
 *   - tools.chat.{read_range, search}  in-chat history tools
 *   - tools.lorebook.{world_book_list, list, search, get}  world-info lookup tools
 *   - tools.custom.{memory_*, search_*, ...}  Layer-2 extension tools
 *                            (registered by memory-graph / search-tools)
 *                            and any Layer-3 character-card customTools.
 *                            memory-graph and search-tools verbs default
 *                            ON via LOOP_PROFILE_DEFAULTS so first-run
 *                            users keep their out-of-box tool pipeline.
 *                            Legacy `tools.memory.<verb>` /
 *                            `tools.search.<verb>` inputs are translated
 *                            into `tools.custom.memory_<verb>` /
 *                            `tools.custom.search_<verb>` by
 *                            `sanitizeAgentToolFlags` so upgraded
 *                            profiles keep their enabled set.
 *   - tools.finalize        FORCED true; the loop has no other terminator
 *   - max_rounds            tool-call round budget; floored at 1
 *   - wall_clock_budget_ms  loop deadline; floored at 10000ms (10s)
 *   - capsule_inject        same shape as spec/agenda capsule injection
 */
/**
 * Default Layer-2 customs seed shared across loop / agenda / spec /
 * director. memory-graph + search-tools register these tools at startup;
 * a fresh profile ships with them all enabled so first-run users get the
 * same out-of-box pipeline they had before the namespace drop. Per-
 * profile `tools.custom.<name>` and per-agent override panels can flip
 * individual entries off.
 *
 * The plugin's own enable flag still gates execution at runtime — when
 * search-tools is disabled the Layer-2 exec raises SEARCH_DISABLED /
 * SEARCH_UNAVAILABLE as a structured error.
 */
export const DEFAULT_LAYER2_CUSTOMS = Object.freeze({
    memory_schema: true,
    memory_list_candidates: true,
    memory_edge_summary: true,
    memory_node_brief: true,
    memory_expand_seeds: true,
    memory_keyword_search: true,
    memory_vector_search: true,
    memory_find_by_name: true,
    memory_compaction_candidates: true,
    memory_node_create: true,
    memory_node_edit: true,
    memory_node_delete: true,
    memory_link_upsert: true,
    memory_link_delete: true,
    memory_compact_nodes: true,
    search_search: true,
    search_visit: true,
});

/**
 * Merge a tools-shaped input with the default Layer-2 customs seed using
 * the priority chain:
 *
 *   1. caller's explicit `tools.custom.<name>` (always wins)
 *   2. caller's legacy `tools.memory.<verb>` / `tools.search.<verb>`
 *      (auto-translated; respected so an explicit user `false` overrides
 *      the default-on seed)
 *   3. DEFAULT_LAYER2_CUSTOMS (memory_* / search_* default enabled)
 *
 * Returns a NEW input object with merged `custom` and the legacy memory /
 * search namespaces dropped (already translated). Caller hands the
 * result to `sanitizeAgentToolFlags` for the final shape.
 *
 * Used by loop (seeded directly), agenda, and spec sanitizers to ship
 * first-run profiles with the dogfood tools enabled.
 */
export function seedDefaultLayer2Customs(input) {
    const tools = input && typeof input === 'object' ? input : {};
    const callerCustom = tools.custom && typeof tools.custom === 'object'
        ? tools.custom
        : {};
    const translatedFromLegacy = {};
    const legacyMemory = tools.memory && typeof tools.memory === 'object'
        ? tools.memory
        : {};
    for (const [verb, on] of Object.entries(legacyMemory)) {
        translatedFromLegacy[`memory_${verb}`] = on !== false;
    }
    const legacySearch = tools.search && typeof tools.search === 'object'
        ? tools.search
        : {};
    for (const [verb, on] of Object.entries(legacySearch)) {
        translatedFromLegacy[`search_${verb}`] = on !== false;
    }
    const mergedCustom = {
        ...DEFAULT_LAYER2_CUSTOMS,
        ...translatedFromLegacy,
        ...callerCustom,
    };
    return { ...tools, memory: undefined, search: undefined, custom: mergedCustom };
}

export const LOOP_PROFILE_DEFAULTS = Object.freeze({
    mode: ORCH_EXECUTION_MODE_LOOP,
    apiPresetName: '',
    promptPresetName: '',
    system_prompt: DEFAULT_LOOP_SYSTEM_PROMPT,
    tools: Object.freeze({
        note: Object.freeze({ open: true, close: true }),
        chat: Object.freeze({ read_range: true, search: true }),
        lorebook: Object.freeze({ world_book_list: true, list: true, search: true, get: true, force_activate: true }),
        custom: { ...DEFAULT_LAYER2_CUSTOMS },
        finalize: true,
    }),
    max_rounds: 40,
    capsule_inject: Object.freeze({
        position: 'atDepth',
        depth: 0,
        role: 'system',
        customInstruction: '',
    }),
});

const LOOP_MAX_ROUNDS_FLOOR = 1;

function floorInteger(value, lo, fallback) {
    // Treat null / undefined / NaN / non-numeric strings as "missing" and
    // fall back. Explicit numeric inputs (including 0 and negatives) are
    // floored at `lo` so the algorithm still has a meaningful minimum
    // (zero rounds = the loop never advances). No upper cap — users who
    // want 9999 get 9999.
    if (value === null || value === undefined) return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(lo, Math.floor(n));
}

function readBooleanFlag(input, defaultValue) {
    // Treats only an explicit `false` as a disable signal — every other
    // shape (undefined / true / truthy / falsy non-false / non-boolean)
    // collapses to the default. This matches the plan's "default-on"
    // ergonomics: callers pass `{ tools: { chat: { search: false } }}` to
    // disable, and missing fields stay enabled.
    if (input === false) return false;
    if (input === true) return true;
    return defaultValue;
}

function sanitizeLoopToolFlags(input) {
    // Loop mode defaults every flag ON — the agent has the full tool set
    // unless the user explicitly disables a flag. `sanitizeAgentToolFlags`
    // below is the shared sanitizer; for spec / agenda nodes it defaults
    // OFF (no tools) when no input was provided. Loop's all-on policy
    // stays the standalone outlier because loop has no "inherit"
    // semantics — its profile root *is* the tools spec.
    //
    // memory + search live in Layer-2 (`tools.custom.<name>`) now;
    // `seedDefaultLayer2Customs` resolves the priority chain (caller's
    // explicit customs > caller's legacy memory/search verbs > the
    // default-on seed) before the shared sanitizer sees the result, so
    // a bare loop profile keeps the same enabled tool set it had before
    // the namespace drop.
    const seeded = seedDefaultLayer2Customs(input);
    return sanitizeAgentToolFlags(seeded, { defaultAllOn: true, forceFinalize: true });
}

/**
 * Canonical tool-flag sanitizer used by spec node / agenda agent /
 * profile defaultTools / loop profile. Caller picks the default disposition:
 *
 *   - `defaultAllOn: true`  → missing fields default to enabled. Used by
 *                              loop mode where the agent always has tools.
 *   - `defaultAllOn: false` → missing fields default to disabled. Used by
 *                              spec / agenda where tools are opt-in.
 *
 * `forceFinalize: true` forces `finalize: true` regardless of input. Loop
 * needs it (the agent has no other terminator); spec / agenda nodes don't,
 * since their wrapping driver provides its own finalize when the cascade
 * resolves to a non-empty tool set.
 *
 * Returns the canonical flag object. The cascade is performed elsewhere
 * (`resolveAgentToolFlags`) — this function never returns null; it always
 * builds a complete shape. Callers wanting "inherit" semantics pass
 * `null` / `undefined` to the cascade resolver directly.
 */
export function sanitizeAgentToolFlags(input, { defaultAllOn = false, forceFinalize = false } = {}) {
    const def = Boolean(defaultAllOn);
    const tools = input && typeof input === 'object' ? input : {};
    const noteIn = tools.note && typeof tools.note === 'object' ? tools.note : {};
    const chatIn = tools.chat && typeof tools.chat === 'object' ? tools.chat : {};
    const lorebookIn = tools.lorebook && typeof tools.lorebook === 'object' ? tools.lorebook : {};
    const collabIn = tools.collab && typeof tools.collab === 'object' ? tools.collab : {};
    const messageIn = tools.message && typeof tools.message === 'object' ? tools.message : {};
    const customIn = tools.custom && typeof tools.custom === 'object' ? tools.custom : {};
    const customOut = {};
    for (const [k, v] of Object.entries(customIn)) {
        customOut[String(k)] = v !== false;
    }
    // Legacy → custom translator. memory + search tools used to live in
    // their own top-level namespaces; they are now Layer-2 extension tools
    // registered by memory-graph / search-tools. Translate any legacy
    // `tools.memory.<verb>` / `tools.search.<verb>` flags to
    // `tools.custom.memory_<verb>` / `tools.custom.search_<verb>` so an
    // upgraded profile keeps the same enabled tool set after the namespace
    // drop. User's explicit `custom.<name>` setting wins over the
    // translated legacy flag.
    //
    // Override-mode discipline (defaultAllOn === false): the pre-Layer-2
    // namespace contract was "unspecified verbs default off" regardless of
    // whether the caller mentioned the namespace at all. To preserve that
    // we emit an explicit `false` for every memory_* / search_* verb the
    // caller did NOT explicitly enable — otherwise Layer-2's default-on
    // policy (`customFlags[name] !== false`) would expose every memory /
    // search tool to override-mode callers (sub-agents) that never asked
    // for them.
    //
    // In default-all-on mode (loop) we leave unspecified verbs undefined
    // so the default-on policy applies as before.
    const legacyMemory = tools.memory && typeof tools.memory === 'object' ? tools.memory : null;
    for (const fullName of MEMORY_TOOL_NAMES) {
        const verb = fullName.slice('memory_'.length);
        if (customOut[fullName] !== undefined) continue; // explicit custom.<name> wins
        const explicit = legacyMemory ? legacyMemory[verb] : undefined;
        if (explicit !== undefined) {
            customOut[fullName] = explicit !== false;
        } else if (!def) {
            // Override mode: omitted verbs are explicitly off, matching
            // the pre-Layer-2 namespace contract.
            customOut[fullName] = false;
        }
        // else (defaultAllOn=true, omitted verb): leave undefined →
        // Layer-2 default-on policy applies in getEnabledToolSchemas.
    }
    const legacySearch = tools.search && typeof tools.search === 'object' ? tools.search : null;
    for (const fullName of SEARCH_TOOL_NAMES) {
        const verb = fullName.slice('search_'.length);
        if (customOut[fullName] !== undefined) continue; // explicit custom.<name> wins
        const explicit = legacySearch ? legacySearch[verb] : undefined;
        if (explicit !== undefined) {
            customOut[fullName] = explicit !== false;
        } else if (!def) {
            // Override mode: omitted verbs are explicitly off, matching
            // the pre-Layer-2 namespace contract.
            customOut[fullName] = false;
        }
        // else (defaultAllOn=true, omitted verb): leave undefined →
        // Layer-2 default-on policy applies in getEnabledToolSchemas.
    }
    return {
        note: {
            // New keys (open/close) win over legacy keys (add/delete). When the
            // new key is missing we read the legacy key as a one-shot migration
            // so persisted profiles authored before the rename keep working;
            // when both are missing we fall back to the namespace default.
            // After this layer no caller should ever observe `add` / `delete` —
            // the canonical shape is always { open, close }.
            open: readBooleanFlag(noteIn.open, readBooleanFlag(noteIn.add, def)),
            close: readBooleanFlag(noteIn.close, readBooleanFlag(noteIn.delete, def)),
        },
        chat: {
            read_range: readBooleanFlag(chatIn.read_range, def),
            search: readBooleanFlag(chatIn.search, def),
        },
        lorebook: {
            world_book_list: readBooleanFlag(lorebookIn.world_book_list, def),
            list: readBooleanFlag(lorebookIn.list, def),
            search: readBooleanFlag(lorebookIn.search, def),
            get: readBooleanFlag(lorebookIn.get, def),
            // force_activate is a write-mode tool but it is one of the
            // primary value-adds of loop/spec/agenda over a static WI
            // pass — defaults to on for new profiles. Users who don't
            // want it can flip it off in the editor or via iter-studio.
            force_activate: readBooleanFlag(lorebookIn.force_activate, def),
        },
        custom: customOut,
        // Director-only collaboration verbs. Sub-agents never see these
        // tools regardless of flag value (buildSubAgentToolSchemas hard-
        // excludes them — only the main agent dispatches). For other
        // modes (loop / spec / agenda) these flags are inert: those
        // runtimes don't construct the dispatcher schemas, so the field
        // round-trips through the profile but has no effect. Same inert
        // pattern applies to `message` below.
        collab: {
            dispatch_subagent: readBooleanFlag(collabIn.dispatch_subagent, def),
            dispatch_inline_subagent: readBooleanFlag(collabIn.dispatch_inline_subagent, def),
        },
        // Message-editing opt-in for BOTH main agent and sub-agents —
        // no role-based special-casing. `buildMainAgentToolSchemas` and
        // `buildSubAgentToolSchemas` both read `tools.message.<verb>`;
        // the shipping default main agent has an explicit `tools`
        // override that enables both flags (see
        // `buildDefaultMainAgentToolsOverride` in director-defaults.js),
        // sub-agents inherit the profile default (both off). Either
        // role can be flipped in its Tools override panel.
        //
        // Follows the same per-namespace default as other flag groups:
        // `def` (from `defaultAllOn`) so "Enable all" / "Disable all"
        // on the profile default panel act uniformly across every
        // visible toggle.
        //
        // The "default new profile ships with sub-agent message editing
        // OFF" contract is enforced ONE level up, in
        // `buildFullDirectorTools` / `buildMinimalDirectorTools`, which
        // pass `message: { write_message: false, apply_message_patches: false }`
        // explicitly in their input — the only two callers that mint a
        // brand-new profile with `defaultAllOn: true`. Legacy profile
        // upgrades run through `sanitizeDirectorProfile`, which uses
        // `defaultAllOn: !hasToolsBlock` — old profiles have a tools
        // block, so upgrade uses `defaultAllOn: false` and the missing
        // message namespace lands as false without any special-casing
        // here. A separate legacy-message-migration in
        // `sanitizeDirectorProfile` synthesizes a mainAgent.tools
        // override on pre-message-feature profiles so the main agent
        // does not silently lose its pre-flag write/patch power.
        //
        // Finalize is not represented — sub-agents cannot commit / end
        // the turn regardless of flag; main agent finalize is
        // unconditional (turn-terminator ownership).
        message: {
            write_message: readBooleanFlag(messageIn.write_message, def),
            apply_message_patches: readBooleanFlag(messageIn.apply_message_patches, def),
        },
        // `finalize` is the only tool the agent can use to stop a tool
        // loop. Loop mode (and spec/agenda nodes that opt into tools)
        // need it forced true so the wrapper driver has a known
        // terminator. Pure-default callers (no `forceFinalize`) still
        // get the default disposition.
        finalize: forceFinalize ? true : readBooleanFlag(tools.finalize, def),
    };
}

/**
 * Optional-input variant: `null` / `undefined` mean "inherit from upstream"
 * and pass through unchanged. Otherwise delegates to
 * `sanitizeAgentToolFlags` with the caller's defaults. Used by spec node
 * and agenda agent sanitizers where the persisted shape is `null | object`.
 */
export function sanitizeOptionalAgentToolFlags(input, opts = {}) {
    if (input === null || input === undefined) return null;
    return sanitizeAgentToolFlags(input, opts);
}

/**
 * Cascade resolver for an agent invocation. Returns the canonical flag
 * object to apply at runtime:
 *
 *   1. If the node / agent has its own `tools` field set (object), use it.
 *   2. Otherwise, fall back to the profile's `defaultTools` (object).
 *   3. Otherwise, return the built-in fallback (`builtinDefault`, which
 *      callers can pass as either an all-off shape — spec / agenda — or
 *      an all-on shape — single mode if it ever opts in).
 *
 * All three layers should already be sanitized; this helper just picks
 * the highest-priority non-null one.
 */
export function resolveAgentToolFlags(nodeTools, profileDefaultTools, builtinDefault = null) {
    if (nodeTools && typeof nodeTools === 'object') return nodeTools;
    if (profileDefaultTools && typeof profileDefaultTools === 'object') return profileDefaultTools;
    if (builtinDefault && typeof builtinDefault === 'object') return builtinDefault;
    return null;
}

/**
 * Returns true when any flag in the canonical shape is enabled. Used
 * by spec / agenda runtime to decide whether a node needs the
 * multi-round tool-loop driver instead of the single-forced-function
 * code path. `finalize` alone doesn't count as "enabled tools" — the
 * tool loop is pointless without at least one non-terminator tool.
 *
 * `tools.custom` is walked too so Layer-2 / Layer-3 tools (memory-graph,
 * search-tools, character-card customTools) opt the loop driver in even
 * when no builtin namespace has a true flag.
 */
export function hasAnyToolEnabled(flags) {
    if (!flags || typeof flags !== 'object') return false;
    const groups = ['note', 'chat', 'lorebook'];
    for (const group of groups) {
        const bag = flags[group];
        if (bag && typeof bag === 'object') {
            for (const key of Object.keys(bag)) {
                if (bag[key] === true) return true;
            }
        }
    }
    const custom = flags.custom;
    if (custom && typeof custom === 'object') {
        for (const key of Object.keys(custom)) {
            if (custom[key] === true) return true;
        }
    }
    return false;
}

function sanitizeLoopCapsuleInject(input) {
    const inject = input && typeof input === 'object' ? input : {};
    return {
        position: typeof inject.position === 'string' && inject.position
            ? inject.position
            : LOOP_PROFILE_DEFAULTS.capsule_inject.position,
        depth: Number.isFinite(Number(inject.depth))
            ? Math.floor(Number(inject.depth))
            : LOOP_PROFILE_DEFAULTS.capsule_inject.depth,
        role: typeof inject.role === 'string' && inject.role
            ? inject.role
            : LOOP_PROFILE_DEFAULTS.capsule_inject.role,
        customInstruction: typeof inject.customInstruction === 'string'
            ? inject.customInstruction
            : LOOP_PROFILE_DEFAULTS.capsule_inject.customInstruction,
    };
}

/**
 * Canonical V3 loop-profile normalizer. Coerces the input into the
 * runtime shape, clamps numeric budgets to the hard bounds, forces the
 * mode literal and `tools.finalize` regardless of caller intent, and
 * fills missing tool flags with the default-on state.
 *
 * Mirrors the role `sanitizeSpec` plays for V1 and `sanitizeAgendaWorkingProfile`
 * for V2. There is intentionally no top-level dispatcher in this module
 * (V1 and V2 sanitizers each live next to their data); callers that
 * need to choose between sanitizers do so by inspecting `input?.mode`
 * upstream (e.g. `runOrchestration` in main.js).
 *
 * @param {object | null | undefined} input
 * @returns {{
 *   mode: 'loop',
 *   apiPresetName: string,
 *   promptPresetName: string,
 *   system_prompt: string,
 *   tools: {
 *     note: { open: boolean, close: boolean },
 *     chat: { read_range: boolean, search: boolean },
 *     lorebook: { world_book_list: boolean, list: boolean, search: boolean, get: boolean },
 *     custom: { [toolName: string]: boolean },
 *     finalize: true,
 *   },
 *   max_rounds: number,
 *   capsule_inject: { position: string, depth: number, role: string, customInstruction: string },
 * }}
 */
export function sanitizeLoopProfile(input) {
    const source = input && typeof input === 'object' ? input : {};
    const out = {
        mode: ORCH_EXECUTION_MODE_LOOP,
        apiPresetName: source.apiPresetName == null ? '' : String(source.apiPresetName),
        promptPresetName: source.promptPresetName == null ? '' : String(source.promptPresetName),
        // Missing field (no `system_prompt` key at all) → ship the default RP
        // director prompt. Existing string values, including '', are kept
        // verbatim so users who deliberately cleared the textarea aren't
        // re-overwritten on every sanitize roundtrip.
        system_prompt: source.system_prompt == null
            ? LOOP_PROFILE_DEFAULTS.system_prompt
            : String(source.system_prompt),
        tools: sanitizeLoopToolFlags(source.tools),
        max_rounds: floorInteger(
            source.max_rounds,
            LOOP_MAX_ROUNDS_FLOOR,
            LOOP_PROFILE_DEFAULTS.max_rounds,
        ),
        capsule_inject: sanitizeLoopCapsuleInject(source.capsule_inject),
        lorebookFilter: sanitizeLorebookFilter(source.lorebookFilter),
        ...(() => {
            const seeded = seedDefaultCustomToolsIfNeeded(source, sanitizeCustomTools(source.customTools));
            return {
                customTools: seeded.customTools,
                seededDefaultCustomTools: seeded.seededDefaultCustomTools,
            };
        })(),
    };
    // Loop is a single-agent mode, so the mode-level `skills` field is the
    // only place a visibility profile can live. Same inline normalizer the
    // director sanitizer uses; see director-defaults.js for rationale on
    // why we don't import from skill-resolution.js (lib.js test-env issue).
    if (source.skills && typeof source.skills === 'object') {
        out.skills = { ...source.skills };
        if (!Array.isArray(out.skills.visible)) out.skills.visible = ['*'];
        if (!Array.isArray(out.skills.deny)) out.skills.deny = [];
    } else {
        out.skills = { visible: ['*'], deny: [] };
    }
    return out;
}

const floorStateByFactory = new WeakMap();

/**
 * Lazy singleton holding the floor-state instance for orchestrator anchors,
 * keyed by `context.createFloorState`. The instance lives for the page
 * session; its data namespace is kept in sync with chat structure by core
 * driving `settleXxx` from `floor-state.js` on every structural transition.
 */
async function getFloorStateInstance(context) {
    const factory = context?.createFloorState;
    if (typeof factory !== 'function') {
        throw new Error('[orchestrator] createFloorState API is unavailable in extension context.');
    }
    let promise = floorStateByFactory.get(factory);
    if (!promise) {
        promise = Promise.resolve(factory.call(context, { namespace: STATE_NAMESPACE }))
            .catch((err) => {
                if (floorStateByFactory.get(factory) === promise) {
                    floorStateByFactory.delete(factory);
                }
                throw err;
            });
        floorStateByFactory.set(factory, promise);
    }
    return promise;
}

// Legacy v0 sidecars (`luker_orchestrator_anchor_<playableFloor>`) were keyed
// by 1-based non-system message ordinal. Keep these two helpers scoped strictly
// to the one-shot v0 migration so live code never reaches for playableFloor.
function normalizeLegacyPlayableFloor(value) {
    return Math.max(0, Math.floor(Number(value) || 0));
}

function getLegacyPlayableMessageAt(messages, playableFloor) {
    const source = Array.isArray(messages) ? messages : [];
    const target = normalizeLegacyPlayableFloor(playableFloor);
    if (!target) {
        return null;
    }
    let playableSeq = 0;
    for (let index = 0; index < source.length; index += 1) {
        const message = source[index];
        if (!message || message.is_system) {
            continue;
        }
        playableSeq += 1;
        if (playableSeq === target) {
            return { index, message };
        }
    }
    return null;
}

function getLegacyAnchorNamespace(playableFloor) {
    const normalized = normalizeLegacyPlayableFloor(playableFloor);
    if (!normalized) return '';
    return `${LEGACY_ANCHOR_NAMESPACE_PREFIX}${normalized}`;
}

/**
 * The upgrade reads `context.chat` and writes through floor-state, and both
 * follow the open chat. Throws when that is no longer the chat in `target`,
 * or when its messages are just being reloaded.
 */
function assertChatLoaded(context, target) {
    const current = context.resolveChatStateTarget?.() ?? null;
    if (getChatStateTargetKey(current) === getChatStateTargetKey(target) && context.chat?.length) return;
    throw Object.assign(new Error('[orchestrator] migration aborted: another chat was opened'), {
        reason: STATE_ERROR_REASONS.VALIDATION_TARGET,
    });
}

/**
 * Read the schema sidecar that records whether legacy data has been
 * migrated for this chat. Returns 0 when no sidecar exists.
 */
async function readSchemaVersion(context, target) {
    if (typeof context?.getChatState !== 'function') return 0;
    const result = await context.getChatState(SCHEMA_NAMESPACE, { target });
    if (!result.ok) {
        throw new Error(`[orchestrator] readSchemaVersion failed (${result.reason}): ${result.hint || result.reason}`);
    }
    const raw = result.state;
    return Math.max(0, Math.floor(Number(raw?.version || 0)));
}

async function writeSchemaVersion(context, version, target) {
    if (typeof context?.updateChatState !== 'function') return;
    const result = await context.updateChatState(SCHEMA_NAMESPACE, () => ({ version: Number(version) || 0 }), {
        maxOperations: 4,
        maxRetries: 1,
        target,
    });
    if (!result.ok) {
        throw new Error(`[orchestrator] writeSchemaVersion failed (${result.reason}): ${result.hint || result.reason}`);
    }
}

/**
 * Read every entry in the legacy index + anchor sidecars for the given
 * chat. Returns the parsed legacy payload plus the per-anchor snapshots
 * already keyed by playable floor, or `null` when no legacy data is
 * present (fresh chat or already migrated).
 */
async function readLegacyOrchestratorState(context, target) {
    if (typeof context?.getChatState !== 'function') return null;
    const indexResult = await context.getChatState(LEGACY_INDEX_NAMESPACE, { target });
    if (!indexResult.ok) {
        console.warn(`[orchestrator] legacy index read failed (reason=${indexResult.reason}, hint=${indexResult.hint})`);
        // Throw — caller's migrateLegacyAnchorsIfNeeded must NOT proceed to schema-stamp if we couldn't read legacy
        throw new Error(`[orchestrator] legacy index unreadable: ${indexResult.hint}`);
    }
    const indexPayload = indexResult.state;
    if (!indexPayload || typeof indexPayload !== 'object') return null;

    const rawAnchors = Array.isArray(indexPayload.anchors) ? indexPayload.anchors : [];
    const anchors = [];
    for (const raw of rawAnchors) {
        const normalized = normalizeLegacyPlayableFloor(raw);
        if (normalized > 0 && !anchors.includes(normalized)) {
            anchors.push(normalized);
        }
    }
    anchors.sort((a, b) => a - b);

    const snapshots = new Map();
    for (const anchorPlayableFloor of anchors) {
        const ns = getLegacyAnchorNamespace(anchorPlayableFloor);
        if (!ns) continue;
        const sidecarResult = await context.getChatState(ns, { target });
        if (!sidecarResult.ok) {
            console.warn(`[orchestrator] legacy sidecar read failed for ${ns} (reason=${sidecarResult.reason}, hint=${sidecarResult.hint})`);
            throw new Error(`[orchestrator] legacy sidecar read failed: ${sidecarResult.hint}`);
        }
        const snapshot = sidecarResult.state;
        const normalized = normalizeOrchestrationSnapshot(snapshot);
        if (normalized) {
            snapshots.set(anchorPlayableFloor, normalized);
        }
    }

    let legacySnapshot = null;
    if (indexPayload.snapshot && typeof indexPayload.snapshot === 'object') {
        const playableFloor = normalizeLegacyPlayableFloor(
            indexPayload.snapshot.anchorPlayableFloor || indexPayload.snapshot.anchorFloor,
        );
        const normalized = normalizeOrchestrationSnapshot(indexPayload.snapshot);
        if (playableFloor > 0 && normalized) {
            legacySnapshot = { playableFloor, snapshot: normalized };
            if (!snapshots.has(playableFloor)) {
                snapshots.set(playableFloor, normalized);
                anchors.push(playableFloor);
                anchors.sort((a, b) => a - b);
            }
        }
    }

    if (anchors.length === 0 && !legacySnapshot) return null;
    return { anchors, snapshots };
}

/**
 * Delete every legacy namespace touched by the migration, including the
 * pre-anchor `snapshot` sidecar and the anchor index itself. Best-effort:
 * a missing `deleteChatState` helper just leaves orphan files behind,
 * which the consumer ignores anyway.
 */
async function deleteLegacyOrchestratorState(context, anchors, target) {
    if (typeof context?.deleteChatState !== 'function') return;
    for (const playableFloor of anchors) {
        const ns = getLegacyAnchorNamespace(playableFloor);
        if (!ns) continue;
        const result = await context.deleteChatState(ns, { target });
        if (!result.ok) {
            console.warn(`[orchestrator] legacy cleanup failed for ${ns} (reason=${result.reason}, hint=${result.hint})`);
        }
    }
    const indexResult = await context.deleteChatState(LEGACY_INDEX_NAMESPACE, { target });
    if (!indexResult.ok) {
        console.warn(`[orchestrator] legacy index cleanup failed (reason=${indexResult.reason}, hint=${indexResult.hint})`);
    }
}

/**
 * Replay each legacy v0 anchor as a v2 floor-state commit keyed by the
 * resolved 0-based `chatIndex`. Anchors whose user message cannot be
 * located in the current chat (e.g. truncated since the snapshot was
 * taken) are dropped.
 */
async function replayLegacyAnchorsAsCommits(context, fs, legacy, chatTarget) {
    const messages = Array.isArray(context?.chat) ? context.chat : [];
    let committed = 0;
    let skipped = 0;
    for (const playableFloor of legacy.anchors) {
        const snapshot = legacy.snapshots.get(playableFloor);
        if (!snapshot) continue;
        assertChatLoaded(context, chatTarget);
        const target = getLegacyPlayableMessageAt(messages, playableFloor);
        if (!target?.message || !target.message.is_user) continue;
        const swipeIdRaw = target.message.swipe_id;
        const swipeId = Number.isInteger(swipeIdRaw) && swipeIdRaw >= 0 ? swipeIdRaw : 0;
        const result = await fs.patch(
            [{ op: 'add', path: `/${target.index}`, value: snapshot }],
            { floor: target.index, swipeId },
        );
        if (result.ok) {
            committed += 1;
            continue;
        }
        assertChatLoaded(context, chatTarget); // refused only because the messages are gone?
        if (result.reason === STATE_ERROR_REASONS.REPLAY_BROKEN
            || result.reason === STATE_ERROR_REASONS.INSTANCE_DESTROYED
            || result.reason === STATE_ERROR_REASONS.LOG_WRITE_FAILED
            || result.reason === STATE_ERROR_REASONS.VALIDATION_TARGET) {
            const error = new Error(`[orchestrator] migration aborted at anchor F${playableFloor} (${result.reason}): ${result.hint || result.reason}`);
            throw Object.assign(error, { reason: result.reason });
        }
        skipped += 1;
        console.warn(`[orchestrator] migration: anchor F${playableFloor} dropped (reason=${result.reason}, hint=${result.hint})`);
    }
    return { committed, skipped };
}

/**
 * Rewrite a schema-v1 floor-state commit log whose patch paths used
 * `/<playableFloor>` so every surviving commit writes to `/<commit.floor>`
 * (0-based `chatIndex`). Because each v1 commit already recorded its true
 * `commit.floor`, this also recovers historical turns whose `/playableFloor`
 * keys collided under sliding-window `/hide`.
 */
async function migrateV1FloorLogToChatIndexKeys(context, target) {
    if (typeof context?.getChatState !== 'function') {
        await writeSchemaVersion(context, SCHEMA_VERSION, target);
        return { migrated: false, reason: 'no-legacy-data' };
    }
    const logResult = await context.getChatState(FLOOR_LOG_NAMESPACE, { target });
    if (!logResult.ok) {
        console.warn(`[orchestrator] v1 floor-log read failed (reason=${logResult.reason}, hint=${logResult.hint})`);
        throw new Error(`[orchestrator] v1 floor-log unreadable: ${logResult.hint}`);
    }
    const rawCommits = Array.isArray(logResult.state?.commits) ? logResult.state.commits : [];
    if (rawCommits.length === 0) {
        await writeSchemaVersion(context, SCHEMA_VERSION, target);
        return { migrated: false, reason: 'no-legacy-data' };
    }

    const fs = await getFloorStateInstance(context);
    await fs.ready();
    const messages = Array.isArray(context?.chat) ? context.chat : [];
    if (messages.length === 0) {
        return { migrated: false, reason: 'chat-not-loaded' };
    }
    assertChatLoaded(context, target);

    const migratedCommits = [];
    for (const commit of rawCommits) {
        const floor = Number(commit?.floor);
        const swipeId = Number(commit?.swipeId);
        if (!Number.isInteger(floor) || floor < 0 || floor >= messages.length) continue;
        if (!Number.isInteger(swipeId) || swipeId < 0) continue;
        if (!Array.isArray(commit?.patches)) continue;

        const rewrittenPatches = [];
        for (const op of commit.patches) {
            if (op?.op !== 'add' && op?.op !== 'replace') continue;
            const normalized = normalizeOrchestrationSnapshot(op.value);
            if (!normalized) continue;
            rewrittenPatches.push({ op: 'add', path: `/${floor}`, value: normalized });
        }
        if (rewrittenPatches.length > 0) {
            migratedCommits.push({ floor, swipeId, patches: rewrittenPatches });
        }
    }

    const resetResult = await fs.reset(migratedCommits);
    if (!resetResult.ok) {
        assertChatLoaded(context, target);
        console.warn(`[orchestrator] v1→v2 floor-log reset failed (reason=${resetResult.reason}, hint=${resetResult.hint})`);
        const error = new Error(`[orchestrator] v1→v2 floor-log reset failed: ${resetResult.hint || resetResult.reason}`);
        throw Object.assign(error, { reason: resetResult.reason });
    }

    await writeSchemaVersion(context, SCHEMA_VERSION, target);
    return { migrated: true, committed: migratedCommits.length };
}

/**
 * One-shot legacy upgrade (v0 → v2 and v1 → v2). Idempotent — when the
 * schema sidecar already records `SCHEMA_VERSION`, returns immediately
 * without I/O on legacy namespaces. Safe to call from any chat-loaded
 * entry point. Stops with a `VALIDATION_TARGET` error when another chat is
 * opened meanwhile; the upgrade then starts over when this one is loaded
 * again.
 */
export async function migrateLegacyAnchorsIfNeeded(context) {
    const target = context?.resolveChatStateTarget?.() ?? null;
    const currentVersion = await readSchemaVersion(context, target);
    if (currentVersion >= SCHEMA_VERSION) {
        return { migrated: false, reason: 'already-migrated' };
    }

    if (currentVersion < 1) {
        const legacy = await readLegacyOrchestratorState(context, target);
        if (legacy) {
            const fs = await getFloorStateInstance(context);
            await fs.ready();
            const { committed } = await replayLegacyAnchorsAsCommits(context, fs, legacy, target);

            await writeSchemaVersion(context, SCHEMA_VERSION, target);
            await deleteLegacyOrchestratorState(context, legacy.anchors, target);

            return { migrated: true, committed, anchors: legacy.anchors.slice() };
        }
    }

    return migrateV1FloorLogToChatIndexKeys(context, target);
}

/**
 * Read the current data namespace state. Returns `{}` (not null) so
 * callers can iterate keys without a guard.
 */
export async function loadAnchorMap(context) {
    const fs = await getFloorStateInstance(context);
    await fs.ready();
    const result = await fs.get();
    if (!result.ok) {
        const error = new Error(`[orchestrator] loadAnchorMap failed (${result.reason}): ${result.hint || result.reason}`);
        throw Object.assign(error, { reason: result.reason });
    }
    const data = result.state;
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

/**
 * Write a freshly-completed orchestration snapshot. Both the data map
 * key (`/${chatIndex}`) and the floor-state commit tag `(floor, swipeId)`
 * use the anchored user message's 0-based `chatIndex`.
 *
 * Returns a state envelope: `{ ok: false, reason, hint }` when the anchor
 * is incomplete (missing / negative chatIndex) or the snapshot cannot be
 * normalized, otherwise the envelope returned by `fs.patch`.
 *
 * @param {object} context
 * @param {{ chatIndex: number, swipeId: number, hash: string }} anchor
 * @param {{ anchorHash: string, capsuleText: string, stageOutputs: object[] }} snapshot
 * @returns {Promise<{ ok: boolean, updated?: boolean, reason?: string, hint?: string }>}
 */
export async function commitAnchorSnapshot(context, anchor, snapshot) {
    const chatIndex = normalizeAnchorChatIndex(anchor?.chatIndex);
    const swipeId = Number(anchor?.swipeId);
    if (chatIndex < 0) {
        return { ok: false, reason: 'VALIDATION_ARGS', hint: 'invalid anchor coordinates' };
    }
    const normalizedSnapshot = normalizeOrchestrationSnapshot(snapshot);
    if (!normalizedSnapshot) {
        return { ok: false, reason: 'VALIDATION_ARGS', hint: 'snapshot normalization failed' };
    }
    const fs = await getFloorStateInstance(context);
    return fs.patch(
        [{ op: 'add', path: `/${chatIndex}`, value: normalizedSnapshot }],
        { floor: chatIndex, swipeId: Number.isInteger(swipeId) && swipeId >= 0 ? swipeId : 0 },
    );
}

/**
 * Convenience: pick the latest still-valid snapshot from the data map
 * given the current chat. "Valid" = stored 0-based `chatIndex` still
 * points at a user message AND the stored `anchorHash` matches the live
 * message text (independent of `is_system`).
 *
 * @param {object} context
 * @param {Object<number, object>} anchorMap
 * @returns {{ chatIndex: number, snapshot: object } | null}
 */
export function pickLatestValidSnapshot(context, anchorMap) {
    if (!anchorMap || typeof anchorMap !== 'object') return null;
    const messages = Array.isArray(context?.chat) ? context.chat : [];
    const sortedIndices = Object.keys(anchorMap)
        .map(normalizeAnchorChatIndex)
        .filter((index) => index >= 0)
        .sort((a, b) => b - a);
    for (const chatIndex of sortedIndices) {
        const snapshot = normalizeOrchestrationSnapshot(anchorMap[chatIndex]);
        if (!snapshot) continue;
        if (isStoredOrchestrationSnapshotValidForMessages(chatIndex, snapshot, messages)) {
            return { chatIndex, snapshot };
        }
    }
    return null;
}

export const constants = Object.freeze({
    STATE_NAMESPACE,
    FLOOR_LOG_NAMESPACE,
    SCHEMA_NAMESPACE,
    LEGACY_INDEX_NAMESPACE,
    LEGACY_ANCHOR_NAMESPACE_PREFIX,
    SCHEMA_VERSION,
});
