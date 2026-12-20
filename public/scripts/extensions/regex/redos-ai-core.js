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

/** Storage key in accountStorage for remembering the last chosen connection profile. */
export const AI_FIX_PROFILE_STORAGE_KEY = 'regex_ai_fixer_profile_id_v1';
/** Default response token budget for diagnosis (leaves room for reasoning blocks + JSON). */
export const AI_FIX_DEFAULT_MAX_TOKENS = 8192;
/** Structural sampling window: number of recent chat messages inspected for regression comparison. */
export const REGRESSION_CHAT_WINDOW = 8;
/** Structural sampling window: extra chat messages sent to the model alongside a trigger sample. */
export const PROMPT_EXTRA_CHAT_WINDOW = 2;
/** Structural sampling window: chat messages sent to the model during proactive editor optimization. */
export const EDITOR_PROMPT_CHAT_WINDOW = 3;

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
 * Safely clones a regex script's data fields without choking on non-cloneable
 * properties that third-party runtime regex providers may attach.
 * @param {object} script Regex script object
 * @returns {object}
 */
export function cloneRegexScriptData(script) {
    if (!script || typeof script !== 'object') {
        return {};
    }
    try {
        return structuredClone(script);
    } catch {
        return {
            id: typeof script.id === 'string' ? script.id : '',
            scriptName: typeof script.scriptName === 'string' ? script.scriptName : '',
            findRegex: typeof script.findRegex === 'string' ? script.findRegex : '',
            replaceString: typeof script.replaceString === 'string' ? script.replaceString : '',
            trimStrings: Array.isArray(script.trimStrings) ? script.trimStrings.map(item => String(item ?? '')) : [],
            placement: Array.isArray(script.placement) ? script.placement.map(Number).filter(n => !Number.isNaN(n)) : [],
            disabled: Boolean(script.disabled),
            markdownOnly: Boolean(script.markdownOnly),
            promptOnly: Boolean(script.promptOnly),
            ...(Array.isArray(script.pluginLanes) ? { pluginLanes: [...script.pluginLanes] } : {}),
            ...(typeof script.pluginOnly === 'boolean' ? { pluginOnly: script.pluginOnly } : {}),
            runOnEdit: Boolean(script.runOnEdit),
            substituteRegex: Number(script.substituteRegex ?? 0),
            minDepth: script.minDepth ?? null,
            maxDepth: script.maxDepth ?? null,
            ...(script.allowSlow ? { allowSlow: true } : {}),
            ...(script.__runtime_owner ? { __runtime_owner: String(script.__runtime_owner) } : {}),
        };
    }
}

/**
 * Builds a clean, non-stacking disabled backup script name (e.g. "My Rule (Backup)",
 * or "My Rule (Backup 2)" when a backup already exists in the same scope).
 * @param {string} originalName Original script name
 * @param {string[]} [existingNames=[]] Existing script names in the same scope
 * @returns {string}
 */
export function buildBackupScriptName(originalName, existingNames = []) {
    const cleaned = String(originalName || '').trim().replace(/\s*\(Backup(?:\s+\d+)?\)$/i, '').trim() || 'Regex';
    const existingSet = new Set(existingNames.map(name => String(name || '').trim()));
    const firstCandidate = `${cleaned} (Backup)`;
    if (!existingSet.has(firstCandidate)) {
        return firstCandidate;
    }
    let suffix = 2;
    while (existingSet.has(`${cleaned} (Backup ${suffix})`)) {
        suffix += 1;
    }
    return `${cleaned} (Backup ${suffix})`;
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
    /** @type {Array<{ label: string, text: string, isTrigger: boolean }>} */
    const samples = [];
    const seen = new Set();

    const pushSample = (label, rawText, isTrigger) => {
        if (typeof rawText !== 'string' || !rawText.trim()) {
            return;
        }
        if (seen.has(rawText)) {
            return;
        }
        seen.add(rawText);
        samples.push({ label, text: rawText, isTrigger });
    };

    if (triggerSample) {
        pushSample(t`Trigger sample`, triggerSample, true);
    }

    if (includeChatSamples) {
        const sourceChat = Array.isArray(chatMessages) ? chatMessages : (Array.isArray(chat) ? chat : []);
        let addedChat = 0;
        for (let i = sourceChat.length - 1; i >= 0 && addedChat < chatWindow; i--) {
            const msg = sourceChat[i];
            if (!msg || typeof msg.mes !== 'string' || !msg.mes.trim()) {
                continue;
            }
            const beforeCount = samples.length;
            pushSample(t`Chat #${i}`, msg.mes, false);
            if (samples.length > beforeCount) {
                addedChat += 1;
            }
        }
    }

    return samples;
}

