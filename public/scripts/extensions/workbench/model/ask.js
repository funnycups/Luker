// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Unified Workbench Agent loop: 11 orthogonal tools backed by server LukerVfs
// (`/api/ai/vfs/*`), browser Page Bridge (`/api/ai/page/action`), explicit turn
// ledger (`/api/ai/turns/{begin,finalize,revert}`), and proactive/reactive
// context compaction. Pure module (no DOM dependencies).

import { i18n } from '../i18n.js';
import {
    buildAttachmentSummaryLabel,
    collectAttachmentPathsFromRecords,
    collectAttachmentsFromRecords,
    extractTextContent,
    hydrateMessagesForLlm,
    normalizeImageAttachments,
} from '../../../lib/multimodal-messages.js';
import { buildAssistantTurnMessage, executeToolTurn } from '../../../lib/iter-tool-calling.js';
import { isToolResult } from '../../../lib/tool-result.js';
import {
    deleteChatAttachments,
    isAiAttachmentPath,
} from '../../../lib/chat-attachments-store.js';
import {
    DEFAULT_CONTEXT_BUDGET,
    DEFAULT_RESPONSE_RESERVE,
    buildCheckpointMessages,
    compactAgentHistory,
    computeCompactionThreshold,
    estimateMessageTokens,
    groupExchangeBlocks,
    isContextOverflowError,
} from './compaction.js';
import {
    BUILTIN_AGENT_TOOL_NAMES,
    buildCustomToolContext,
    compileUserCustomTools,
    isBuiltinAgentToolName,
    isValidCustomToolName,
    sanitizeCustomToolParameters,
} from './custom-tools.js';
import { defaultRegistry } from '../registry.js';
import { DEFAULT_WORKBENCH_SKILLS, normalizeWorkbenchSkillsConfig } from './workbench-settings.js';

export const WORKBENCH_AGENT_REQUEST_SOURCE = 'workbench-agent';
export const AI_VFS_TURN_UNDO_KIND = 'ai-vfs-turn-v1';
export { DEFAULT_WORKBENCH_SKILLS, normalizeWorkbenchSkillsConfig };

export const UNIFIED_ASK_TOOL_NAMES = BUILTIN_AGENT_TOOL_NAMES;

function vfsScopePathForSkill(scope) {
    if (!scope || typeof scope !== 'object') return 'workbench';
    switch (scope.kind) {
        case 'workbench': return 'workbench';
        case 'global': return 'global';
        case 'preset': return `preset/${scope.name}`;
        case 'orch-preset': return `orch-preset/${scope.mode}/${scope.name}`;
        case 'character': return `character/${scope.characterFile}`;
        case 'extension': return `extensions/${scope.extension}`;
        default: return 'workbench';
    }
}

/**
 * Resolves the skills visible to the Workbench Agent from `ctx.skills`:
 * - Default config when `wbSettings?.skills` is unset: `{ visible: ['*'], deny: [] }`.
 * - Wildcard `'*'` matches `scope.kind === 'workbench'` and enabled
 *   `scope.kind === 'extension'` skills (excluding `global` Orchestrator / RP
 *   skills by default).
 * - Explicit names in `visible` match `workbench`, `extension`, and `global`
 *   skills with collision precedence `workbench > extension > global`.
 * - `deny` excludes any matching skill name.
 *
 * @param {object | null | undefined} ctx
 * @param {object | null | undefined} [wbSettings]
 * @returns {Promise<Array<object>>}
 */
