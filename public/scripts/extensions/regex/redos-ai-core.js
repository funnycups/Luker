/**
 * Core non-UI logic for slow-regex AI diagnosis: sample collection, prompt
 * construction, JSON response parsing, LLM dispatch, scope resolution, and
 * persistence with optional disabled backup script creation.
 */
import { chat, saveSettings as saveSettingsNow } from '../../../script.js';
import * as extensionsModule from '../../extensions.js';
import { t, getCurrentLocale } from '../../i18n.js';
import { accountStorage } from '../../util/AccountStorage.js';
import { uuidv4 } from '../../utils.js';
import { ConnectionManagerRequestService } from '../shared.js';
import {
    SCRIPT_TYPES,
    SCRIPT_TYPE_UNKNOWN,
    captureRegexTarget,
    getRuntimeRegexScripts,
    getScriptsByType,
    saveScriptsByType,
    updateScopedRegexScripts,
} from './engine.js';
import { REGEX_HARD_THRESHOLD_MS, resetRegexScriptState } from './redos-reporter.js';
import {
    AI_FIX_PROFILE_STORAGE_KEY,
    AI_FIX_DEFAULT_MAX_TOKENS,
    REGRESSION_CHAT_WINDOW,
    PROMPT_EXTRA_CHAT_WINDOW,
    EDITOR_PROMPT_CHAT_WINDOW,
    cloneRegexScriptData,
    buildBackupScriptName,
    collectRegressionSamples as collectRegressionSamplesCore,
    selectPromptSamples,
    parseAiFixResponse,
    buildRetryFeedback,
    extractErrorMessage,
    requestAiDiagnosis as requestAiDiagnosisCore,
    locateRegexScriptById as locateRegexScriptByIdCore,
    applyRegexScriptPatch as applyRegexScriptPatchCore,
} from './redos-ai-fixer-core.js';

export {
    AI_FIX_PROFILE_STORAGE_KEY,
    AI_FIX_DEFAULT_MAX_TOKENS,
    REGRESSION_CHAT_WINDOW,
    PROMPT_EXTRA_CHAT_WINDOW,
    EDITOR_PROMPT_CHAT_WINDOW,
    cloneRegexScriptData,
    buildBackupScriptName,
    selectPromptSamples,
    parseAiFixResponse,
    buildRetryFeedback,
    extractErrorMessage,
};

/**
 * Reads the last selected connection profile ID from accountStorage.
 * @returns {string}
 */
export function getSavedAiFixProfileId() {
    if (!accountStorage || typeof accountStorage.getItem !== 'function') {
        return '';
    }
    return String(accountStorage.getItem(AI_FIX_PROFILE_STORAGE_KEY) || '').trim();
}

/**
 * Persists the last selected connection profile ID in accountStorage.
 * @param {string} profileId Profile ID (empty string means Current Main API)
 */
export function saveAiFixProfileId(profileId) {
    if (!accountStorage || typeof accountStorage.setItem !== 'function') {
        return;
    }
    accountStorage.setItem(AI_FIX_PROFILE_STORAGE_KEY, String(profileId || '').trim());
}

/**
 * Collects full, untruncated regression samples from the trigger text and
 * recent chat messages (deduplicated by exact text).
 * @param {{
 *   triggerSample?: string,
 *   chatMessages?: Array<{ mes?: string }>,
 *   includeChatSamples?: boolean,
 *   chatWindow?: number,
 * }} [params]
 * @returns {Array<{ label: string, text: string, isTrigger: boolean }>}
 */
export function collectRegressionSamples({
    triggerSample = '',
    chatMessages = undefined,
    includeChatSamples = true,
    chatWindow = REGRESSION_CHAT_WINDOW,
} = {}) {
    return collectRegressionSamplesCore({
        triggerSample,
        chatMessages: Array.isArray(chatMessages) ? chatMessages : (Array.isArray(chat) ? chat : []),
        includeChatSamples,
        chatWindow,
        labels: {
            triggerSample: t`Trigger sample`,
            chatMessage: (index) => t`Chat #${index}`,
        },
    });
}

/**
 * Formats a localized scope badge label for a regex script.
 * @param {number} scriptType Scope enum
 * @param {boolean} [readOnly=false] Whether this is a read-only runtime script
 * @param {string} [runtimeOwner=''] Runtime provider identifier
 * @returns {string}
 */
