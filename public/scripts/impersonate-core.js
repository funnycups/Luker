// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    BUILTIN_PRESET_IDS,
    isBuiltinPresetRef,
} from './lib/builtin-presets.js';

export const IMPERSONATE_REPLY_TOOL_NAME = 'submit_impersonate_replies';

export const DEFAULT_IMPERSONATION_PROMPT = [
    'Write 2–3 distinct candidate replies strictly from {{user}}\'s perspective, matching {{user}}\'s established persona, language, and writing style in the transcript.',
    'Give each candidate a noticeably different tone, angle, or action, with an optional short label summarizing its approach.',
    'Include only {{user}}\'s message content: no {{user}}: name prefix, no dialogue or actions for {{charIfNotGroup}}, no story continuation past {{user}}\'s turn, and no OOC commentary.',
].join('\n');

export const DEFAULT_IMPERSONATE_SETTINGS = Object.freeze({
    api_preset: '',
    llm_preset: '',
    prompt: '',
});

/**
 * Normalize persisted impersonate settings into a clean shape.
 * @param {unknown} raw
 * @returns {{ api_preset: string, llm_preset: string, prompt: string }}
 */
export function normalizeImpersonateSettings(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ...DEFAULT_IMPERSONATE_SETTINGS };
    }
    return {
        api_preset: typeof raw.api_preset === 'string' ? raw.api_preset.trim() : '',
        llm_preset: typeof raw.llm_preset === 'string' ? raw.llm_preset.trim() : '',
        prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
    };
}

/**
 * Resolve the active impersonation prompt at call time.
 * Empty stored overrides resolve to the live DEFAULT_IMPERSONATION_PROMPT constant.
 * @param {unknown} settings
 * @returns {string}
 */
export function getEffectiveImpersonationPrompt(settings) {
    const normalized = normalizeImpersonateSettings(settings);
    return normalized.prompt.trim() ? normalized.prompt : DEFAULT_IMPERSONATION_PROMPT;
}

/**
 * Serialize a UI textarea value into the persisted override slot.
 * Blank text or text identical to DEFAULT_IMPERSONATION_PROMPT stores '' so future default updates are never shadowed.
 * @param {unknown} rawValue
 * @returns {string}
 */
export function serializeImpersonationPromptOverride(rawValue) {
    const text = typeof rawValue === 'string' ? rawValue : '';
    const trimmed = text.trim();
    if (!trimmed || trimmed === DEFAULT_IMPERSONATION_PROMPT.trim()) {
        return '';
    }
    return text;
}

/**
 * Validate Chat Completion preconditions and resolve connection profile + Chat Completion preset targets
 * via `context.resolveTaskAi`.
 * @param {object} args
 * @param {{ resolveTaskAi?: (options: object) => { apiPresetName?: string, llmPresetName?: string } }} args.context
 * @param {unknown} args.settings
 * @param {string} args.mainApi
 * @param {Array<string|{ name?: string }>} [args.connectionProfiles]
 * @param {string[]} [args.presetNames]
 * @returns {{ ok: true, apiPresetName: string, resolvedPresetRef: string } | { ok: false, code: 'non_cc_api' | 'missing_api_preset' | 'missing_llm_preset', name?: string }}
 */
export function resolveImpersonateTargets({
    context,
    settings,
    mainApi = '',
    connectionProfiles = [],
    presetNames = [],
} = {}) {
    if (typeof context?.resolveTaskAi !== 'function') {
        throw new TypeError('resolveImpersonateTargets requires context.resolveTaskAi');
    }

    const normalized = normalizeImpersonateSettings(settings);
    let resolved;
    try {
        resolved = context.resolveTaskAi({
            role: 'main',
            ownConnection: normalized.api_preset,
            ownPreset: normalized.llm_preset,
            defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
        });
    } catch {
        return { ok: false, code: 'missing_llm_preset', name: normalized.llm_preset };
    }

    const apiPresetName = String(resolved?.apiPresetName || '').trim();
    let resolvedPresetRef = String(resolved?.llmPresetName ?? '').trim();

    if (apiPresetName) {
        const profileNames = new Set(
            (Array.isArray(connectionProfiles) ? connectionProfiles : [])
                .map(entry => (typeof entry === 'string' ? entry : entry?.name))
                .map(name => String(name || '').trim())
                .filter(Boolean),
        );
        if (!profileNames.has(apiPresetName)) {
            return { ok: false, code: 'missing_api_preset', name: apiPresetName };
        }
    } else if (String(mainApi || '').trim() !== 'openai') {
        return { ok: false, code: 'non_cc_api' };
    }

    if (resolvedPresetRef && !isBuiltinPresetRef(resolvedPresetRef)) {
        const normalizedNames = (Array.isArray(presetNames) ? presetNames : [])
            .map(name => String(name || '').trim())
            .filter(Boolean);
        const exactMatch = normalizedNames.find(name => name === resolvedPresetRef);
        const lowerTarget = resolvedPresetRef.toLowerCase();
        const canonicalName = exactMatch
            ?? normalizedNames.find(name => name.toLowerCase() === lowerTarget)
            ?? '';
        if (!canonicalName) {
            return { ok: false, code: 'missing_llm_preset', name: resolvedPresetRef };
        }
        resolvedPresetRef = canonicalName;
    }

    return {
        ok: true,
        apiPresetName,
        resolvedPresetRef,
    };
}