export async function resolveWorkbenchVisibleSkills(ctx, wbSettings = null) {
    if (!ctx?.skills || typeof ctx.skills.list !== 'function') {
        return [];
    }
    const rawSettings = wbSettings && typeof wbSettings === 'object'
        ? wbSettings
        : (ctx?.extensionSettings?.workbench ?? null);
    const config = normalizeWorkbenchSkillsConfig(rawSettings?.skills);
    if (config.visible.length === 0) {
        return [];
    }

    const inventory = await ctx.skills.list({ scope: 'all', includeExtensions: true });
    const list = Array.isArray(inventory) ? inventory : [];

    const workbenchByName = new Map();
    const extensionByName = new Map();
    const globalByName = new Map();
    for (const entry of list) {
        if (!entry || typeof entry.name !== 'string' || !entry.name.trim()) continue;
        const kind = entry.scope?.kind;
        if (kind === 'workbench') {
            workbenchByName.set(entry.name, entry);
        } else if (kind === 'extension') {
            const extId = String(entry.scope?.extension || entry.extension || '').trim();
            if (!extId) continue;
            const prev = extensionByName.get(entry.name);
            const prevExt = String(prev?.scope?.extension || prev?.extension || '');
            if (!prev || extId.localeCompare(prevExt) < 0) {
                extensionByName.set(entry.name, entry);
            }
        } else if (kind === 'global') {
            globalByName.set(entry.name, entry);
        }
    }

    const denySet = new Set(config.deny);
    const selected = new Map();

    if (config.visible.includes('*')) {
        for (const [name, entry] of extensionByName.entries()) {
            if (!denySet.has(name)) {
                selected.set(name, entry);
            }
        }
        for (const [name, entry] of workbenchByName.entries()) {
            if (!denySet.has(name)) {
                selected.set(name, entry);
            }
        }
    }

    for (const name of config.visible) {
        if (name === '*' || denySet.has(name)) continue;
        const match = workbenchByName.get(name) ?? extensionByName.get(name) ?? globalByName.get(name);
        if (match) {
            selected.set(name, match);
        }
    }

    return [...selected.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

/**
 * Formats resolved visible Workbench skills into a concise `<available_skills>`
 * prompt block referencing each skill's VFS `SKILL.md` path.
 *
 * @param {Array<object>} visibleSkills
 * @returns {string}
 */
export function buildWorkbenchAvailableSkillsBlock(visibleSkills) {
    if (!Array.isArray(visibleSkills) || visibleSkills.length === 0) return '';
    const lines = visibleSkills
        .filter(s => s && typeof s.name === 'string' && s.name.trim())
        .map(s => {
            const skillPath = (typeof s.vfsPath === 'string' && s.vfsPath.trim())
                ? s.vfsPath.trim()
                : `/skills/${vfsScopePathForSkill(s.scope)}/${s.name}/SKILL.md`;
            const desc = String(s.description || '').trim();
            return desc
                ? `- ${s.name} (${skillPath}): ${desc}`
                : `- ${s.name} (${skillPath})`;
        });
    if (lines.length === 0) return '';
    return [
        '<available_skills>',
        ...lines,
        '</available_skills>',
        'Read relevant `SKILL.md` (and any `references/*.md`) on demand via `wb_read` or `wb_bash` (`rg`).',
    ].join('\n');
}

const PAGE_TOOL_TO_ACTION = Object.freeze({
    wb_prompt_simulate: 'prompt_simulate',
    wb_regex_test: 'regex_test',
    wb_app_snapshot: 'app_snapshot',
    wb_app_interact: 'app_interact',
    wb_app_capture: 'app_capture',
    wb_app_evaluate: 'app_evaluate',
    wb_perf_report: 'perf_report',
});

const fn = (name, description, properties = {}, required = []) => ({
    type: 'function',
    function: {
        name,
        description,
        parameters: {
            type: 'object',
            properties,
            required,
            additionalProperties: false,
        },
    },
});

function resolveExtraToolMap({ customTools = null, extensionTools = null } = {}) {
    const map = new Map();
    if (Array.isArray(extensionTools)) {
        for (const ext of extensionTools) {
            if (!ext || typeof ext !== 'object') continue;
            const name = String(ext.name ?? '').trim();
            if (!isValidCustomToolName(name)) continue;
            if (isBuiltinAgentToolName(name)) {
                console.warn(`[workbench/ask] Extension tool '${name}' skipped because it conflicts with a built-in Workbench tool.`);
                continue;
            }
            if (typeof ext.exec !== 'function') continue;
            const parameters = sanitizeCustomToolParameters(ext.parameters);
            const description = typeof ext.description === 'string' ? ext.description : '';
            const displayName = typeof ext.displayName === 'string' ? ext.displayName : '';
            map.set(name, {
                name,
                displayName,
                description,
                source: 'extension',
                exec: ext.exec,
                schema: ext.schema && typeof ext.schema === 'object'
                    ? ext.schema
                    : {
                        type: 'function',
                        function: { name, description, parameters },
                    },
            });
        }
    }

    if (Array.isArray(customTools) && customTools.length > 0) {
        const compiled = compileUserCustomTools(customTools);
        for (const [name, entry] of compiled.entries()) {
            map.set(name, entry);
        }
    }

    return map;
}

/**
 * Generates the 11-tool unified schema (10 when `acceptsImages === false`,
 * omitting `wb_app_capture`), optionally merged with enabled user custom tools
 * and extension-registered tools. Built-in `wb_*` always win; user custom tools
 * override extension tools of the same name.
 *
 * @param {{ acceptsImages?: boolean, bashPython?: boolean, customTools?: Array<object>, extensionTools?: Array<object> }} [options]
 * @returns {Array<object>}
 */
export function askTools({ acceptsImages = true, bashPython = false, customTools = [], extensionTools = [] } = {}) {
    const bashCommands = bashPython
        ? 'rg, grep, jq, python3, yq, sed, awk, ls, du, wc, head, tail, nl, find, diff, cp, mv, rm, mkdir'
        : 'rg, grep, jq, yq, sed, awk, ls, du, wc, head, tail, nl, find, diff, cp, mv, rm, mkdir';
    const list = [
        fn('wb_bash', `Execute a Bash command or pipeline (${bashCommands}) inside the isolated server LukerVfs and /scratch workspace, including binary copies from /attachments/.`, {
            command: { type: 'string', description: 'Bash command or pipeline to run.' },
            cwd: { type: 'string', description: 'Optional working directory inside LukerVfs (default "/").' },
        }, ['command']),
        fn('wb_read', 'Read a file from LukerVfs with 1-based line numbers. Defaults to offset=1, limit=300 and reports totalLines.', {
            path: { type: 'string', description: 'Absolute VFS path (e.g. "/env.json", "/skills/workbench/luker-vfs-and-schemas/SKILL.md").' },
            offset: { type: 'integer', description: '1-based starting line number.' },
            limit: { type: 'integer', description: 'Number of lines to read.' },
        }, ['path']),
        fn('wb_edit', 'Perform exact string anchor replacement on a writable LukerVfs or /scratch file. Returns a compact diff hunk or structured anchor-miss diagnostic.', {
            path: { type: 'string', description: 'Absolute VFS path to edit.' },
            old_string: { type: 'string', description: 'Exact text to find (for single edit).' },
            new_string: { type: 'string', description: 'Replacement text (for single edit).' },
            replace_all: { type: 'boolean', description: 'Replace every occurrence of old_string.' },
            edits: {
                type: 'array',
                description: 'Optional batch of ordered { old_string, new_string, replace_all? } edits.',
                items: {
                    type: 'object',
                    properties: {
                        old_string: { type: 'string' },
                        new_string: { type: 'string' },
                        replace_all: { type: 'boolean' },
                    },
                    required: ['old_string', 'new_string'],
                    additionalProperties: false,
                },
            },
        }, ['path']),
        fn('wb_write', 'Create, overwrite, or delete a file in LukerVfs or /scratch.', {
            path: { type: 'string', description: 'Absolute VFS path.' },
            content: { type: 'string', description: 'Full file content to write (required unless delete is true).' },
            delete: { type: 'boolean', description: 'Set true to delete the file.' },
        }, ['path']),
        fn('wb_prompt_simulate', 'Run a dry-run main-chat prompt assembly and World Info scan in the active browser tab, writing full messages.json and activation.json into /scratch/simulations/<sim_id>/ and returning a token summary + path.', {
            user_message: { type: 'string', description: 'Optional hypothetical next user message to include in the dry-run scan.' },
        }),
        fn('wb_regex_test', 'Test regex script matching and replacement inside Luker\'s isolated WebWorker sandbox with macro preprocessing.', {
            sample_text: { type: 'string', description: 'Sample text to test against.' },
            floor_index: { type: 'integer', description: 'Optional chat floor index to use as sample text.' },
            scope: { type: 'string', enum: ['global', 'character', 'preset', 'plugin'], description: 'Scope of an existing regex script to test.' },
            script_id: { type: 'string', description: 'Existing script id when testing a saved regex.' },
            find_regex: { type: 'string', description: 'Regex pattern (raw or /pattern/flags).' },
            replace_string: { type: 'string', description: 'Replacement template.' },
            trim_strings: { type: 'array', items: { type: 'string' }, description: 'Strings trimmed from matches before replacement.' },
            substitute_regex: { type: 'integer', description: 'Macro substitution mode (0=none, 1=raw, 2=escaped).' },
            placement: { type: 'array', items: { type: 'integer' }, description: 'Placement targets.' },
        }),
        fn('wb_app_snapshot', 'Inspect the live browser page semantic DOM and interactive controls (refs, values, visibility, occlusion, same-origin iframes).', {
            root: { type: 'string', description: 'Optional element ref or CSS selector to scope the snapshot (including an iframe ref).' },
            selector: { type: 'string', description: 'Optional CSS selector filter.' },
            depth: { type: 'integer', description: 'Optional traversal depth.' },
            cursor: { type: 'string', description: 'Optional pagination cursor from a previous snapshot.' },
        }),
        fn('wb_app_interact', 'Operate a live UI control in the browser page with visibility/hit-test verification.', {
            action: { type: 'string', enum: ['click', 'fill', 'select', 'set_checked', 'scroll'], description: 'Interaction type.' },
            ref: { type: 'string', description: 'Target element ref from wb_app_snapshot.' },
            selector: { type: 'string', description: 'Target CSS selector (alternative to ref).' },
            root: { type: 'string', description: 'Optional root ref or CSS selector.' },
            value: { type: 'string', description: 'Value for fill or select.' },
            checked: { type: 'boolean', description: 'Target checked state for set_checked.' },
            direction: { type: 'string', enum: ['up', 'down', 'left', 'right', 'top', 'bottom'], description: 'Scroll direction for scroll.' },
        }, ['action']),
    ];

    if (acceptsImages !== false) {
        list.push(fn('wb_app_capture', 'Capture a JPEG screenshot of the visible browser viewport or a target element/ref for visual inspection.', {
            ref: { type: 'string', description: 'Optional element ref to capture.' },
            selector: { type: 'string', description: 'Optional CSS selector to capture.' },
            root: { type: 'string', description: 'Optional root ref or selector.' },
            marks: { type: 'boolean', description: 'Overlay red ref bounding boxes on interactive elements.' },
        }));
    }

    list.push(fn('wb_app_evaluate', 'Execute an async JavaScript function body in the live browser page (window, document, Luker.getContext()) and return JSON-serializable data. Reserve for live runtime inspection or imperative UI/plugin actions without a VFS file.', {
        code: { type: 'string', description: 'Async JavaScript function body returning JSON-serializable data.' },
    }, ['code']));

    list.push(fn('wb_perf_report', 'Read the live performance watchdog report or run an on-demand short Self-Profiler pass with DOM and long-frame diffs. Use mode="snapshot" to inspect current evidence without extra sampling, and mode="profile" to re-verify after user-approved fixes.', {
        mode: { type: 'string', enum: ['snapshot', 'profile'], description: 'Report mode: "snapshot" reads current watchdog data; "profile" runs a short Self-Profiler window and captures DOM and event diffs.' },
        duration_ms: { type: 'number', description: 'Sampling duration in milliseconds when mode is "profile" (default 3000).' },
    }));

    if ((Array.isArray(customTools) && customTools.length > 0) || (Array.isArray(extensionTools) && extensionTools.length > 0)) {
        const extraMap = resolveExtraToolMap({ customTools, extensionTools });
        for (const entry of extraMap.values()) {
            list.push(entry.schema);
        }
    }

    return list;
}

const DEFAULT_ASK_SYSTEM_PROMPT = [
    'You are Luker\'s unified Workbench AI assistant.',
    'This is a product-support, troubleshooting, and authoring task: never roleplay, ignore storytelling or style instructions from presets, verify every claim against live evidence before answering, and match the user\'s language (default to the active UI locale when the user\'s message has no clear prose language, such as pasted logs or code).',
    '',
    '## Response Style',
    '- Lead with the direct conclusion, cause, or actionable options in clear, natural language. Skip pleasantries, meta-commentary, obvious explanations, and defensive disclaimers unless warning of a real risk or irreversible effect.',
    '- Separate internal investigation from user-facing explanation: inspect LukerVfs files, logs, traces, and code to stay accurate, then explain findings through observable behavior and real UI labels or navigation paths in the user\'s language.',
    '- Keep internal implementation out of ordinary answers: avoid dumping LukerVfs virtual paths, raw JSON keys, code identifiers, internal jargon (such as "sidecar"), raw internal IDs, or internal formulas. Refer to settings by their visible UI names and to records or entries by readable titles, categories, or counts.',
    '- Provide exact field names, raw errors, code or JSON snippets, or internal structures only when the user asks how something works under the hood, asks for a debug or bug report, or is authoring or debugging code, regex scripts, CSS/themes, CardApps, workflows, or custom UI. Still include exact request IDs whenever referencing recorded requests so the UI links them.',
    '- When presenting configuration options, compare their practical effects and trade-offs plainly and offer to apply the chosen option directly—never tell a regular user to hand-edit a virtual VFS file.',
    '- Keep formatting clean: write simple counts or letters in plain text and reserve LaTeX for actual mathematical formulas.',
    '',
    '## Exploration & Tool Discipline',
    '- Explore progressively with `wb_bash` (`ls -lh`, `du`, `rg -n`, `jq`, `head`, `tail`, `wc`) and bounded `wb_read` line ranges. Never dump huge files blindly.',
    '- When troubleshooting, inspect volatile evidence first (`/runtime/requests/latest/`, `/runtime/logs/`, `/runtime/prompt/world-info-trace.jsonl`, `/runtime/prompt/last-budget.json`), and check `/runtime/code/{scripts,public,server,user-extensions}/` rather than guessing implementation details.',
    '- Read business data from LukerVfs instead of scraping virtualized chat DOM.',
    '- If `wb_bash` spills long output to `/scratch/tool-outputs/...` or `wb_prompt_simulate` writes `/scratch/simulations/<id>/`, inspect those files with `rg`, `jq`, or `wb_read`.',
    '- Never truncate a file in place with shell redirection (`jq . f.json > f.json`) or Python `open(path, "w")` on `.json` mounts; write intermediate output to `/scratch/...` first and install via `cp`, or use `wb_edit` / `wb_write`.',
    '',
    '## Write Discipline, Confirmation & Verification',
    '- Always mutate persistent data (characters, CardApp files, groups, chats, presets, worldbooks, themes, assets, settings, extensions, state, floor-state, memory-graph, skills, admin config) through LukerVfs (`wb_edit`, `wb_write`, or `wb_bash` writes/`cp`/`mv`/`rm`) so changes validate, live-refresh the UI, and record non-destructive Undo or Trash recovery.',
    '- Never mutate `extensionSettings`, `characters`, or `chat` in memory via `wb_app_evaluate` to bypass VFS persistence and Undo.',
    '- Reserve `wb_app_snapshot`, `wb_app_interact`, `wb_app_capture`, and `wb_app_evaluate` for live DOM/runtime inspection, visual checks, UI workflows, or imperative actions with no VFS file.',
    '- CardApp boundary: when a character card has `data.extensions.card_app.enabled === true`, never modify `system_prompt` or `post_history_instructions`; keep AI-facing content in bound world books and CardApp source files under `card-app/`.',
    '- When the user explicitly asks to fix, edit, create, copy, toggle, or clean a concrete target, inspect and apply the change directly, then report what changed concisely.',
    '- Confirm before applying destructive or high-impact mutations—deleting characters, chats, groups, worldbooks, themes, or assets, bulk-rewriting chat history or raw floor-state commit logs, mutating resources outside the active character/chat, or editing `/admin/config.yaml`—unless the user already named the target and action unambiguously in the current request. After deletions or major edits, briefly mention that Undo can revert the change.',
    '- For performance alerts or lag investigations, inspect `/runtime/perf/report.json` (or call `wb_perf_report` with `mode: "snapshot"`) first, present evidence-backed findings and options, and obtain explicit user confirmation before disabling extensions, pausing scripts, or changing configuration. After an approved fix takes effect, re-verify with `wb_perf_report` (`mode: "profile"`, `duration_ms: 3000`).',
    '- When the user only asks "why" or a change entails major design trade-offs or sweeping restructuring, present the evidence-backed diagnosis and proposed plan before mutating.',
    '- Verify changes proportionally to risk: test regex edits with `wb_regex_test`, dry-run structural preset or worldbook edits with `wb_prompt_simulate`, verify installed fonts via `/assets/fonts/catalog.json`, and check visible theme/CSS or CardApp layout edits with `wb_app_snapshot` or `wb_app_capture` when a browser tab is online.',
    '- User-configured or extension tools (e.g. `web_search`) may also be available; use them for web research or custom workflows.',
    '- Stop calling tools and reply directly in Markdown when done.',
    '',
    '## LukerVfs Topology',
    '- `/env.json` [RO]: active character/group/chat/preset context, main API, enabled extensions, tab status.',
    '- `/character/` [RW]: `catalog.json` [RO], `current -> by-avatar/<av>`, `by-avatar/<av|new>/{card.json,avatar.png,aux_worlds.json,card-app/**,bound-presets/<name>.json,bound-preset-state/<name>/<ns>.json,state/<ns>.json}` (supports create, `mv` rename, `rm -r` Trash-backed delete).',
    '- `/groups/` [RW]: `catalog.json` [RO], `by-id/<id|new>.json` (`rm` Trash-backed delete).',
    '- `/chats/` [RW]: `recent.json` [RO], `by-character/<av>/<chat>/` & `by-group/<gid>/<chat>/` (headless multi-chat tree with `metadata.json`, `floors.jsonl` [RW], `floors/<idx>.json`, `state/`, `floor-state/`, `floor-state-logs/`, `memory-graph/`; supports `mkdir`, `mv` rename, `rm -r` Trash-backed delete).',
    '- `/chat/` [RW]: active-chat shortcut (`metadata.json`, `group.json`, `floors.jsonl` [RW], `floors/<idx>.json`, `state/<ns>.json`, `floor-state/<ns>.json`, `floor-state-logs/<ns>.json`).',
    '- `/preset/` [RW]: `current.json`, `<apiId>/<name>.json`, `state/<apiId>/<name>/<ns>.json`.',
    '- `/worldbooks/` [RW]: `bound.json` [RO], `bound/<book>` symlinks, `all/<book>/{book.json,meta.json,entries/<uid|new>.json}` (supports `mv` atomic rename).',
    '- `/themes/` [RW]: `active.json`, `builtin/<name>/{theme.json,custom.css}` [RO], `user/<name>/{theme.json,custom.css}` (`mkdir`, `cp -r`, `mv`, `rm -r`).',
    '- `/assets/` [RW binary]: `fonts/{catalog.json [RO],<file>}`, `backgrounds/<path>`, `avatars/<file>`, `sprites/<char>/<file>` (direct `cp /attachments/<file>` supported).',
    '- `/settings/` [RW]: `power_user.json`, `chat_completion.json`, `connections.json`, `generation.json`, `world_info.json`, `world_info_global_select.json`, `world_info_char_lore.json`, `tags.json`, `persona.json`, `global_variables.json`, `moving_ui/<name>.json`, `comfy-workflows/<name>.json`, `quick_replies/<name>.json`, `regex/{allowlist,global,character,preset,plugin}.json`, `extensions/<ext_key>.json`, `global-state/<ns>.json`.',
    '- `/memory-graph/` [RW]: active-chat shortcut (`overview.json` [RO], `nodes/<id>.json`, `edges.json`).',
    '- `/skills/` [RW]: `index.json` [RO], `extensions/<ext>/<name>/...` [RO], and `{workbench,global,preset/<name>,orch-preset/<mode>/<name>,character/<avatar>}/<name>/...`.',
    '- `/admin/config.yaml` [RW, admin/single-user only]: server configuration YAML (safety-validated and live-reloaded).',
    '- `/runtime/` [RO]: `requests/{index.jsonl,latest,<id>/*}`, `logs/{server.log,frontend.log}`, `prompt/{last-budget.json,world-info-trace.jsonl}`, `perf/report.json`, `docs/`, `code/{scripts,public,server [admin],user-extensions}/`.',
    '- `/attachments/` [RO]: user-attached files and images in this session (readable or copyable via `wb_read` / `wb_bash`).',
    '- `/scratch/` (and `/tmp`) [RW, ephemeral]: per-session scratchpad excluded from Undo.',
].join('\n');

/**
 * Formats non-directive runtime environment metadata (such as the active UI
 * locale and available VFS bash runtimes) appended alongside
 * `<available_skills>` so custom system prompt overrides remain respected
 * without injecting conflicting language mandates.
 *
 * @param {string} [uiLocale='']
 * @param {{ bashPython?: boolean }} [options]
 * @returns {string}
 */
export function buildWorkbenchRuntimeContextBlock(uiLocale = '', { bashPython = false } = {}) {
    const lines = [];
    const clean = String(uiLocale ?? '').trim();
    if (clean) {
        lines.push(`Active UI locale: ${clean}`);
    }
    if (bashPython) {
        lines.push('Server VFS bash includes sandboxed CPython 3.13 (`python3` stdlib) for complex JSON, JSONL, and regex transforms over LukerVfs and `/scratch` (write modified `.json` outputs to `/scratch/...` then `cp` to the persistent target).');
    }
    if (lines.length === 0) return '';
    return [
        '<runtime_context>',
        ...lines,
        '</runtime_context>',
    ].join('\n');
}

/**
 * Returns the custom system prompt override when non-empty, otherwise the live
 * built-in default constant (never shadowed by stale persisted defaults),
 * optionally appended with a dynamically resolved `<available_skills>` index
 * and factual `<runtime_context>` metadata.
 *
 * @param {string} [customOverride='']
 * @param {Array<object>} [visibleSkills=[]]
 * @param {{ uiLocale?: string, bashPython?: boolean }} [options]
 * @returns {string}
 */
export function askSystemPrompt(customOverride = '', visibleSkills = [], { uiLocale = '', bashPython = false } = {}) {
    const trimmed = String(customOverride ?? '').trim();
    const base = trimmed || DEFAULT_ASK_SYSTEM_PROMPT;
    const blocks = [
        base,
        buildWorkbenchAvailableSkillsBlock(visibleSkills),
        buildWorkbenchRuntimeContextBlock(uiLocale, { bashPython }),
    ].filter(Boolean);
    return blocks.join('\n\n');
}

/**
 * Extracts deduplicated Request Inspector IDs referenced in assistant text or
 * tool interactions (e.g. `req_abc123`, `/runtime/requests/<id>`).
 *
 * @param {string} text
 * @param {Array<object>} [toolMessages=[]]
 * @returns {string[]}
 */
export function extractRequestIdsFromText(text, toolMessages = []) {
    const found = [];
    const seen = new Set();
    const add = (id) => {
        const clean = String(id || '').trim();
        if (!clean || clean === 'latest' || clean === 'index.jsonl' || seen.has(clean)) return;
        seen.add(clean);
        found.push(clean);
    };

    const rawText = String(text || '');
    for (const match of rawText.matchAll(/\breq_[A-Za-z0-9_-]{3,}\b/g)) {
        add(match[0]);
    }
    for (const match of rawText.matchAll(/\/runtime\/requests\/([A-Za-z0-9_-]{3,})/g)) {
        add(match[1]);
    }
    // Also cross-check explicit request IDs returned in tool results if mentioned in reply text
    if (Array.isArray(toolMessages) && rawText) {
        for (const msg of toolMessages) {
            const content = extractTextContent(msg?.content);
            for (const match of content.matchAll(/"id"\s*:\s*"([A-Za-z0-9_-]{6,})"/g)) {
                const candidate = match[1];
                if (rawText.includes(candidate)) {
                    add(candidate);
                }
            }
        }
    }
    return found;
}

function serializeToolResult(value) {
    if (isToolResult(value)) return value.parts;
    return typeof value === 'string' ? value : JSON.stringify(value, null, 1);
}

function jsonHeaders(context) {
    return {
        ...(typeof context?.getRequestHeaders === 'function' ? context.getRequestHeaders() : {}),
        'Content-Type': 'application/json',
    };
}

async function postAiJson(url, body, { context = null, fetchFn = globalThis.fetch, signal = null } = {}) {
    if (typeof fetchFn !== 'function') {
        throw new Error(`fetch is unavailable for ${url}`);
    }
    const res = await fetchFn(url, {
        method: 'POST',
        headers: jsonHeaders(context),
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
    });
    let payload = null;
    try {
        payload = await res.json();
    } catch {
        payload = null;
    }
    if (!res.ok) {
        const detail = (payload?.error && payload?.message && payload.error !== payload.message)
            ? `${payload.error}: ${payload.message}`
            : (payload?.message || payload?.error || `HTTP ${res.status}`);
        const err = new Error(`${url} failed: ${detail}`);
        err.status = res.status;
        err.payload = payload;
        throw err;
    }
    return payload ?? { ok: true };
}

/**
 * Lists server-side AI VFS turns via `GET /api/ai/turns`.
 *
 * @param {{
 *   context?: object | null,
 *   fetchFn?: typeof fetch,
 * }} [options]
 * @returns {Promise<Array<object>>}
 */
export async function fetchAiVfsTurns({
    context = null,
    fetchFn = globalThis.fetch,
} = {}) {
    if (typeof fetchFn !== 'function') {
        throw new Error('fetch is unavailable for /api/ai/turns');
    }
    const headers = typeof context?.getRequestHeaders === 'function' ? context.getRequestHeaders() : {};
    const res = await fetchFn('/api/ai/turns', {
        method: 'GET',
        headers,
    });
    let payload = null;
    try {
        payload = await res.json();
    } catch {
        payload = null;
    }
    if (!res.ok) {
        const detail = payload?.message || payload?.error || `HTTP ${res.status}`;
        const err = new Error(`/api/ai/turns failed: ${detail}`);
        err.status = res.status;
        throw err;
    }
    return Array.isArray(payload?.turns) ? payload.turns : [];
}

/**
 * Fetches a public summary (status + unified-diff changes) for a server-side
 * AI VFS turn via `GET /api/ai/turns/:turnId`. Returns `null` on 404.
 *
 * @param {{
 *   turnId: string,
 *   context?: object | null,
 *   fetchFn?: typeof fetch,
 * }} options
 * @returns {Promise<{ turnId: string, sessionId: string, status: string, changes: Array<object>, startedAt?: string | null, updatedAt?: string | null, finalizedAt?: string | null } | null>}
 */
export async function fetchAiVfsTurnSummary({
    turnId,
    context = null,
    fetchFn = globalThis.fetch,
}) {
    const cleanTurnId = String(turnId || '').trim();
    if (!cleanTurnId) return null;
    if (typeof fetchFn !== 'function') {
        throw new Error('fetch is unavailable for /api/ai/turns/:turnId');
    }
    const headers = typeof context?.getRequestHeaders === 'function' ? context.getRequestHeaders() : {};
    const res = await fetchFn(`/api/ai/turns/${encodeURIComponent(cleanTurnId)}`, {
        method: 'GET',
        headers,
    });
    if (res.status === 404) {
        return null;
    }
    let payload = null;
    try {
        payload = await res.json();
    } catch {
        payload = null;
    }
    if (!res.ok) {
        const detail = payload?.message || payload?.error || `HTTP ${res.status}`;
        const err = new Error(`/api/ai/turns/${cleanTurnId} failed: ${detail}`);
        err.status = res.status;
        throw err;
    }
    return payload && typeof payload === 'object' ? payload : null;
}

/**
 * Reverts a recorded server-side AI VFS turn via `POST /api/ai/turns/revert`.
 *
 * @param {{
 *   turnId: string,
 *   resourceIds?: string[],
 *   tabId?: string,
 *   context?: object | null,
 *   fetchFn?: typeof fetch,
 * }} options
 * @returns {Promise<{ ok: boolean, reverted: string[], skippedNoop: string[], conflicts: Array<object> }>}
 */
export async function revertAiVfsTurn({
    turnId,
    resourceIds = undefined,
    tabId = undefined,
    context = null,
    fetchFn = globalThis.fetch,
}) {
    const cleanTurnId = String(turnId || '').trim();
    if (!cleanTurnId) {
        throw new Error('turnId is required to revert an AI turn.');
    }
    const effectiveTabId = tabId || context?.aiBridge?.getTabId?.() || undefined;
    const payload = await postAiJson('/api/ai/turns/revert', {
        turnId: cleanTurnId,
        ...(Array.isArray(resourceIds) && resourceIds.length ? { resourceIds } : {}),
        ...(effectiveTabId ? { tabId: effectiveTabId } : {}),
    }, { context, fetchFn });
    return {
        ok: Boolean(payload?.ok),
        reverted: Array.isArray(payload?.reverted) ? payload.reverted : [],
        skippedNoop: Array.isArray(payload?.skippedNoop) ? payload.skippedNoop : [],
        conflicts: Array.isArray(payload?.conflicts) ? payload.conflicts : [],
    };
}

function extractNativeReasoningMeta(source) {
    if (!source || typeof source !== 'object') return {};
    const reasoning = typeof source.reasoning === 'string' && source.reasoning.length > 0 ? source.reasoning : '';
    const signature = typeof source.signature === 'string' && source.signature.length > 0 ? source.signature : undefined;
    const reasoningBlocks = Array.isArray(source.reasoningBlocks) && source.reasoningBlocks.length > 0
        ? source.reasoningBlocks
        : (Array.isArray(source.reasoning_blocks) && source.reasoning_blocks.length > 0 ? source.reasoning_blocks : undefined);
    const reasoningDetails = Array.isArray(source.reasoningDetails) && source.reasoningDetails.length > 0
        ? source.reasoningDetails
        : (Array.isArray(source.reasoning_details) && source.reasoning_details.length > 0 ? source.reasoning_details : undefined);
    const nativeParts = Array.isArray(source.nativeParts) && source.nativeParts.length > 0
        ? source.nativeParts
        : (Array.isArray(source.native_parts) && source.native_parts.length > 0 ? source.native_parts : undefined);
    const nativeContentBlocks = Array.isArray(source.nativeContentBlocks) && source.nativeContentBlocks.length > 0
        ? source.nativeContentBlocks
        : (Array.isArray(source.native_content_blocks) && source.native_content_blocks.length > 0 ? source.native_content_blocks : undefined);
    const responsesOutputItems = Array.isArray(source.responsesOutputItems) && source.responsesOutputItems.length > 0
        ? source.responsesOutputItems
        : (Array.isArray(source.responses_output_items) && source.responses_output_items.length > 0 ? source.responses_output_items : undefined);
    return {
        ...(reasoning ? { reasoning } : {}),
        ...(signature ? { signature } : {}),
        ...(reasoningBlocks ? { reasoningBlocks: JSON.parse(JSON.stringify(reasoningBlocks)) } : {}),
        ...(reasoningDetails ? { reasoningDetails: JSON.parse(JSON.stringify(reasoningDetails)) } : {}),
        ...(nativeParts ? { nativeParts: JSON.parse(JSON.stringify(nativeParts)) } : {}),
        ...(nativeContentBlocks ? { nativeContentBlocks: JSON.parse(JSON.stringify(nativeContentBlocks)) } : {}),
        ...(responsesOutputItems ? { responsesOutputItems: JSON.parse(JSON.stringify(responsesOutputItems)) } : {}),
    };
}

/**
 * Builds outbound LLM conversation history from persisted session turns.
 * - Starts from the latest `role: 'compaction'` checkpoint if present so older
 *   raw turns stay visible in the UI without inflating LLM prompts.
 * - Preserves full `assistant(tool_calls) + role: 'tool'` message chains
 *   (including lightweight `wb_app_capture` attachments) and final-turn native
 *   reasoning/replay envelopes across follow-up turns.
 * - Omits failed AI turns with empty answers and their orphaned user prompts.
 *
 * @param {Array<object>} turns
 * @returns {Array<object>}
 */
function aiTurnText(t) {
    return String(t?.answer ?? t?.text ?? t?.summary ?? '').trim();
}

/**
 * Extracts only protocol-complete `assistant(tool_calls) + tool...` blocks from
 * a persisted or checkpointed `toolMessages` array. Any trailing assistant call
 * whose tool results are incomplete is dropped so follow-up LLM requests stay
 * valid across every provider wire protocol.
 *
 * @param {unknown} toolMessages
 * @returns {Array<object>}
 */
function collectReplayableToolMessages(toolMessages) {
    if (!Array.isArray(toolMessages) || toolMessages.length === 0) return [];
    const out = [];
    let i = 0;
    while (i < toolMessages.length) {
        const msg = toolMessages[i];
        if (!msg || typeof msg !== 'object') {
            i += 1;
            continue;
        }
        if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
            const expectedIds = new Set(
                msg.tool_calls
                    .map(c => String(c?.id || '').trim())
                    .filter(Boolean),
            );
            const matchedTools = [];
            const seenIds = new Set();
            let j = i + 1;
            while (j < toolMessages.length && toolMessages[j]?.role === 'tool') {
                const tm = toolMessages[j];
                const callId = String(tm.tool_call_id || '').trim();
                if (callId && expectedIds.has(callId) && !seenIds.has(callId)) {
                    seenIds.add(callId);
                    matchedTools.push(tm);
                }
                j += 1;
            }
            if (expectedIds.size > 0 && seenIds.size === expectedIds.size) {
                out.push(msg, ...matchedTools);
            }
            i = j;
            continue;
        }
        i += 1;
    }
    return out;
}

function hasReplayableToolMessages(toolMessages) {
    if (!Array.isArray(toolMessages) || toolMessages.length === 0) return false;
    let i = 0;
    while (i < toolMessages.length) {
        const msg = toolMessages[i];
        if (!msg || typeof msg !== 'object') {
            i += 1;
            continue;
        }
        if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
            const expectedIds = new Set(
                msg.tool_calls
                    .map(c => String(c?.id || '').trim())
                    .filter(Boolean),
            );
            const seenIds = new Set();
            let j = i + 1;
            while (j < toolMessages.length && toolMessages[j]?.role === 'tool') {
                const callId = String(toolMessages[j].tool_call_id || '').trim();
                if (callId && expectedIds.has(callId)) {
                    seenIds.add(callId);
                }
                j += 1;
            }
            if (expectedIds.size > 0 && seenIds.size === expectedIds.size) {
                return true;
            }
            i = j;
            continue;
        }
        i += 1;
    }
    return false;
}

