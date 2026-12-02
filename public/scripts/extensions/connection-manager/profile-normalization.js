// SPDX-License-Identifier: AGPL-3.0-or-later

// Commands that can record an empty value into the profile
export const ALLOW_EMPTY = [
    'start-reply-with',
    'custom-include-body',
    'custom-exclude-body',
    'custom-include-headers',
];

export const CC_COMMANDS = [
    'api',
    // Keep duplicated API application for legacy command sequencing consistency.
    'api',
    'api-url',
    'custom-models',
    'model',
    'proxy',
    'base-url',
    'stop-strings',
    'start-reply-with',
    'reasoning-template',
    'prompt-post-processing',
    'function-calling-plain-text',
    'function-calling-plain-text-error-retry',
    'function-calling-plain-text-error-retry-max-attempts',
    'claude-enable-system-prompt-cache',
    'claude-extended-ttl',
    'claude-caching-at-depth',
    'gemini-enable-system-prompt-cache',
    'gemini-enable-history-cache',
    'gemini-cache-keep-recent-turns',
    'openrouter-providers',
    'openrouter-quantizations',
    'openrouter-allow-fallbacks',
    'openrouter-use-fallback',
    'openrouter-middleout',
    'custom-include-body',
    'custom-exclude-body',
    'custom-include-headers',
    'secret-id',
];

export const TC_COMMANDS = [
    'api',
    'preset',
    'api-url',
    'model',
    'sysprompt',
    'sysprompt-state',
    'instruct',
    'context',
    'instruct-state',
    'tokenizer',
    'stop-strings',
    'start-reply-with',
    'reasoning-template',
    'secret-id',
];

// Pure-data fields stored on embedding-mode profiles. These are NOT slash commands —
// embedding profiles are not "applied" globally; consumers look them up by id and
// hand them to the EmbeddingService. The list is used by normalize / FANCY_NAMES.
export const EMBED_COMMANDS = [
    'source',
    'model',
    'api-url',
    'proxy-password',
    'secret-id',
    // Per-provider knobs:
    'jina-late-chunking',
    'jina-dimensions',
    'jina-task',
    'ollama-keep',
    'siliconflow-endpoint',
    'workers-ai-account-id',
    'vertexai-region',
    'vertexai-auth-mode',
    'vertexai-express-project-id',
];

// Pure-data fields stored on rerank-mode profiles.
export const RERANK_COMMANDS = [
    'source',
    'model',
    'api-url',
    'proxy-password',
    'secret-id',
];

/**
 * Return the ordered command/field list owned by a connection profile mode.
 * @param {string} mode
 * @returns {string[]}
 */
export function getCommandsForMode(mode) {
    switch (mode) {
        case 'cc': return CC_COMMANDS;
        case 'tc': return TC_COMMANDS;
        case 'embed': return EMBED_COMMANDS;
        case 'rerank': return RERANK_COMMANDS;
        default: return TC_COMMANDS;
    }
}

/**
 * Resolve the canonical mode (`cc` | `tc` | `embed` | `rerank`) of a profile.
 * @param {any} profile
 * @param {{ connectApiMap?: Record<string, any>, mainApi?: string }} [context]
 * @returns {'cc'|'tc'|'embed'|'rerank'}
 */
export function resolveProfileMode(profile, { connectApiMap = {}, mainApi = '' } = {}) {
    const explicitMode = String(profile?.mode || '').trim().toLowerCase();
    if (explicitMode === 'cc' || explicitMode === 'tc' || explicitMode === 'embed' || explicitMode === 'rerank') {
        return explicitMode;
    }

    const apiAlias = String(profile?.api || '').trim().toLowerCase();
    const selectedApi = String(connectApiMap?.[apiAlias]?.selected || '').trim().toLowerCase();
    if (selectedApi === 'openai') {
        return 'cc';
    }
    if (selectedApi) {
        return 'tc';
    }

    return mainApi === 'openai' ? 'cc' : 'tc';
}

// Per-profile cc fields whose absence on legacy profiles must be backfilled to
// their empty defaults so switching profiles clears stale values left by the
// previous profile rather than skipping the command.
export const CC_LEGACY_BACKFILL_DEFAULTS = Object.freeze({
    'custom-models': '[]',
    'custom-include-body': '',
    'custom-exclude-body': '',
    'custom-include-headers': '',
});

/**
 * Normalize a persisted connection profile in place.
 * @param {any} profile
 * @param {{ connectApiMap?: Record<string, any>, mainApi?: string }} [context]
 * @returns {boolean} True if any field on `profile` was modified
 */
export function normalizeConnectionProfile(profile, context = {}) {
    if (!profile || typeof profile !== 'object') {
        return false;
    }

    let mutated = false;
    const nextMode = resolveProfileMode(profile, context);
    if (profile.mode !== nextMode) {
        profile.mode = nextMode;
        mutated = true;
    }

    const activeCommands = new Set(getCommandsForMode(nextMode));

    if (!Array.isArray(profile.exclude)) {
        if (profile.exclude !== undefined) {
            profile.exclude = [];
            mutated = true;
        }
    } else {
        const nextExclude = profile.exclude.filter(command => activeCommands.has(command));
        if (nextExclude.length !== profile.exclude.length) {
            profile.exclude = nextExclude;
            mutated = true;
        }
    }

    const excluded = new Set(Array.isArray(profile.exclude) ? profile.exclude : []);

    // Legacy cc profiles built before per-profile custom-models and additional
    // parameter tracking lack these keys. Without backfilling them (when not
    // explicitly excluded), applyConnectionProfile skips missing keys and
    // leaves the previous profile's values active in oai_settings.
    if (nextMode === 'cc') {
        for (const [field, defaultValue] of Object.entries(CC_LEGACY_BACKFILL_DEFAULTS)) {
            if (!excluded.has(field) && (profile[field] === undefined || profile[field] === null)) {
                profile[field] = defaultValue;
                mutated = true;
            }
        }
    }

    if (profile['stop-strings'] === '') {
        delete profile['stop-strings'];
        mutated = true;
    }

    if (Object.hasOwn(profile, 'regex-preset')) {
        delete profile['regex-preset'];
        mutated = true;
    }

    // Strip fields belonging to other modes. Use the union of all foreign-mode fields.
    const allModes = ['cc', 'tc', 'embed', 'rerank'];
    const foreignFields = new Set();
    for (const m of allModes) {
        if (m === nextMode) continue;
        for (const f of getCommandsForMode(m)) {
            if (!activeCommands.has(f)) foreignFields.add(f);
        }
    }

    for (const field of foreignFields) {
        if (Object.hasOwn(profile, field)) {
            delete profile[field];
            mutated = true;
        }
    }

    return mutated;
}

/**
 * Decide whether a slash-command field on `profile` should execute during
 * profile application, and with what argument / force flag.
 * @param {any} profile
 * @param {string} command
 * @returns {{ skip: true } | { skip: false, argument: any, forceEmpty: boolean }}
 */
export function resolveProfileCommandExecution(profile, command) {
    if (Array.isArray(profile?.exclude) && profile.exclude.includes(command)) {
        return { skip: true };
    }
    const argument = profile?.[command];
    const allowEmpty = ALLOW_EMPTY.includes(command);
    if (!argument && !(allowEmpty && argument === '')) {
        return { skip: true };
    }
    return {
        skip: false,
        argument,
        forceEmpty: allowEmpty,
    };
}
