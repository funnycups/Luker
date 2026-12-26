export const REGEX_PLACEMENTS = Object.freeze([
    'userInput',
    'aiOutput',
    'slashCommand',
    'worldInfo',
    'reasoning',
]);

const CHAT_FILE_PLACEMENTS = new Set(['userInput', 'aiOutput', 'slashCommand', 'reasoning']);
const CHAT_DISPLAY_PLACEMENTS = new Set(['userInput', 'aiOutput', 'slashCommand', 'reasoning']);
const MAIN_PROMPT_PLACEMENTS = new Set(['userInput', 'aiOutput', 'worldInfo', 'reasoning']);
const PLUGIN_REQUEST_PLACEMENTS = new Set(['userInput', 'aiOutput', 'worldInfo']);
const PLUGIN_REQUEST_INDIRECT_PLACEMENTS = new Set(['userInput', 'aiOutput', 'slashCommand']);

export const REGEX_SCOPE_PRESETS = Object.freeze([
    Object.freeze({
        id: 'strip_status_for_plugins',
        state: Object.freeze({
            placements: Object.freeze(['aiOutput']),
            pluginRequest: true,
            pluginReply: false,
            markdownOnly: false,
            promptOnly: true,
        }),
    }),
    Object.freeze({
        id: 'display_only',
        state: Object.freeze({
            placements: Object.freeze(['aiOutput']),
            pluginRequest: false,
            pluginReply: false,
            markdownOnly: true,
            promptOnly: false,
        }),
    }),
    Object.freeze({
        id: 'clean_chat_file',
        state: Object.freeze({
            placements: Object.freeze(['aiOutput']),
            pluginRequest: false,
            pluginReply: false,
            markdownOnly: false,
            promptOnly: false,
        }),
    }),
    Object.freeze({
        id: 'filter_plugin_reply',
        state: Object.freeze({
            placements: Object.freeze([]),
            pluginRequest: false,
            pluginReply: true,
            markdownOnly: false,
            promptOnly: false,
        }),
    }),
]);

function normalizePlacements(rawPlacements) {
    if (!Array.isArray(rawPlacements)) {
        return [];
    }
    const present = new Set(rawPlacements);
    return REGEX_PLACEMENTS.filter((placement) => present.has(placement));
}

function makeLane(mode, placements = []) {
    return { mode, placements };
}

/**
 * Evaluate which runtime pipelines a regex rule touches.
 * Mirrors `getRegexedString` in `public/scripts/extensions/regex/engine-core.js`
 * and production call sites across chat rendering, prompt assembly, and plugin lanes.
 *
 * @param {object} [state]
 * @param {string[]} [state.placements]
 * @param {boolean} [state.pluginRequest]
 * @param {boolean} [state.pluginReply]
 * @param {boolean} [state.markdownOnly]
 * @param {boolean} [state.promptOnly]
 * @returns {{
 *   lanes: {
 *     chatFile: { mode: 'direct' | 'inactive', placements: string[] },
 *     chatDisplay: { mode: 'direct' | 'indirect' | 'inactive', placements: string[] },
 *     mainPrompt: { mode: 'direct' | 'indirect' | 'inactive', placements: string[] },
 *     pluginRequest: { mode: 'direct' | 'indirect' | 'inactive', placements: string[] },
 *     pluginReply: { mode: 'direct' | 'inactive', placements: string[] },
 *   },
 *   warnings: string[],
 *   notes: string[],
 *   active: boolean,
 * }}
 */