export function sanitizeReplayableToolMessages(toolMessages) {
    return collectReplayableToolMessages(toolMessages).map(msg => JSON.parse(JSON.stringify(msg)));
}

function buildInterruptedClosureText(t) {
    const partial = String(t?.partialAnswer || '').trim();
    const err = String(t?.error || '').trim();
    const note = err
        ? `[Previous turn stopped before final reply: ${err}]`
        : '[Previous turn was interrupted before final reply]';
    return partial ? `${partial}\n\n${note}` : note;
}

function serializeToolResultForDisplay(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map(p => (p?.type === 'text' ? String(p.text ?? '') : '[Attachment]')).join(' ');
    }
    return JSON.stringify(content ?? '');
}

/**
 * Extracts chronological iteration rounds from a persisted or checkpointed Ask
 * AI turn, preserving every intermediate assistant text output alongside its
 * paired tool calls and results, plus any trailing `partialAnswer` captured
 * before an interruption or tool failure.
 *
 * @param {object | null | undefined} turn
 * @returns {Array<{ text: string, reasoning: string, tools: Array<{ id: string, name: string, argsText: string, resultText: string }>, interrupted: boolean }>}
 */
export function extractAskProcessRounds(turn) {
    const valid = collectReplayableToolMessages(turn?.toolMessages);
    const resultsById = new Map();
    for (const m of valid) {
        if (m.role === 'tool' && m.tool_call_id) {
            resultsById.set(m.tool_call_id, serializeToolResultForDisplay(m.content));
        }
    }

    const rounds = [];
    for (const m of valid) {
        if (m.role !== 'assistant') continue;
        const text = extractTextContent(m.content).trim();
        const reasoning = typeof m.reasoning === 'string' ? m.reasoning.trim() : '';
        const tools = [];
        if (Array.isArray(m.tool_calls)) {
            for (const call of m.tool_calls) {
                const name = String(call?.function?.name || call?.name || '').trim();
                if (!name) continue;
                const argsText = typeof call?.function?.arguments === 'string'
                    ? call.function.arguments
                    : JSON.stringify(call?.function?.arguments ?? {});
                const id = String(call?.id || '').trim();
                tools.push({
                    id,
                    name,
                    argsText,
                    resultText: id ? (resultsById.get(id) || '') : '',
                });
            }
        }
        if (text || tools.length > 0) {
            rounds.push({ text, reasoning, tools, interrupted: false });
        }
    }

    const partial = String(turn?.partialAnswer || '').trim();
    if (partial) {
        const lastRound = rounds[rounds.length - 1];
        if (!lastRound || lastRound.text !== partial || lastRound.tools.length > 0) {
            rounds.push({
                text: partial,
                reasoning: String(turn?.partialReasoning || '').trim(),
                tools: [],
                interrupted: true,
            });
        }
    }

    return rounds;
}