/**
 * Flatten depth, Author's Note, and Example Message world info buckets into `worldInfoAfterEntries`
 * so Memory Graph persistent projections and lorebook entries stay inside `<story_context>`
 * regardless of configured injection position and never splice after the closing user cue.
 * @param {object} payload
 * @returns {object}
 */
export function flattenImpersonateWorldInfo(payload = {}) {
    if (!payload || typeof payload !== 'object') {
        return payload;
    }

    const afterEntries = Array.isArray(payload.worldInfoAfterEntries)
        ? payload.worldInfoAfterEntries.map(entry => String(entry ?? '').trim()).filter(Boolean)
        : [];
    const seen = new Set(afterEntries);

    const appendUnique = (rawEntry) => {
        const extracted = rawEntry && typeof rawEntry === 'object' ? rawEntry.content : rawEntry;
        const text = String(extracted ?? '').trim();
        if (!text || seen.has(text)) {
            return;
        }
        seen.add(text);
        afterEntries.push(text);
    };

    if (Array.isArray(payload.worldInfoDepth)) {
        for (const group of payload.worldInfoDepth) {
            if (!Array.isArray(group?.entries)) continue;
            for (const line of group.entries) {
                appendUnique(line);
            }
        }
    }
    if (Array.isArray(payload.anBefore)) {
        for (const entry of payload.anBefore) appendUnique(entry);
    }
    if (Array.isArray(payload.anAfter)) {
        for (const entry of payload.anAfter) appendUnique(entry);
    }
    if (Array.isArray(payload.worldInfoExamples)) {
        for (const entry of payload.worldInfoExamples) appendUnique(entry);
    }

    payload.worldInfoAfterEntries = afterEntries;
    payload.worldInfoDepth = [];
    payload.anBefore = [];
    payload.anAfter = [];
    payload.worldInfoExamples = [];
    return payload;
}

/**
 * Format active (non-disabled) group members' character cards regardless of group.generation_mode.
 * @param {object | null} group
 * @param {Array<object>} characters
 * @param {{ substitute?: (text: string, userName: string | null, charName: string) => string }} [options]
 * @returns {string}
 */
export function formatGroupCharactersBlock(group, characters, { substitute = null } = {}) {
    if (!group || !Array.isArray(group.members) || !Array.isArray(characters)) {
        return '';
    }
    const disabled = new Set(Array.isArray(group.disabled_members) ? group.disabled_members : []);
    const seen = new Set();
    const byAvatar = new Map(characters.filter(Boolean).map(char => [char.avatar, char]));
    const sections = [];

    for (const avatar of group.members) {
        if (!avatar || disabled.has(avatar) || seen.has(avatar)) continue;
        seen.add(avatar);
        const character = byAvatar.get(avatar);
        if (!character) continue;

        const charName = String(character.name || '').trim();
        if (!charName) continue;
        const transform = (value) => {
            const raw = String(value ?? '').trim();
            if (!raw) return '';
            return typeof substitute === 'function' ? String(substitute(raw, null, charName) ?? '').trim() : raw;
        };

        const description = transform(character.description ?? character.data?.description);
        const personality = transform(character.personality ?? character.data?.personality);
        const scenario = transform(character.scenario ?? character.data?.scenario);

        const lines = [`### ${charName}`];
        if (description) lines.push(`Description: ${description}`);
        if (personality) lines.push(`Personality: ${personality}`);
        if (scenario) lines.push(`Scenario: ${scenario}`);
        sections.push(lines.join('\n'));
    }

    return sections.join('\n\n');
}

/**
 * Build speaker-labeled transcript text from `readPluginFloors` records, fitting within the
 * downstream API's real context-window token budget (`openai_max_context - openai_max_tokens`).
 * Always retains at least the newest non-empty floor so the model sees the immediate turn.
 * @param {Array<{ sourceIndex?: number, is_user?: boolean, mesCooked?: string }>} floorRecords
 * @param {object} options
 * @param {Array<object>} [options.chat]
 * @param {string} [options.name1]
 * @param {string} [options.name2]
 * @param {number} [options.maxTokens]
 * @param {(text: string) => Promise<number> | number} options.countTokens
 * @returns {Promise<string>}
 */