export function evaluateRegexScope(state = {}) {
    const placements = normalizePlacements(state?.placements);
    const pluginRequest = Boolean(state?.pluginRequest);
    const pluginReply = Boolean(state?.pluginReply);
    const markdownOnly = Boolean(state?.markdownOnly);
    const promptOnly = Boolean(state?.promptOnly);

    const hasPlacements = placements.length > 0;
    const hasNonReplyScoped = markdownOnly || promptOnly || pluginRequest;
    const hasScopedTarget = hasNonReplyScoped || pluginReply;
    const isPluginReplyOnly = pluginReply && !hasNonReplyScoped;

    const hasSlashCommand = placements.includes('slashCommand');
    const hasWorldInfo = placements.includes('worldInfo');
    const hasReasoning = placements.includes('reasoning');

    const chatFilePlacements = hasScopedTarget
        ? []
        : placements.filter((p) => CHAT_FILE_PLACEMENTS.has(p));
    const chatFile = chatFilePlacements.length > 0
        ? makeLane('direct', chatFilePlacements)
        : makeLane('inactive');

    let chatDisplay;
    if (markdownOnly) {
        const directDisplay = placements.filter((p) => CHAT_DISPLAY_PLACEMENTS.has(p));
        chatDisplay = directDisplay.length > 0 ? makeLane('direct', directDisplay) : makeLane('inactive');
    } else if (chatFile.mode === 'direct') {
        const indirectDisplay = chatFile.placements.filter((p) => CHAT_DISPLAY_PLACEMENTS.has(p));
        chatDisplay = indirectDisplay.length > 0 ? makeLane('indirect', indirectDisplay) : makeLane('inactive');
    } else {
        chatDisplay = makeLane('inactive');
    }

    let mainPrompt;
    if (promptOnly) {
        const directPrompt = placements.filter((p) => MAIN_PROMPT_PLACEMENTS.has(p));
        mainPrompt = directPrompt.length > 0 ? makeLane('direct', directPrompt) : makeLane('inactive');
    } else if (chatFile.mode === 'direct') {
        mainPrompt = makeLane('indirect', [...chatFile.placements]);
    } else {
        mainPrompt = makeLane('inactive');
    }

    let pluginRequestLane;
    if (pluginRequest) {
        const directPluginReq = placements.filter((p) => PLUGIN_REQUEST_PLACEMENTS.has(p));
        pluginRequestLane = directPluginReq.length > 0
            ? makeLane('direct', directPluginReq)
            : makeLane('inactive');
    } else if (chatFile.mode === 'direct') {
        const indirectPluginReq = chatFile.placements.filter((p) => PLUGIN_REQUEST_INDIRECT_PLACEMENTS.has(p));
        pluginRequestLane = indirectPluginReq.length > 0
            ? makeLane('indirect', indirectPluginReq)
            : makeLane('inactive');
    } else {
        pluginRequestLane = makeLane('inactive');
    }

    const pluginReplyLane = pluginReply ? makeLane('direct', []) : makeLane('inactive');

    const lanes = {
        chatFile,
        chatDisplay,
        mainPrompt,
        pluginRequest: pluginRequestLane,
        pluginReply: pluginReplyLane,
    };

    const active = Object.values(lanes).some((lane) => lane.mode === 'direct');

    const warnings = [];
    if (!hasPlacements && !pluginReply) {
        if (pluginRequest) {
            warnings.push('plugin_request_needs_placement');
        } else {
            warnings.push('no_target');
        }
    } else if (!hasPlacements && pluginReply) {
        if (pluginRequest) {
            warnings.push('plugin_request_needs_placement');
        } else if (markdownOnly || promptOnly) {
            warnings.push('ephemerality_needs_placement');
        }
    }

    if (hasWorldInfo && !promptOnly && !pluginRequest) {
        warnings.push('world_info_needs_prompt_or_plugin_request');
    }

    if (hasSlashCommand && !markdownOnly && (promptOnly || pluginRequest)) {
        warnings.push('slash_command_not_in_prompt_or_plugin_request');
    }

    if (hasReasoning && pluginRequest && !markdownOnly && !promptOnly) {
        warnings.push('reasoning_not_in_plugin_request');
    }

    if (isPluginReplyOnly && hasPlacements) {
        warnings.push('plugin_reply_ignores_placements');
    }

    const notes = [];
    if (chatFile.mode === 'direct') {
        notes.push('permanent_chat_rewrite');
    }
    if (markdownOnly && promptOnly && chatDisplay.mode === 'direct' && mainPrompt.mode === 'direct') {
        notes.push('display_and_prompt_both_checked');
    }

    return {
        lanes,
        warnings,
        notes,
        active,
    };
}