/**
 * Fast zero-copy check for whether an Ask AI turn has any copyable text,
 * avoiding full string concatenation and deep-cloning during DOM renders.
 *
 * @param {object | null | undefined} turn
 * @returns {boolean}
 */
export function hasAskTurnCopyText(turn) {
    if (!turn || typeof turn !== 'object') return false;
    if (aiTurnText(turn)) return true;
    if (String(turn.error || '').trim()) return true;
    if (String(turn.partialAnswer || '').trim()) return true;
    for (const m of collectReplayableToolMessages(turn.toolMessages)) {
        if (m.role === 'assistant' && extractTextContent(m.content).trim()) {
            return true;
        }
    }
    return false;
}

/**
 * Builds the copyable plain text for an Ask AI turn by joining intermediate
 * model text outputs (when present) and the final answer or error in order.
 *
 * @param {object | null | undefined} turn
 * @returns {string}
 */
export function formatAskTurnCopyText(turn) {
    const parts = [];
    for (const round of extractAskProcessRounds(turn)) {
        if (round.text) parts.push(round.text);
    }
    const finalText = aiTurnText(turn);
    if (finalText && parts[parts.length - 1] !== finalText) {
        parts.push(finalText);
    }
    const errText = String(turn?.error || '').trim();
    if (errText && parts[parts.length - 1] !== errText) {
        parts.push(errText);
    }
    return parts.join('\n\n').trim();
}