export function formatScopeLabel(scriptType, readOnly = false, runtimeOwner = '') {
    if (readOnly || scriptType === SCRIPT_TYPE_UNKNOWN) {
        return runtimeOwner ? t`Plugin (${runtimeOwner})` : t`Plugin (Read-only)`;
    }
    switch (scriptType) {
        case SCRIPT_TYPES.GLOBAL:
            return t`Global`;
        case SCRIPT_TYPES.SCOPED:
            return t`Scoped`;
        case SCRIPT_TYPES.PRESET:
            return t`Preset`;
        default:
            return t`Unknown`;
    }
}

/**
 * Builds the system + user diagnosis messages for the LLM.
 * @param {{
 *   script: object,
 *   scopeLabel: string,
 *   syntaxError?: string | null,
 *   stats?: { peakMs?: number, hits?: number, totalMs?: number } | null,
 *   promptSamples?: Array<{ label: string, text: string }>,
 *   retryFeedback?: string | null,
 *   locale?: string,
 * }} params
 * @returns {Array<{ role: 'system' | 'user', content: string }>}
 */
export function buildDiagnosisMessages({
    script,
    scopeLabel,
    syntaxError = null,
    stats = null,
    promptSamples = [],
    retryFeedback = null,
    locale = undefined,
}) {
    const activeLocale = String(locale || (typeof getCurrentLocale === 'function' ? getCurrentLocale() : '') || 'en').toLowerCase();
    const languageDirective = activeLocale.startsWith('zh-tw') || activeLocale.startsWith('zh-hk')
        ? 'Write "diagnosis" and "notes" in Traditional Chinese (繁體中文).'
        : activeLocale.startsWith('zh')
            ? 'Write "diagnosis" and "notes" in concise Simplified Chinese (简体中文).'
            : 'Write "diagnosis" and "notes" in concise English.';

    const systemContent = [
        'You diagnose and rewrite slow or catastrophic-backtracking JavaScript RegExp scripts for Luker.',
        'Return ONLY one valid JSON object with exact schema: {"diagnosis": string, "findRegex": string, "replaceString": string, "notes": string[]}. Do not include markdown prose outside JSON.',
        'Rules:',
        '- "diagnosis": concise explanation of the root cause and how the replacement avoids backtracking.',
        '- "findRegex": single-line JS regex literal "/pattern/flags" that compiles with `new RegExp(source, flags)`. Never include raw line breaks (use \\n) or leading/trailing whitespace. Allowed flags are ONLY unique combinations of g, i, m, s, u (do NOT use d, v, y, or duplicate flags). Preserve matching semantics and capture groups while keeping execution linear-time.',
        '- "replaceString": preserve verbatim unless capture group indices or names intentionally changed; keep {{match}}, $1, $2, $<name>, and trimStrings compatible.',
        '- "notes": concise bullet strings summarizing key changes and edge cases.',
        languageDirective,
    ].join('\n');

    const scriptSummary = {
        scriptName: String(script?.scriptName || ''),
        scope: scopeLabel,
        findRegex: String(script?.findRegex || ''),
        replaceString: String(script?.replaceString || ''),
        trimStrings: Array.isArray(script?.trimStrings) ? script.trimStrings : [],
        placement: Array.isArray(script?.placement) ? script.placement : [],
        markdownOnly: Boolean(script?.markdownOnly),
        promptOnly: Boolean(script?.promptOnly),
        substituteRegex: Number(script?.substituteRegex ?? 0),
        minDepth: script?.minDepth ?? null,
        maxDepth: script?.maxDepth ?? null,
    };

    const sections = [
        '### Target Regex Script',
        JSON.stringify(scriptSummary, null, 2),
    ];

    if (syntaxError) {
        sections.push(
            '### Current Pattern Compilation Error',
            String(syntaxError),
        );
    }

    if (stats && (Number(stats.peakMs) > 0 || Number(stats.hits) > 0)) {
        sections.push(
            '### Observed Runtime Metrics',
            `Peak single execution: ${Math.round(Number(stats.peakMs) || 0)}ms | Hits: ${Number(stats.hits) || 0} | Total: ${Math.round(Number(stats.totalMs) || 0)}ms (auto-pause threshold: ${REGEX_HARD_THRESHOLD_MS}ms)`,
        );
    }

    if (promptSamples.length > 0) {
        sections.push(
            '### Input Samples',
            promptSamples.map((sample, idx) => `--- Sample ${idx + 1} (${sample.label}) ---\n${sample.text}`).join('\n\n'),
        );
    }

    if (retryFeedback) {
        sections.push(
            '### Previous Candidate Verification Feedback — Fix Required',
            retryFeedback,
            'Return a corrected JSON object that resolves every issue above while preserving the intended replacement semantics.',
        );
    }

    return [
        { role: 'system', content: systemContent },
        { role: 'user', content: sections.join('\n\n') },
    ];
}