export async function buildImpersonateTranscript(floorRecords, {
    chat = [],
    name1 = 'User',
    name2 = 'Character',
    maxTokens = null,
    countTokens,
    countTokensBatch = null,
    signal = null,
} = {}) {
    if (signal?.aborted) {
        return '';
    }
    const records = Array.isArray(floorRecords) ? floorRecords : [];
    const formattedEntries = [];
    for (const rec of records) {
        const body = String(rec?.mesCooked ?? '').trim();
        if (!body) continue;
        const sourceMsg = Number.isInteger(rec?.sourceIndex) ? chat[rec.sourceIndex] : null;
        const speaker = String(sourceMsg?.name || (rec?.is_user ? name1 : name2) || (rec?.is_user ? 'User' : 'Character')).trim();
        formattedEntries.push(`[${speaker}]: ${body}`);
    }

    if (formattedEntries.length === 0) {
        return '';
    }

    const fullTranscript = formattedEntries.join('\n\n');
    const hasExplicitBudget = maxTokens !== null
        && maxTokens !== undefined
        && Number.isFinite(Number(maxTokens))
        && Number(maxTokens) >= 0;
    const budget = hasExplicitBudget
        ? Math.floor(Number(maxTokens))
        : Infinity;

    if (!Number.isFinite(budget) || typeof countTokens !== 'function') {
        return fullTranscript;
    }

    if (budget === 0) {
        return formattedEntries[formattedEntries.length - 1];
    }

    const fullTokens = await countTokens(fullTranscript);
    if (signal?.aborted) {
        return '';
    }
    if (fullTokens <= budget) {
        return fullTranscript;
    }

    let entryTokenCounts = null;
    let separatorTokens = 0;
    if (typeof countTokensBatch === 'function') {
        const batchCounts = await countTokensBatch(['\n\n', ...formattedEntries]);
        if (signal?.aborted) {
            return '';
        }
        if (Array.isArray(batchCounts) && batchCounts.length === formattedEntries.length + 1) {
            separatorTokens = Number(batchCounts[0]) || 0;
            entryTokenCounts = batchCounts.slice(1).map(n => Number(n) || 0);
        }
    }

    if (!entryTokenCounts) {
        separatorTokens = await countTokens('\n\n');
        if (signal?.aborted) {
            return '';
        }
    }

    const kept = [];
    let usedTokens = 0;

    for (let i = formattedEntries.length - 1; i >= 0; i--) {
        if (signal?.aborted) {
            return '';
        }
        const entry = formattedEntries[i];
        const entryTokens = entryTokenCounts ? entryTokenCounts[i] : await countTokens(entry);
        if (signal?.aborted) {
            return '';
        }
        const additional = kept.length > 0 ? entryTokens + separatorTokens : entryTokens;
        if (kept.length > 0 && usedTokens + additional > budget) {
            break;
        }
        kept.unshift(entry);
        usedTokens += additional;
    }

    return kept.join('\n\n');
}

/**
 * Assemble the isolated task messages sent to `generateTask` / `generateTaskStream`.
 * Both messages set `substituteMacros: false` (so chat text and `/impersonate` directions
 * are never parsed as macros; the system prompt is pre-substituted with `skipSideEffects: true`)
 * and `applyPluginRegex: false` (so `readPluginFloors`'s already-cooked floors are not
 * double-cooked or rewritten by `USER_INPUT` regexes over assistant turns / XML wrappers).
 * @param {object} args
 * @param {string} args.systemPrompt
 * @param {string} [args.transcript]
 * @param {string} [args.userPersona]
 * @param {string} [args.groupCharactersBlock]
 * @param {string} [args.direction]
 * @param {string} [args.userName]
 * @returns {Array<{ role: 'system' | 'user', content: string, substituteMacros: false, applyPluginRegex: false }>}
 */
export function buildImpersonateTaskMessages({
    systemPrompt = '',
    transcript = '',
    userPersona = '',
    groupCharactersBlock = '',
    direction = '',
    userName = 'User',
} = {}) {
    const safeUserName = String(userName || 'User').trim() || 'User';
    const sections = [];

    const personaText = String(userPersona || '').trim();
    if (personaText) {
        sections.push(`<user_persona>\n${personaText}\n</user_persona>`);
    }

    const groupBlock = String(groupCharactersBlock || '').trim();
    if (groupBlock) {
        sections.push(`<group_characters>\n${groupBlock}\n</group_characters>`);
    }

    const transcriptText = String(transcript || '').trim();
    if (transcriptText) {
        sections.push(`<chat_transcript>\n${transcriptText}\n</chat_transcript>`);
    } else {
        sections.push(`<chat_transcript>\n(No prior messages yet. Draft ${safeUserName}'s opening message.)\n</chat_transcript>`);
    }

    const directionText = String(direction || '').trim();
    if (directionText) {
        sections.push(`<direction>\n${directionText}\n</direction>`);
    }

    sections.push(
        `Submit ${safeUserName}'s drafted reply or replies by calling the \`${IMPERSONATE_REPLY_TOOL_NAME}\` tool with a \`replies\` array of \`{ text, label? }\` items. Do not output the reply as plain text.`,
    );

    return [
        {
            role: 'system',
            content: String(systemPrompt || '').trim(),
            substituteMacros: false,
            applyPluginRegex: false,
        },
        {
            role: 'user',
            content: sections.join('\n\n'),
            substituteMacros: false,
            applyPluginRegex: false,
        },
    ];
}