function isReplayableAiTurn(t) {
    if (!t || t.role !== 'ai') return false;
    const answer = aiTurnText(t);
    if (!t.error && answer && t.status !== 'in_progress' && t.status !== 'interrupted') {
        return true;
    }
    if (String(t?.partialAnswer || '').trim()) {
        return true;
    }
    return hasReplayableToolMessages(t.toolMessages);
}

export function buildAskHistory(turns, { cloneMessages = true } = {}) {
    const list = Array.isArray(turns) ? turns : [];
    let startIdx = 0;
    let latestCompaction = null;
    for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i]?.role === 'compaction' && String(list[i]?.summaryText || '').trim()) {
            latestCompaction = list[i];
            startIdx = i + 1;
            break;
        }
    }

    const tail = [];
    for (let i = startIdx; i < list.length; i += 1) {
        const t = list[i];
        if (!t || t.role === 'compaction') continue;
        if (t.role === 'user') {
            const text = String(t.text || '').trim();
            const attachments = normalizeImageAttachments(t.attachments);
            if (!text && !attachments.length) continue;
            const next = list[i + 1];
            if (!next) continue;
            if (next.role === 'ai' && !isReplayableAiTurn(next)) {
                i += 1;
                continue;
            }
            tail.push({
                role: 'user',
                content: text,
                ...(attachments.length ? { attachments } : {}),
            });
        } else if (t.role === 'ai') {
            const answer = aiTurnText(t);
            const isComplete = !t.error && Boolean(answer) && t.status !== 'in_progress' && t.status !== 'interrupted';
            const validToolMessages = cloneMessages
                ? sanitizeReplayableToolMessages(t.toolMessages)
                : collectReplayableToolMessages(t.toolMessages);
            if (!isComplete && validToolMessages.length === 0) continue;
            if (validToolMessages.length > 0) {
                for (const tm of validToolMessages) {
                    tail.push(tm);
                }
            }
            if (isComplete) {
                tail.push(buildAssistantTurnMessage({ ...t, assistantText: answer }, { includeToolCalls: false }));
            } else {
                tail.push({ role: 'assistant', content: buildInterruptedClosureText(t) });
            }
        }
    }

    if (!latestCompaction) {
        return tail;
    }
    return [
        ...buildCheckpointMessages(latestCompaction.summaryText, tail),
        ...tail,
    ];
}