/**
 * Selects representative full-text samples for the LLM prompt without silently
 * truncating content or injecting synthetic truncation markers.
 * @param {Array<{ label: string, text: string, isTrigger: boolean }>} regressionSamples
 * @returns {Array<{ label: string, text: string }>}
 */
export function selectPromptSamples(regressionSamples) {
    if (!Array.isArray(regressionSamples) || regressionSamples.length === 0) {
        return [];
    }
    const trigger = regressionSamples.find(item => item.isTrigger);
    const others = regressionSamples.filter(item => !item.isTrigger);
    if (trigger) {
        return [trigger, ...others.slice(0, PROMPT_EXTRA_CHAT_WINDOW)].map(({ label, text }) => ({ label, text }));
    }
    return [...others]
        .sort((a, b) => b.text.length - a.text.length)
        .slice(0, EDITOR_PROMPT_CHAT_WINDOW)
        .map(({ label, text }) => ({ label, text }));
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
 * Creates a coded error so UI layers can localize known failure reasons.
 * @param {string} code Structured error code
 * @param {string} message Developer-readable message
 * @returns {Error & { code: string }}
 */
function createCodedError(code, message) {
    const err = /** @type {Error & { code: string }} */ (new Error(message));
    err.code = code;
    return err;
}

/**
 * Strips reasoning tags / fenced code blocks and extracts the JSON response.
 * Preserves all returned notes without silent truncation.
 * @param {string} rawText Raw LLM output
 * @param {string} [fallbackReplaceString=''] Original replaceString if omitted
 * @returns {{ diagnosis: string, findRegex: string, replaceString: string, notes: string[] }}
 */
export function parseAiFixResponse(rawText, fallbackReplaceString = '') {
    if (typeof rawText !== 'string' || !rawText.trim()) {
        throw createCodedError('empty_response', 'AI returned an empty response.');
    }

    const cleaned = rawText
        .replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, '')
        .trim();

    const fencedMatches = [...cleaned.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
    /** @type {string[]} */
    const candidates = [];
    for (const match of fencedMatches) {
        if (match[1]?.trim()) {
            candidates.push(match[1].trim());
        }
    }
    candidates.push(cleaned);

    let parsed = null;
    for (const candidate of candidates) {
        parsed = tryParseJsonObject(candidate);
        if (parsed) {
            break;
        }
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw createCodedError('invalid_json', 'Could not parse a valid JSON object from AI response.');
    }

    const findRegex = typeof parsed.findRegex === 'string' ? parsed.findRegex.trim() : '';
    if (!findRegex) {
        throw createCodedError('missing_find_regex', 'AI response is missing a non-empty "findRegex" field.');
    }

    const diagnosis = typeof parsed.diagnosis === 'string' ? parsed.diagnosis.trim() : '';
    const replaceString = typeof parsed.replaceString === 'string'
        ? parsed.replaceString
        : String(fallbackReplaceString ?? '');
    const notes = Array.isArray(parsed.notes)
        ? parsed.notes.map(item => String(item ?? '').trim()).filter(Boolean)
        : (typeof parsed.notes === 'string' && parsed.notes.trim() ? [parsed.notes.trim()] : []);

    return {
        diagnosis,
        findRegex,
        replaceString,
        notes,
    };
}

/**
 * Attempts JSON.parse or extracts the first balanced JSON object from prose.
 * @param {string} text Candidate text
 * @returns {Record<string, any> | null}
 */
function tryParseJsonObject(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) {
        return null;
    }
    try {
        const direct = JSON.parse(trimmed);
        if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
            return direct;
        }
    } catch {
        // Fall through to balanced-brace extraction
    }

    let start = -1;
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === '{') {
            if (depth === 0) {
                start = i;
            }
            depth += 1;
        } else if (ch === '}') {
            if (depth > 0) {
                depth -= 1;
                if (depth === 0 && start !== -1) {
                    const slice = trimmed.slice(start, i + 1);
                    try {
                        const obj = JSON.parse(slice);
                        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                            return obj;
                        }
                    } catch {
                        // Invalid block; keep scanning for a valid JSON object
                    }
                    start = -1;
                }
            }
        }
    }

    return null;
}