/**
 * Lists supported Connection Manager profiles along with any load error so the
 * UI can distinguish "no profiles configured" from "connection manager unavailable".
 * @returns {{ profiles: Array<{ id: string, name: string, api?: string, model?: string }>, error: string | null }}
 */
export function getAvailableConnectionProfiles() {
    try {
        const profiles = ConnectionManagerRequestService.getSupportedProfiles();
        return {
            profiles: Array.isArray(profiles) ? profiles : [],
            error: null,
        };
    } catch (error) {
        return {
            profiles: [],
            error: extractErrorMessage(error),
        };
    }
}

/**
 * Sends a regex diagnosis request via either the explicitly selected Connection
 * Profile or the auxiliary task AI resolved through `context.resolveTaskAi({ role: 'auxiliary' })`
 * and `context.generateTask`, propagating `AbortSignal` end-to-end.
 */
export async function requestAiDiagnosis({
    profileId,
    messages,
    signal = null,
    maxTokens = AI_FIX_DEFAULT_MAX_TOKENS,
    context = null,
    deps = {},
}) {
    return requestAiDiagnosisCore({
        profileId,
        messages,
        signal,
        maxTokens,
        context,
        deps: {
            sendRequestFn: deps.sendRequestFn ?? ((...args) => ConnectionManagerRequestService.sendRequest(...args)),
            getContextFn: deps.getContextFn ?? (() => (typeof extensionsModule.getContext === 'function' ? extensionsModule.getContext() : null)),
        },
    });
}

/**
 * Locates a regex script across persistent scopes and read-only runtime providers.
 */
export function locateRegexScriptById(scriptId, deps = {}) {
    return locateRegexScriptByIdCore(scriptId, {
        scriptTypes: SCRIPT_TYPES,
        unknownScriptType: SCRIPT_TYPE_UNKNOWN,
        getScriptsByTypeFn: deps.getScriptsByTypeFn || getScriptsByType,
        captureRegexTargetFn: deps.captureRegexTargetFn || captureRegexTarget,
        getRuntimeRegexScriptsFn: deps.getRuntimeRegexScriptsFn || getRuntimeRegexScripts,
    });
}

/**
 * Persists a fixed regex pattern in its owning scope (GLOBAL / SCOPED / PRESET).
 * Optionally inserts a disabled backup copy right next to the updated script in
 * the same atomic write, clears `allowSlow`, and resets session pause state.
 */
export async function applyRegexScriptPatch({
    scriptId,
    scriptType,
    target = null,
    findRegex,
    replaceString,
    clearAllowSlow = true,
    createDisabledBackup = true,
    deps = {},
}) {
    return applyRegexScriptPatchCore({
        scriptId,
        scriptType,
        target,
        findRegex,
        replaceString,
        clearAllowSlow,
        createDisabledBackup,
        deps: {
            scriptTypes: SCRIPT_TYPES,
            captureRegexTargetFn: deps.captureRegexTargetFn || captureRegexTarget,
            getScriptsByTypeFn: deps.getScriptsByTypeFn || getScriptsByType,
            saveScriptsByTypeFn: deps.saveScriptsByTypeFn || saveScriptsByType,
            updateScopedRegexScriptsFn: deps.updateScopedRegexScriptsFn || updateScopedRegexScripts,
            resetRegexScriptStateFn: deps.resetRegexScriptStateFn || resetRegexScriptState,
            createIdFn: deps.createIdFn || uuidv4,
            persistGlobal: typeof deps.persistGlobal === 'function'
                ? deps.persistGlobal
                : (typeof saveSettingsNow === 'function' ? () => saveSettingsNow() : null),
            onAfterWrite: deps.onAfterWrite,
        },
    });
}