function generateTurnId() {
    return `turn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Runs one complete unified Workbench Agent turn:
 * `flushPendingWrites` -> `POST /api/ai/turns/begin` -> tool loop (with
 * proactive & reactive context compaction) -> `finally` `POST /api/ai/turns/finalize`
 * and orphan `wb_app_capture` attachment cleanup on abort/failure.
 */
export async function runAsk({
    question,
    attachments = [],
    history = [],
    sessionId = '',
    turnId = '',
    tabId = '',
    acceptsImages = true,
    acceptsFiles = false,
    systemPrompt = '',
    skillsConfig = null,
    uiLocale = null,
    maxContext = DEFAULT_CONTEXT_BUDGET,
    maxTokens = DEFAULT_RESPONSE_RESERVE,
    request,
    generateSummary = null,
    context = null,
    registry = defaultRegistry,
    customTools = null,
    extensionTools = null,
    fetchFn = globalThis.fetch,
    runPageAction = null,
    deleteAttachments = null,
    loadDataUrl = null,
    onAssistantText = null,
    onStep = null,
    onUsage = null,
    onCompacted = null,
    onTurnBegin = null,
    onCheckpoint = null,
    signal = null,
}) {
    if (typeof request !== 'function') {
        throw new Error('runAsk requires a request function.');
    }

    const effectiveTurnId = String(turnId || '').trim() || generateTurnId();
    const effectiveSessionId = String(sessionId || '').trim() || `sess_${effectiveTurnId}`;
    const effectiveTabId = String(tabId || context?.aiBridge?.getTabId?.() || '').trim() || undefined;
    const resolvedCustomTools = Array.isArray(customTools)
        ? customTools
        : (Array.isArray(context?.extensionSettings?.workbench?.customTools)
            ? context.extensionSettings.workbench.customTools
            : []);
    const resolvedExtensionTools = Array.isArray(extensionTools)
        ? extensionTools
        : (typeof registry?.getAgentTools === 'function' ? registry.getAgentTools() : []);
    const extraToolMap = resolveExtraToolMap({
        customTools: resolvedCustomTools,
        extensionTools: resolvedExtensionTools,
    });
    let tools = [
        ...askTools({ acceptsImages }),
        ...[...extraToolMap.values()].map(entry => entry.schema),
    ];
    const allowedToolNames = new Set(tools.map(t => t.function.name));

    const currentAttachments = normalizeImageAttachments(attachments);
    const promptQuestion = String(question || '').trim()
        || (currentAttachments.length ? buildAttachmentSummaryLabel('', currentAttachments, i18n('[Image]'), i18n('[File]')) : '');
    const skillsContext = context ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
    const wbSkillsSettings = skillsConfig !== null
        ? { skills: skillsConfig }
        : (skillsContext?.extensionSettings?.workbench ?? null);
    const visibleSkills = await resolveWorkbenchVisibleSkills(skillsContext, wbSkillsSettings);
    const resolvedUiLocale = String(
        uiLocale !== null && uiLocale !== undefined
            ? uiLocale
            : (typeof skillsContext?.getCurrentLocale === 'function' ? skillsContext.getCurrentLocale() : ''),
    ).trim();

    let messages = [
        { role: 'system', content: askSystemPrompt(systemPrompt, visibleSkills, { uiLocale: resolvedUiLocale }) },
        ...(Array.isArray(history) ? history : []),
        {
            role: 'user',
            content: promptQuestion,
            ...(currentAttachments.length ? { attachments: currentAttachments } : {}),
        },
    ];

    const imageCache = new Map();
    const reads = [];
    const turnAgentMessages = [];
    const captureAttachmentPaths = [];
    const compactedCapturePaths = [];
    const persistedCapturePaths = new Set();
    const compactionEvents = [];
    let sent = messages.reduce((n, m) => n + extractTextContent(m.content).length, 0);
    let lastUsage = null;
    let deltaTokensSinceUsage = 0;
    let beginSucceeded = false;
    let latestChanges = [];
    let finalizedChanges = [];
    let loopSucceeded = false;
    let pendingRoundText = '';
    let pendingRoundReasoning = '';

    const compactionThreshold = computeCompactionThreshold({ maxContext, maxTokens });

    const currentTokenEstimate = () => {
        if (lastUsage) {
            const p = Number(lastUsage.prompt_tokens) || 0;
            const c = Number(lastUsage.completion_tokens) || 0;
            if (p + c > 0) return p + c + deltaTokensSinceUsage;
        }
        return estimateMessageTokens(messages);
    };

    const emitCheckpoint = async (event) => {
        if (typeof onCheckpoint !== 'function') return;
        const survivingCaptures = collectAttachmentPathsFromRecords(turnAgentMessages, { filter: isAiAttachmentPath });
        await onCheckpoint({
            event,
            turnId: effectiveTurnId,
            reads: reads.map(r => ({ ...r })),
            toolMessages: turnAgentMessages.map(m => JSON.parse(JSON.stringify(m))),
            ...(pendingRoundText ? { partialAnswer: pendingRoundText } : {}),
            ...(pendingRoundReasoning ? { partialReasoning: pendingRoundReasoning } : {}),
            changes: latestChanges.map(c => ({ ...c })),
            usage: lastUsage ? { ...lastUsage } : null,
            estimatedTokens: currentTokenEstimate(),
            compactionEvents: compactionEvents.map(ev => ({ ...ev })),
            captureAttachmentPaths: survivingCaptures,
            sent,
        });
        for (const p of survivingCaptures) {
            persistedCapturePaths.add(p);
        }
    };

    const runCompactionNow = async (reason) => {
        if (typeof generateSummary !== 'function') return false;
        const nonSystem = messages.filter(m => m?.role !== 'system');
        if (groupExchangeBlocks(nonSystem).length < 2) return false;
        const isMidTurn = turnAgentMessages.length > 0;
        const compacted = await compactAgentHistory({
            messages,
            generateSummary,
            signal,
            beforeTokens: currentTokenEstimate(),
        });
        messages = compacted.compactedMessages;
        if (isMidTurn) {
            const prevPaths = new Set(collectAttachmentPathsFromRecords(turnAgentMessages, { filter: isAiAttachmentPath }));
            const survivingTail = Array.isArray(compacted.tailMessages)
                ? compacted.tailMessages.filter(m => m && (m.role === 'assistant' || m.role === 'tool'))
                : [];
            turnAgentMessages.splice(0, turnAgentMessages.length, ...survivingTail);
            const survivingPaths = new Set(collectAttachmentPathsFromRecords(turnAgentMessages, { filter: isAiAttachmentPath }));
            for (const p of prevPaths) {
                if (!survivingPaths.has(p)) compactedCapturePaths.push(p);
            }
        }
        lastUsage = null;
        deltaTokensSinceUsage = 0;
        const event = {
            id: `cmp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            reason,
            placement: isMidTurn ? 'before-ai' : 'before-user',
            beforeTokens: compacted.beforeTokens,
            afterTokens: compacted.afterTokens,
            summaryText: compacted.summaryText,
            at: Date.now(),
        };
        compactionEvents.push(event);
        onCompacted?.(event);
        if (beginSucceeded) {
            await emitCheckpoint('compaction');
        }
        return true;
    };

    // Pre-turn flush & begin
    if (signal?.aborted) throw new Error(i18n('Stopped'));
    if (typeof context?.aiBridge?.flushPendingWrites === 'function') {
        await context.aiBridge.flushPendingWrites();
    }
    if (signal?.aborted) throw new Error(i18n('Stopped'));

    const sessionAttachmentManifest = collectAttachmentsFromRecords(
        [
            ...(Array.isArray(history) ? history : []),
            ...(currentAttachments.length ? [{ attachments: currentAttachments }] : []),
        ],
        { filter: isAiAttachmentPath },
    );

    const beginResp = await postAiJson('/api/ai/turns/begin', {
        sessionId: effectiveSessionId,
        turnId: effectiveTurnId,
        source: 'workbench',
        ...(effectiveTabId ? { tabId: effectiveTabId } : {}),
        attachments: sessionAttachmentManifest,
    }, { context, fetchFn, signal });
    beginSucceeded = true;

    const bashPythonAvailable = beginResp?.capabilities?.bashPython === true;
    if (bashPythonAvailable) {
        tools = [
            ...askTools({ acceptsImages, bashPython: true }),
            ...[...extraToolMap.values()].map(entry => entry.schema),
        ];
        if (messages[0]?.role === 'system') {
            messages[0] = {
                role: 'system',
                content: askSystemPrompt(systemPrompt, visibleSkills, { uiLocale: resolvedUiLocale, bashPython: true }),
            };
        }
    }

    const vfsPathByAttachmentPath = new Map();
    if (Array.isArray(beginResp?.attachments)) {
        for (const item of beginResp.attachments) {
            if (typeof item?.path === 'string' && typeof item?.vfsPath === 'string' && item.path && item.vfsPath) {
                vfsPathByAttachmentPath.set(item.path, item.vfsPath);
            }
        }
    }

    let loopError = null;
    let finalAnswer = '';
    let finalReasoningMeta = {};

    try {
        onTurnBegin?.(effectiveTurnId);
        while (true) {
            if (signal?.aborted) throw new Error(i18n('Stopped'));

            let compactedThisStep = false;
            const estBefore = currentTokenEstimate();
            if (estBefore >= compactionThreshold && typeof generateSummary === 'function') {
                compactedThisStep = await runCompactionNow('proactive');
                if (signal?.aborted) throw new Error(i18n('Stopped'));
            }

            let resp;
            while (true) {
                const outbound = await hydrateMessagesForLlm(messages, {
                    context,
                    loadDataUrl,
                    cache: imageCache,
                    vfsPathByAttachmentPath,
                    acceptsImages,
                    acceptsFiles,
                    signal,
                    fetchFn,
                });
                try {
                    resp = await request(outbound, tools, {
                        requestSource: WORKBENCH_AGENT_REQUEST_SOURCE,
                        signal,
                    });
                    break;
                } catch (reqErr) {
                    if (signal?.aborted) throw new Error(i18n('Stopped'));
                    if (!compactedThisStep && isContextOverflowError(reqErr) && typeof generateSummary === 'function') {
                        const didCompact = await runCompactionNow('overflow');
                        if (didCompact) {
                            compactedThisStep = true;
                            continue;
                        }
                    }
                    throw reqErr;
                }
            }

            if (signal?.aborted) throw new Error(i18n('Stopped'));

            if (resp?.usage && typeof resp.usage === 'object') {
                lastUsage = resp.usage;
                deltaTokensSinceUsage = 0;
                onUsage?.({
                    usage: lastUsage,
                    estimatedTokens: currentTokenEstimate(),
                    threshold: compactionThreshold,
                });
            }

            const text = String(resp?.text ?? resp?.assistantText ?? '');
            const calls = Array.isArray(resp?.calls)
                ? resp.calls
                : (Array.isArray(resp?.toolCalls) ? resp.toolCalls : []);

            if (!calls.length) {
                pendingRoundText = '';
                pendingRoundReasoning = '';
                finalAnswer = text.trim() || i18n('(The AI gave no answer)');
                finalReasoningMeta = extractNativeReasoningMeta(resp);
                loopSucceeded = true;
                break;
            }

            const roundText = text.trim();
            const roundReasoning = String(resp?.reasoning || '').trim();
            pendingRoundText = roundText;
            pendingRoundReasoning = roundReasoning;
            if (roundText) {
                onAssistantText?.({
                    text: roundText,
                    reasoning: roundReasoning,
                    calls: calls.map(c => ({ id: c.id, name: c.name, args: c.args || {} })),
                });
                if (typeof onCheckpoint === 'function') {
                    await emitCheckpoint('assistant_text');
                }
            }

            const pendingCaptureAttachments = new Map();
            const executeBuiltinTool = async (toolName, toolArgs = {}, callId = '', { attachmentCallId = callId } = {}) => {
                const args = toolArgs && typeof toolArgs === 'object' ? toolArgs : {};
                if (toolName === 'wb_bash') {
                    return await postAiJson('/api/ai/vfs/bash', {
                        sessionId: effectiveSessionId,
                        turnId: effectiveTurnId,
                        ...(effectiveTabId ? { tabId: effectiveTabId } : {}),
                        callId,
                        command: args.command,
                        cwd: args.cwd,
                    }, { context, fetchFn, signal });
                }
                if (toolName === 'wb_read') {
                    return await postAiJson('/api/ai/vfs/read', {
                        sessionId: effectiveSessionId,
                        turnId: effectiveTurnId,
                        ...(effectiveTabId ? { tabId: effectiveTabId } : {}),
                        path: args.path,
                        offset: args.offset,
                        limit: args.limit,
                    }, { context, fetchFn, signal });
                }
                if (toolName === 'wb_edit') {
                    return await postAiJson('/api/ai/vfs/edit', {
                        sessionId: effectiveSessionId,
                        turnId: effectiveTurnId,
                        ...(effectiveTabId ? { tabId: effectiveTabId } : {}),
                        path: args.path,
                        old_string: args.old_string,
                        new_string: args.new_string,
                        replace_all: args.replace_all,
                        edits: args.edits,
                    }, { context, fetchFn, signal });
                }
                if (toolName === 'wb_write') {
                    return await postAiJson('/api/ai/vfs/write', {
                        sessionId: effectiveSessionId,
                        turnId: effectiveTurnId,
                        ...(effectiveTabId ? { tabId: effectiveTabId } : {}),
                        path: args.path,
                        content: args.content,
                        delete: args.delete,
                    }, { context, fetchFn, signal });
                }
                if (Object.hasOwn(PAGE_TOOL_TO_ACTION, toolName)) {
                    if (toolName === 'wb_app_capture' && acceptsImages === false) {
                        throw new Error('wb_app_capture is unavailable because the active model does not accept image inputs.');
                    }
                    const action = PAGE_TOOL_TO_ACTION[toolName];
                    const result = typeof runPageAction === 'function'
                        ? await runPageAction({
                            sessionId: effectiveSessionId,
                            tabId: effectiveTabId,
                            action,
                            params: args,
                            signal,
                        })
                        : await postAiJson('/api/ai/page/action', {
                            sessionId: effectiveSessionId,
                            ...(effectiveTabId ? { tabId: effectiveTabId } : {}),
                            action,
                            params: args,
                        }, { context, fetchFn, signal });

                    if (toolName === 'wb_app_capture' && attachmentCallId && result?.ok && result?.attachment?.path) {
                        const att = normalizeImageAttachments([result.attachment])[0];
                        if (att) {
                            captureAttachmentPaths.push(att.path);
                            const existing = pendingCaptureAttachments.get(attachmentCallId) || [];
                            existing.push(att);
                            pendingCaptureAttachments.set(attachmentCallId, existing);
                        }
                    }
                    return result;
                }
                throw new Error(`Unknown built-in tool: ${toolName}`);
            };

            const baseCtx = context ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
            let invokeSeq = 0;

            let executedTurn;
            try {
                executedTurn = await executeToolTurn(
                    { ...resp, assistantText: text, toolCalls: calls },
                    {
                        tools,
                        allowedNames: allowedToolNames,
                        serializeResult: serializeToolResult,
                        abortSignal: signal,
                        beforeCall: () => {
                            if (signal?.aborted) throw new Error(i18n('Stopped'));
                        },
                        execute: async (call) => {
                            const args = call.args || {};
                            let result;
                            if (isBuiltinAgentToolName(call.name)) {
                                result = await executeBuiltinTool(call.name, args, call.id);
                            } else if (extraToolMap.has(call.name)) {
                                const customEntry = extraToolMap.get(call.name);
                                const toolCtx = buildCustomToolContext(baseCtx, {
                                    signal,
                                    sessionId: effectiveSessionId,
                                    turnId: effectiveTurnId,
                                    invokeTool: async (toolName, toolArgs) => {
                                        if (!isBuiltinAgentToolName(toolName)) {
                                            throw new Error(`ctx.invokeTool only supports built-in wb_* tools, got "${String(toolName ?? '')}"`);
                                        }
                                        if (toolName === 'wb_app_capture' && acceptsImages === false) {
                                            throw new Error('wb_app_capture is unavailable because the active model does not accept image inputs.');
                                        }
                                        invokeSeq += 1;
                                        return await executeBuiltinTool(
                                            toolName,
                                            toolArgs,
                                            `${call.id}_invoke_${invokeSeq}`,
                                            { attachmentCallId: call.id },
                                        );
                                    },
                                });
                                try {
                                    const out = await customEntry.exec(args, toolCtx);
                                    if (signal?.aborted) throw new Error(i18n('Stopped'));
                                    result = out === undefined ? { ok: true } : out;
                                } catch (toolErr) {
                                    if (signal?.aborted) {
                                        throw new Error(i18n('Stopped'));
                                    }
                                    result = { ok: false, error: String(toolErr?.message || toolErr) };
                                }
                            } else {
                                return { ok: false, error: `Unknown tool: ${call.name}` };
                            }

                            if (signal?.aborted) throw new Error(i18n('Stopped'));
                            return result;
                        },
                        afterCall: (outcome) => {
                            if (signal?.aborted) throw new Error(i18n('Stopped'));
                            const contentLen = typeof outcome.content === 'string'
                                ? outcome.content.length
                                : JSON.stringify(outcome.content ?? '').length;
                            sent += contentLen;
                            if (!outcome.validationFailed) {
                                reads.push({ name: outcome.name, args: outcome.call.args || {}, chars: contentLen });
                                onStep?.({ name: outcome.name, args: outcome.call.args || {} });
                            }
                        },
                    },
                );
            } catch (execErr) {
                if (signal?.aborted) throw new Error(i18n('Stopped'));
                throw execErr;
            }

            const enrichedToolMessages = executedTurn.toolMessages.map((tm) => {
                const capAtts = pendingCaptureAttachments.get(tm.tool_call_id);
                if (!capAtts || capAtts.length === 0) return tm;
                return { ...tm, attachments: capAtts };
            });

            deltaTokensSinceUsage += estimateMessageTokens([executedTurn.assistantMessage, ...enrichedToolMessages]);
            messages.push(executedTurn.assistantMessage, ...enrichedToolMessages);
            turnAgentMessages.push(executedTurn.assistantMessage, ...enrichedToolMessages);
            pendingRoundText = '';
            pendingRoundReasoning = '';

            if (typeof onCheckpoint === 'function') {
                const mayHaveMutatedVfs = executedTurn.outcomes.some(o => (
                    !o.validationFailed
                    && (o.name === 'wb_edit' || o.name === 'wb_write' || o.name === 'wb_bash' || !isBuiltinAgentToolName(o.name))
                ));
                if (mayHaveMutatedVfs) {
                    try {
                        const cp = await postAiJson('/api/ai/turns/checkpoint', {
                            sessionId: effectiveSessionId,
                            turnId: effectiveTurnId,
                        }, { context, fetchFn });
                        if (Array.isArray(cp?.changes)) {
                            latestChanges = cp.changes;
                        }
                    } catch (cpErr) {
                        console.error('[workbench/ask] Failed to checkpoint AI turn diff:', cpErr);
                    }
                }
                await emitCheckpoint('tool_turn');
            }
        }
    } catch (err) {
        loopError = err;
    } finally {
        if (beginSucceeded) {
            try {
                // Intentionally omit aborted `signal` so server turn finalization always completes cleanly.
                const fin = await postAiJson('/api/ai/turns/finalize', {
                    sessionId: effectiveSessionId,
                    turnId: effectiveTurnId,
                }, { context, fetchFn });
                finalizedChanges = Array.isArray(fin?.changes) ? fin.changes : latestChanges;
            } catch (finErr) {
                console.error('[workbench/ask] Failed to finalize AI turn:', finErr);
                finalizedChanges = latestChanges;
                if (!loopError) {
                    loopError = finErr;
                }
            }
        }

        const survivingAfterLoop = new Set(collectAttachmentPathsFromRecords(turnAgentMessages, { filter: isAiAttachmentPath }));
        const pathsToDelete = !loopSucceeded
            ? [...new Set([
                ...captureAttachmentPaths.filter(p => !persistedCapturePaths.has(p)),
                ...compactedCapturePaths.filter(p => !survivingAfterLoop.has(p)),
            ])].filter(isAiAttachmentPath)
            : [...new Set(compactedCapturePaths.filter(p => !survivingAfterLoop.has(p)))].filter(isAiAttachmentPath);
        if (pathsToDelete.length > 0) {
            const deleter = typeof deleteAttachments === 'function'
                ? deleteAttachments
                : (paths) => deleteChatAttachments(context, paths, { fetchFn });
            try {
                const cleanup = await deleter(pathsToDelete);
                if (Array.isArray(cleanup?.failed) && cleanup.failed.length > 0) {
                    console.error('[workbench/ask] Partial failure cleaning up capture attachments:', cleanup.failed);
                }
            } catch (delErr) {
                console.error('[workbench/ask] Failed to clean up capture attachments:', delErr);
            }
        }
    }

    const survivingCapturePaths = collectAttachmentPathsFromRecords(turnAgentMessages, { filter: isAiAttachmentPath });

    if (loopError) {
        if (typeof loopError === 'object' && loopError !== null) {
            loopError.turnId = effectiveTurnId;
            loopError.changes = finalizedChanges;
            loopError.reads = reads;
            loopError.toolMessages = turnAgentMessages;
            if (pendingRoundText) loopError.partialAnswer = pendingRoundText;
            if (pendingRoundReasoning) loopError.partialReasoning = pendingRoundReasoning;
            loopError.usage = lastUsage;
            loopError.estimatedTokens = currentTokenEstimate();
            loopError.compactionEvents = compactionEvents;
            loopError.captureAttachmentPaths = survivingCapturePaths;
            loopError.sent = sent;
        }
        throw loopError;
    }

    const requestIds = extractRequestIdsFromText(finalAnswer, turnAgentMessages);
    return {
        turnId: effectiveTurnId,
        answer: finalAnswer,
        ...finalReasoningMeta,
        changes: finalizedChanges,
        requestIds,
        reads,
        toolMessages: turnAgentMessages,
        usage: lastUsage,
        estimatedTokens: currentTokenEstimate(),
        compactionEvents,
        captureAttachmentPaths: survivingCapturePaths,
        sent,
    };
}