/**
 * Build the single provider-safe tool definition used by isolated AI Impersonate.
 * Uses a single concrete `array` type for `replies` so OpenAI, Claude, Gemini,
 * DeepSeek, Cohere, and plain-text tool runtimes all receive an unambiguous schema.
 * @returns {Array<{ type: 'function', function: { name: string, description: string, parameters: object } }>}
 */
export function buildImpersonateTools() {
    return [
        {
            type: 'function',
            function: {
                name: IMPERSONATE_REPLY_TOOL_NAME,
                description: 'Submit one or more drafted replies written strictly from the user character perspective.',
                parameters: {
                    type: 'object',
                    properties: {
                        replies: {
                            type: 'array',
                            minItems: 1,
                            description: 'Candidate replies for the user character. Provide one entry for a single reply or multiple entries for distinct options.',
                            items: {
                                type: 'object',
                                properties: {
                                    label: {
                                        type: 'string',
                                        description: 'Optional short tag summarizing the tone, stance, or narrative direction of this draft.',
                                    },
                                    text: {
                                        type: 'string',
                                        description: 'Message body to send as the user character. No speaker prefix or OOC commentary.',
                                    },
                                },
                                required: ['text'],
                            },
                        },
                    },
                    required: ['replies'],
                },
            },
        },
    ];
}

function normalizeCandidateLabel(rawLabel) {
    if (typeof rawLabel !== 'string') return '';
    return rawLabel.replace(/\s+/g, ' ').trim();
}

function parseToolCallArgs(rawArgs) {
    if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
        return rawArgs;
    }
    if (typeof rawArgs === 'string') {
        const trimmed = rawArgs.trim();
        if (!trimmed) return null;
        try {
            const parsed = JSON.parse(trimmed);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }
    return null;
}

/**
 * Extract, clean, and deduplicate candidate replies from normalized `generateTask` toolCalls.
 * Never falls back to plain assistant text.
 * @param {unknown} toolCalls
 * @param {{ cleanText?: (raw: string) => string }} [options]
 * @returns {{ ok: true, candidates: Array<{ label: string, text: string }> } | { ok: false, code: 'missing_tool_call' | 'empty_replies', candidates: [] }}
 */
export function extractImpersonateCandidates(toolCalls, { cleanText = null } = {}) {
    const calls = Array.isArray(toolCalls) ? toolCalls : [];
    const matchingCalls = calls.filter(call => String(call?.name || '').trim() === IMPERSONATE_REPLY_TOOL_NAME);
    if (matchingCalls.length === 0) {
        return { ok: false, code: 'missing_tool_call', candidates: [] };
    }

    const clean = typeof cleanText === 'function'
        ? (value) => String(cleanText(value) ?? '').trim()
        : (value) => String(value ?? '').trim();

    const rawCandidates = [];
    for (const call of matchingCalls) {
        const parsedArgs = parseToolCallArgs(call?.args);
        if (!parsedArgs) continue;
        const rawReplies = parsedArgs.replies;
        if (Array.isArray(rawReplies)) {
            for (const item of rawReplies) {
                if (typeof item === 'string') {
                    rawCandidates.push({ label: '', rawText: item });
                } else if (item && typeof item === 'object' && !Array.isArray(item)) {
                    rawCandidates.push({
                        label: normalizeCandidateLabel(item.label),
                        rawText: typeof item.text === 'string' ? item.text : '',
                    });
                }
            }
        } else if (typeof rawReplies === 'string') {
            rawCandidates.push({ label: '', rawText: rawReplies });
        }
    }

    const candidates = [];
    const indexByText = new Map();
    for (const entry of rawCandidates) {
        const cleanedText = clean(entry.rawText);
        if (!cleanedText) continue;
        const existingIndex = indexByText.get(cleanedText);
        if (existingIndex !== undefined) {
            if (!candidates[existingIndex].label && entry.label) {
                candidates[existingIndex].label = entry.label;
            }
            continue;
        }
        indexByText.set(cleanedText, candidates.length);
        candidates.push({
            label: entry.label,
            text: cleanedText,
        });
    }

    if (candidates.length === 0) {
        return { ok: false, code: 'empty_replies', candidates: [] };
    }

    return { ok: true, candidates };
}