/**
 * Builds concrete retry feedback without silently truncating sample evidence.
 * @param {{ failKind?: string | null, failReason?: string | null, candidatePeakMs?: number, diffSamples?: Array<{ label: string, input: string, oldOutput: string, newOutput: string }> }} failure
 * @param {{ findRegex: string, replaceString: string }} failedCandidate
 * @returns {string}
 */
export function buildRetryFeedback(failure, failedCandidate) {
    const lines = [
        `Previous findRegex: ${failedCandidate.findRegex}`,
        `Failure kind: ${failure.failKind || 'verification_failed'}`,
        `Reason: ${failure.failReason || 'Unknown failure'}`,
    ];
    if (Number.isFinite(failure.candidatePeakMs) && failure.candidatePeakMs > 0) {
        lines.push(`Measured candidate peak latency: ${Math.round(failure.candidatePeakMs)}ms`);
    }
    if (Array.isArray(failure.diffSamples) && failure.diffSamples.length > 0) {
        const firstDiff = failure.diffSamples[0];
        lines.push(
            `Affected sample (${firstDiff.label}):`,
            `Input:\n${firstDiff.input}`,
            `Expected (original output):\n${firstDiff.oldOutput}`,
            `Actual (candidate output):\n${firstDiff.newOutput}`,
        );
    }
    return lines.join('\n');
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
 * Extracts an actionable error message, unwrapping `error.cause` when present.
 * @param {unknown} error Error value
 * @returns {string}
 */
export function extractErrorMessage(error) {
    if (!error) {
        return 'Unknown error';
    }
    if (typeof error === 'string') {
        return error;
    }
    if (typeof error === 'object') {
        const errObj = /** @type {{ message?: unknown, cause?: unknown }} */ (error);
        const cause = errObj.cause;
        if (cause) {
            if (typeof cause === 'string' && cause.trim()) {
                return cause.trim();
            }
            if (typeof cause === 'object') {
                const causeMsg = /** @type {{ message?: unknown }} */ (cause).message;
                if (typeof causeMsg === 'string' && causeMsg.trim()) {
                    return causeMsg.trim();
                }
            }
        }
        if (typeof errObj.message === 'string' && errObj.message.trim()) {
            return errObj.message.trim();
        }
    }
    return String(error);
}

/**
 * Escapes `{{` macro openers before passing text to `generateRaw` so
 * `createRawPrompt -> substituteParams` does not expand macros inside regex
 * sources or samples, while the sink-stage `unescapeMacroBraces` restores them.
 * @param {string} text Raw text
 * @returns {string}
 */
export function escapeMacrosForGenerateRaw(text) {
    return String(text ?? '').replace(/\{(?=\{)/g, '\\{');
}

/**
 * Sends a regex diagnosis request via either the explicitly selected Connection
 * Profile or the auxiliary task AI resolved through `context.resolveTaskAi({ role: 'auxiliary' })`
 * and `context.generateTask`, propagating `AbortSignal` end-to-end.
 * @param {{
 *   profileId: string,
 *   messages: Array<{ role: 'system' | 'user', content: string }>,
 *   signal?: AbortSignal | null,
 *   maxTokens?: number,
 *   context?: { resolveTaskAi?: Function, generateTask?: Function } | null,
 * }} params
 * @returns {Promise<string>}
 */
export async function requestAiDiagnosis({
    profileId,
    messages,
    signal = null,
    maxTokens = AI_FIX_DEFAULT_MAX_TOKENS,
    context = null,
}) {
    if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
    }

    const trimmedProfileId = String(profileId || '').trim();
    if (trimmedProfileId) {
        const response = await ConnectionManagerRequestService.sendRequest(
            trimmedProfileId,
            messages,
            maxTokens,
            {
                stream: false,
                extractData: true,
                includePreset: false,
                includeInstruct: true,
                signal: signal || undefined,
            },
            { temperature: 0.2 },
        );
        if (typeof response === 'string') {
            return response;
        }
        const extracted = /** @type {{ content?: string, text?: string }} */ (response || {});
        return String(extracted.content || extracted.text || '');
    }

    const activeContext = context
        ?? (typeof extensionsModule.getContext === 'function' ? extensionsModule.getContext() : null)
        ?? globalThis.Luker?.getContext?.()
        ?? null;
    if (typeof activeContext?.resolveTaskAi !== 'function' || typeof activeContext?.generateTask !== 'function') {
        throw new Error('Auxiliary task AI context (resolveTaskAi / generateTask) is unavailable.');
    }

    const resolvedAi = activeContext.resolveTaskAi({ role: 'auxiliary' });
    const apiPresetName = String(resolvedAi?.apiPresetName || '').trim();
    const llmPresetName = String(resolvedAi?.llmPresetName ?? '').trim();

    let taskResult;
    try {
        taskResult = await activeContext.generateTask({
            taskMessages: messages,
            includeCharacterCard: false,
            worldInfoSource: 'none',
            substituteMacros: false,
            apiPresetName,
            llmPresetName,
            abortSignal: signal || undefined,
        });
    } catch (error) {
        if (
            signal?.aborted
            || error?.code === 'aborted'
            || error?.name === 'AbortError'
            || error?.cause?.name === 'AbortError'
        ) {
            throw new DOMException('Aborted', 'AbortError');
        }
        throw error;
    }

    if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
    }
    if (typeof taskResult === 'string') {
        return taskResult;
    }
    return String(taskResult?.assistantText ?? taskResult?.content ?? taskResult?.text ?? '');
}

/**
 * Locates a regex script across persistent scopes and read-only runtime providers.
 * @param {string} scriptId Script ID
 * @param {{
 *   getScriptsByTypeFn?: Function,
 *   captureRegexTargetFn?: Function,
 *   getRuntimeRegexScriptsFn?: Function,
 * }} [deps]
 * @returns {{ script: object, scriptType: number, target: any, readOnly: boolean, runtimeOwner: string } | null}
 */
export function locateRegexScriptById(scriptId, deps = {}) {
    const id = String(scriptId || '').trim();
    if (!id) {
        return null;
    }
    const getByType = deps.getScriptsByTypeFn || getScriptsByType;
    const captureTarget = deps.captureRegexTargetFn || captureRegexTarget;
    const getRuntime = deps.getRuntimeRegexScriptsFn || getRuntimeRegexScripts;

    for (const scriptType of [SCRIPT_TYPES.GLOBAL, SCRIPT_TYPES.SCOPED, SCRIPT_TYPES.PRESET]) {
        const target = captureTarget(scriptType);
        const list = getByType(scriptType, { target });
        if (!Array.isArray(list)) {
            continue;
        }
        const found = list.find(item => item && item.id === id);
        if (found) {
            return {
                script: cloneRegexScriptData(found),
                scriptType,
                target,
                readOnly: false,
                runtimeOwner: '',
            };
        }
    }

    const runtimeList = getRuntime();
    if (Array.isArray(runtimeList)) {
        const runtimeFound = runtimeList.find(item => item && item.id === id);
        if (runtimeFound) {
            return {
                script: cloneRegexScriptData(runtimeFound),
                scriptType: SCRIPT_TYPE_UNKNOWN,
                target: null,
                readOnly: true,
                runtimeOwner: String(runtimeFound.__runtime_owner || ''),
            };
        }
    }

    return null;
}

/**
 * Persists a fixed regex pattern in its owning scope (GLOBAL / SCOPED / PRESET).
 * Optionally inserts a disabled backup copy right next to the updated script in
 * the same atomic write, clears `allowSlow`, and resets session pause state.
 * @param {{
 *   scriptId: string,
 *   scriptType: number,
 *   target?: any,
 *   findRegex: string,
 *   replaceString: string,
 *   clearAllowSlow?: boolean,
 *   createDisabledBackup?: boolean,
 *   deps?: {
 *     captureRegexTargetFn?: Function,
 *     getScriptsByTypeFn?: Function,
 *     saveScriptsByTypeFn?: Function,
 *     updateScopedRegexScriptsFn?: Function,
 *     resetRegexScriptStateFn?: Function,
 *     createIdFn?: () => string,
 *     persistGlobal?: (() => Promise<{ ok?: boolean, status?: string, error?: string }>) | null,
 *     onAfterWrite?: (info: { updatedScript: object, backupScript: object | null }) => Promise<void> | void,
 *   },
 * }} params
 * @returns {Promise<{ ok: boolean, backupScript: object | null, updatedScript: object }>}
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
    const id = String(scriptId || '').trim();
    if (!id) {
        throw new Error('Missing regex script id.');
    }
    if (scriptType !== SCRIPT_TYPES.GLOBAL && scriptType !== SCRIPT_TYPES.SCOPED && scriptType !== SCRIPT_TYPES.PRESET) {
        throw new Error('Read-only or unknown script scope cannot be persisted.');
    }

    const captureTarget = deps.captureRegexTargetFn || captureRegexTarget;
    const getByType = deps.getScriptsByTypeFn || getScriptsByType;
    const saveByType = deps.saveScriptsByTypeFn || saveScriptsByType;
    const updateScoped = deps.updateScopedRegexScriptsFn || updateScopedRegexScripts;
    const resetState = deps.resetRegexScriptStateFn || resetRegexScriptState;
    const createId = deps.createIdFn || uuidv4;
    const persistGlobal = typeof deps.persistGlobal === 'function'
        ? deps.persistGlobal
        : (typeof saveSettingsNow === 'function' ? () => saveSettingsNow() : null);

    const effectiveTarget = target || captureTarget(scriptType);
    let updatedScript = null;
    let backupScript = null;

    const patchList = (list) => {
        const index = list.findIndex(item => item && item.id === id);
        if (index === -1) {
            return null;
        }
        const current = list[index];
        const nextList = list.map(item => cloneRegexScriptData(item));
        const nextScript = nextList[index];
        const nextFind = String(findRegex);
        const nextReplace = String(replaceString ?? '');
        const hasPatternChanged = String(current.findRegex ?? '') !== nextFind
            || String(current.replaceString ?? '') !== nextReplace;

        let createdBackup = null;
        if (createDisabledBackup && hasPatternChanged) {
            const existingNames = nextList.map(item => String(item?.scriptName || ''));
            createdBackup = {
                ...cloneRegexScriptData(current),
                id: createId(),
                scriptName: buildBackupScriptName(current.scriptName, existingNames),
                disabled: true,
            };
            if (Object.hasOwn(createdBackup, 'allowSlow')) {
                delete createdBackup.allowSlow;
            }
        }

        nextScript.findRegex = nextFind;
        nextScript.replaceString = nextReplace;
        if (clearAllowSlow && Object.hasOwn(nextScript, 'allowSlow')) {
            delete nextScript.allowSlow;
        }

        if (createdBackup) {
            nextList.splice(index + 1, 0, createdBackup);
        }

        updatedScript = cloneRegexScriptData(nextScript);
        backupScript = createdBackup ? cloneRegexScriptData(createdBackup) : null;
        return nextList;
    };

    if (scriptType === SCRIPT_TYPES.SCOPED) {
        const result = await updateScoped(currentScripts => patchList(currentScripts), effectiveTarget);
        if (!result?.changed || !updatedScript) {
            throw new Error('Target character-scoped regex script was not found.');
        }
    } else {
        const currentList = getByType(scriptType, { target: effectiveTarget });
        const nextList = patchList(Array.isArray(currentList) ? currentList : []);
        if (!nextList || !updatedScript) {
            throw new Error('Target regex script was not found.');
        }
        await saveByType(nextList, scriptType, {
            target: effectiveTarget,
            ...(scriptType === SCRIPT_TYPES.GLOBAL && persistGlobal ? { persistGlobal } : {}),
        });
    }

    resetState(id);

    if (typeof deps.onAfterWrite === 'function') {
        await deps.onAfterWrite({ updatedScript, backupScript });
    }

    return { ok: true, backupScript, updatedScript };
}