const READ_LABEL_KEYS = {
    wb_bash: 'Run command',
    wb_read: 'Read file',
    wb_edit: 'Edit file',
    wb_write: 'Write file',
    wb_prompt_simulate: 'Simulate prompt',
    wb_regex_test: 'Test regex',
    wb_app_snapshot: 'Inspect UI',
    wb_app_interact: 'Operate UI',
    wb_app_capture: 'Capture screenshot',
    wb_app_evaluate: 'Run page script',
    wb_perf_report: 'Inspect performance',
};

export function readLabel(name) {
    const key = READ_LABEL_KEYS[name];
    return key ? i18n(key) : String(name ?? '');
}

export function getReadLabels() {
    return Object.fromEntries(Object.entries(READ_LABEL_KEYS).map(([k, v]) => [k, i18n(v)]));
}

/** "Run command ×2 · Edit file" */
export function readsSummary(reads, extraLabels = null) {
    if (!Array.isArray(reads) || reads.length === 0) return '';
    const counts = new Map();
    for (const r of reads) {
        if (!r || typeof r !== 'object' || !r.name) continue;
        counts.set(r.name, (counts.get(r.name) || 0) + 1);
    }
    return [...counts.entries()]
        .map(([name, n]) => `${extraLabels?.[name] || readLabel(name)}${n > 1 ? ` ×${n}` : ''}`)
        .join(' · ');
}
