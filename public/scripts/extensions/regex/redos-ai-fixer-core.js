// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dependency-free core logic for slow-regex AI diagnosis, candidate/baseline
 * Worker orchestration, response parsing, script lookup/patching, and backup
 * script generation.
 *
 * Pure ES module with zero imports from `script.js`, `extensions.js`, `i18n.js`,
 * `AccountStorage.js`, or DOM globals so headless callers and unit tests can
 * exercise every invariant directly via explicit dependency injection.
 */

import {
    parseRegexLiteral,
    preprocessRegexScript,
    buildSandboxWorkerSource,
    createSandboxWorkerSession,
    runSingleSampleInWorker,
} from './sandbox-core.js';

export {
    parseRegexLiteral,
    preprocessRegexScript,
    buildSandboxWorkerSource,
    createSandboxWorkerSession,
    runSingleSampleInWorker,
};

/** Persistent regex scope enum matching `engine-core.js`. */
export const REGEX_SCRIPT_TYPES = Object.freeze({
    GLOBAL: 0,
    SCOPED: 1,
    PRESET: 2,
});

/** Unknown / read-only runtime script scope enum matching `engine-core.js`. */
export const REGEX_SCRIPT_TYPE_UNKNOWN = -1;

/** Hard execution threshold (ms) matching `redos-reporter.js`. */
export const REGEX_HARD_THRESHOLD_MS = 500;

/** Storage key in accountStorage for remembering the last chosen connection profile. */
export const AI_FIX_PROFILE_STORAGE_KEY = 'regex_ai_fixer_profile_id_v1';
/** Default response token budget for diagnosis (matches built-in plugin-only preset ceiling for reasoning models). */
export const AI_FIX_DEFAULT_MAX_TOKENS = 65535;
/** Structural sampling window: number of recent chat messages inspected for regression comparison. */
export const REGRESSION_CHAT_WINDOW = 8;
/** Structural sampling window: extra chat messages sent to the model alongside a trigger sample. */
export const PROMPT_EXTRA_CHAT_WINDOW = 2;
/** Structural sampling window: chat messages sent to the model during proactive editor optimization. */
export const EDITOR_PROMPT_CHAT_WINDOW = 3;

/**
 * Safely clones a regex script's data fields without choking on non-cloneable
 * properties that runtime regex providers may attach.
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
 *   labels?: {
 *     triggerSample?: string,
 *     chatMessage?: (index: number) => string,
 *   },
 * }} [params]
 * @returns {Array<{ label: string, text: string, isTrigger: boolean }>}
 */
export function collectRegressionSamples({
    triggerSample = '',
    chatMessages = [],
    includeChatSamples = true,
    chatWindow = REGRESSION_CHAT_WINDOW,
    labels = {},
} = {}) {
    /** @type {Array<{ label: string, text: string, isTrigger: boolean }>} */
    const samples = [];
    const seen = new Set();
    const triggerLabel = labels.triggerSample ?? 'Trigger sample';
    const chatLabel = typeof labels.chatMessage === 'function'
        ? labels.chatMessage
        : (index => `Chat #${index}`);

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
        pushSample(triggerLabel, triggerSample, true);
    }

    if (includeChatSamples) {
        const sourceChat = Array.isArray(chatMessages) ? chatMessages : [];
        let addedChat = 0;
        for (let i = sourceChat.length - 1; i >= 0 && addedChat < chatWindow; i--) {
            const msg = sourceChat[i];
            if (!msg || typeof msg.mes !== 'string' || !msg.mes.trim()) {
                continue;
            }
            const beforeCount = samples.length;
            pushSample(chatLabel(i), msg.mes, false);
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
 * Sends a regex diagnosis request via either the explicitly selected Connection
 * Profile or the auxiliary task AI resolved through `context.resolveTaskAi({ role: 'auxiliary' })`
 * and `context.generateTask`, propagating `AbortSignal` end-to-end.
 * @param {{
 *   profileId: string,
 *   messages: Array<{ role: 'system' | 'user', content: string }>,
 *   signal?: AbortSignal | null,
 *   maxTokens?: number,
 *   context?: { resolveTaskAi?: Function, generateTask?: Function } | null,
 *   deps?: {
 *     sendRequestFn?: Function,
 *     getContextFn?: () => ({ resolveTaskAi?: Function, generateTask?: Function } | null),
 *   },
 * }} params
 * @returns {Promise<string>}
 */
export async function requestAiDiagnosis({
    profileId,
    messages,
    signal = null,
    maxTokens = AI_FIX_DEFAULT_MAX_TOKENS,
    context = null,
    deps = {},
}) {
    if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
    }

    const trimmedProfileId = String(profileId || '').trim();
    if (trimmedProfileId) {
        if (typeof deps.sendRequestFn !== 'function') {
            throw new Error('Connection profile request transport (sendRequestFn) is unavailable.');
        }
        const response = await deps.sendRequestFn(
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
        ?? (typeof deps.getContextFn === 'function' ? deps.getContextFn() : null)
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
 *   scriptTypes?: { GLOBAL: number, SCOPED: number, PRESET: number },
 *   unknownScriptType?: number,
 * }} [deps]
 * @returns {{ script: object, scriptType: number, target: any, readOnly: boolean, runtimeOwner: string } | null}
 */
export function locateRegexScriptById(scriptId, deps = {}) {
    const id = String(scriptId || '').trim();
    if (!id) {
        return null;
    }
    const types = deps.scriptTypes || REGEX_SCRIPT_TYPES;
    const unknownType = deps.unknownScriptType ?? REGEX_SCRIPT_TYPE_UNKNOWN;
    const getByType = deps.getScriptsByTypeFn;
    const captureTarget = deps.captureRegexTargetFn;
    const getRuntime = deps.getRuntimeRegexScriptsFn;

    if (typeof getByType === 'function' && typeof captureTarget === 'function') {
        for (const scriptType of [types.GLOBAL, types.SCOPED, types.PRESET]) {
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
    }

    if (typeof getRuntime === 'function') {
        const runtimeList = getRuntime();
        if (Array.isArray(runtimeList)) {
            const runtimeFound = runtimeList.find(item => item && item.id === id);
            if (runtimeFound) {
                return {
                    script: cloneRegexScriptData(runtimeFound),
                    scriptType: unknownType,
                    target: null,
                    readOnly: true,
                    runtimeOwner: String(runtimeFound.__runtime_owner || ''),
                };
            }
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
 *     scriptTypes?: { GLOBAL: number, SCOPED: number, PRESET: number },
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
    const types = deps.scriptTypes || REGEX_SCRIPT_TYPES;
    const id = String(scriptId || '').trim();
    if (!id) {
        throw new Error('Missing regex script id.');
    }
    if (scriptType !== types.GLOBAL && scriptType !== types.SCOPED && scriptType !== types.PRESET) {
        throw new Error('Read-only or unknown script scope cannot be persisted.');
    }

    const captureTarget = deps.captureRegexTargetFn;
    const getByType = deps.getScriptsByTypeFn;
    const saveByType = deps.saveScriptsByTypeFn;
    const updateScoped = deps.updateScopedRegexScriptsFn;
    const resetState = deps.resetRegexScriptStateFn;
    const createId = deps.createIdFn;
    const persistGlobal = typeof deps.persistGlobal === 'function' ? deps.persistGlobal : null;

    const effectiveTarget = target || (typeof captureTarget === 'function' ? captureTarget(scriptType) : null);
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
            if (typeof createId !== 'function') {
                throw new Error('Missing backup script ID generator (createIdFn).');
            }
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

    if (scriptType === types.SCOPED) {
        if (typeof updateScoped !== 'function') {
            throw new Error('Missing updateScopedRegexScriptsFn dependency.');
        }
        const result = await updateScoped(currentScripts => patchList(currentScripts), effectiveTarget);
        if (!result?.changed || !updatedScript) {
            throw new Error('Target character-scoped regex script was not found.');
        }
    } else {
        if (typeof getByType !== 'function' || typeof saveByType !== 'function') {
            throw new Error('Missing getScriptsByTypeFn / saveScriptsByTypeFn dependency.');
        }
        const currentList = getByType(scriptType, { target: effectiveTarget });
        const nextList = patchList(Array.isArray(currentList) ? currentList : []);
        if (!nextList || !updatedScript) {
            throw new Error('Target regex script was not found.');
        }
        await saveByType(nextList, scriptType, {
            target: effectiveTarget,
            ...(scriptType === types.GLOBAL && persistGlobal ? { persistGlobal } : {}),
        });
    }

    if (typeof resetState === 'function') {
        resetState(id);
    }

    if (typeof deps.onAfterWrite === 'function') {
        await deps.onAfterWrite({ updatedScript, backupScript });
    }

    return { ok: true, backupScript, updatedScript };
}

/**
 * Verifies a candidate regex across all samples using a single reused Web
 * Worker. No automatic timeout kills execution; `signal` aborts and terminates
 * the Worker immediately.
 * @param {{
 *   originalScript: object,
 *   candidate: { findRegex: string, replaceString: string },
 *   samples: Array<{ label: string, text: string, isTrigger?: boolean }>,
 *   signal?: AbortSignal | null,
 *   onSampleProgress?: (info: { index: number, total: number, label: string }) => void,
 *   createWorker?: (() => any) | null,
 *   macroDeps?: object,
 *   hardThresholdMs?: number,
 *   syntheticProbeLabel?: string,
 * }} params
 */
export async function runCandidateVerification({
    originalScript,
    candidate,
    samples,
    signal = null,
    onSampleProgress = null,
    createWorker = null,
    macroDeps = {},
    hardThresholdMs = REGEX_HARD_THRESHOLD_MS,
    syntheticProbeLabel = 'Synthetic probe',
}) {
    const preparedCandidate = preprocessRegexScript(
        {
            ...originalScript,
            findRegex: candidate.findRegex,
            replaceString: candidate.replaceString,
        },
        macroDeps,
    );

    const syntaxCheck = parseRegexLiteral(preparedCandidate.findRegex);
    if (!syntaxCheck.regex) {
        return {
            ok: false,
            status: 'syntax_error',
            failKind: 'syntax_error',
            errorCode: syntaxCheck.errorCode || 'syntax_error',
            errorFlags: syntaxCheck.errorFlags || '',
            failReason: syntaxCheck.error || 'Invalid regular expression syntax',
            candidatePeakMs: 0,
            candidateTotalMs: 0,
            candidateOutputs: [],
            sampleTimings: [],
            totalSamples: samples.length,
            isSyntheticProbe: samples.length === 0,
            hasReplaceMacros: preparedCandidate.hasReplaceMacros,
        };
    }

    const isSyntheticProbe = samples.length === 0;
    const effectiveSamples = isSyntheticProbe
        ? [{ label: syntheticProbeLabel, text: 'Hello world.\n<thought>sample content</thought>\nEnd of message.', isTrigger: false }]
        : samples;

    const session = createSandboxWorkerSession({ createWorker });
    const candidateOutputs = [];
    const sampleTimings = [];
    let candidatePeakMs = 0;
    let candidateTotalMs = 0;

    try {
        for (let i = 0; i < effectiveSamples.length; i++) {
            const sample = effectiveSamples[i];
            onSampleProgress?.({ index: i, total: effectiveSamples.length, label: sample.label });
            const res = await session.runSample({
                findRegex: preparedCandidate.findRegex,
                replaceString: preparedCandidate.replaceString,
                trimStrings: preparedCandidate.trimStrings,
                sampleText: sample.text,
                signal,
            });
            if (res.aborted) {
                throw new DOMException('Aborted', 'AbortError');
            }
            if (!res.ok) {
                return {
                    ok: false,
                    status: 'error',
                    failKind: res.kind || 'runtime_error',
                    errorCode: res.errorCode || res.kind || 'runtime_error',
                    errorFlags: res.errorFlags || '',
                    failReason: res.error || 'Candidate failed sandbox verification',
                    candidatePeakMs: Math.max(candidatePeakMs, res.elapsedMs || 0),
                    candidateTotalMs: candidateTotalMs + (res.elapsedMs || 0),
                    candidateOutputs,
                    sampleTimings,
                    totalSamples: effectiveSamples.length,
                    isSyntheticProbe,
                    hasReplaceMacros: preparedCandidate.hasReplaceMacros,
                };
            }
            candidateOutputs.push(res.output ?? '');
            sampleTimings.push(res.elapsedMs);
            candidatePeakMs = Math.max(candidatePeakMs, res.elapsedMs);
            candidateTotalMs += res.elapsedMs;
        }
    } finally {
        session.terminate();
    }

    const exceedsSlowThreshold = candidatePeakMs >= hardThresholdMs;
    return {
        ok: true,
        status: exceedsSlowThreshold ? 'slow' : 'ok',
        failKind: exceedsSlowThreshold ? 'slow' : null,
        errorCode: exceedsSlowThreshold ? 'candidate_slow' : null,
        errorFlags: '',
        failReason: exceedsSlowThreshold
            ? `Candidate took ${Math.round(candidatePeakMs)}ms, exceeding Luker's ${hardThresholdMs}ms slow-script threshold.`
            : null,
        candidatePeakMs,
        candidateTotalMs,
        candidateOutputs,
        sampleTimings,
        totalSamples: effectiveSamples.length,
        isSyntheticProbe,
        hasReplaceMacros: preparedCandidate.hasReplaceMacros,
    };
}

/**
 * Runs baseline comparison for the original regex in an isolated reusable Web
 * Worker. Designed to run asynchronously without blocking the diagnosis result
 * or apply controls; `signal` stops the Worker cleanly and returns all partial
 * progress collected so far.
 * @param {{
 *   originalScript: object,
 *   candidateOutputs: string[],
 *   samples: Array<{ label: string, text: string, isTrigger?: boolean }>,
 *   reportedPeakMs?: number,
 *   signal?: AbortSignal | null,
 *   onProgress?: (state: {
 *     status: 'running',
 *     currentIndex: number,
 *     currentLabel: string,
 *     totalSamples: number,
 *     comparedSamples: number,
 *     matchedSamples: number,
 *     baselinePeakMs: number | null,
 *     diffSamples: Array<{ label: string, input: string, oldOutput: string, newOutput: string }>,
 *   }) => void,
 *   createWorker?: (() => any) | null,
 *   macroDeps?: object,
 *   syntheticProbeLabel?: string,
 * }} params
 */
export async function runBaselineComparison({
    originalScript,
    candidateOutputs,
    samples,
    reportedPeakMs = 0,
    signal = null,
    onProgress = null,
    createWorker = null,
    macroDeps = {},
    syntheticProbeLabel = 'Synthetic probe',
}) {
    const effectiveSamples = samples.length > 0
        ? samples
        : [{ label: syntheticProbeLabel, text: 'Hello world.\n<thought>sample content</thought>\nEnd of message.', isTrigger: false }];

    const preparedOriginal = preprocessRegexScript(originalScript, macroDeps);
    const originalCheck = parseRegexLiteral(preparedOriginal.findRegex);

    let baselinePeakMs = reportedPeakMs > 0 ? reportedPeakMs : 0;
    if (!originalCheck.regex) {
        return {
            status: 'invalid_original',
            stoppedByUser: false,
            baselinePeakMs: baselinePeakMs > 0 ? baselinePeakMs : null,
            stoppedSampleElapsedMs: 0,
            totalSamples: effectiveSamples.length,
            comparedSamples: 0,
            matchedSamples: 0,
            diffSamples: [],
            errorCode: originalCheck.errorCode || 'syntax_error',
            error: originalCheck.error || null,
        };
    }

    const session = createSandboxWorkerSession({ createWorker });
    let comparedSamples = 0;
    let matchedSamples = 0;
    let stoppedByUser = false;
    let stoppedSampleElapsedMs = 0;
    /** @type {Array<{ label: string, input: string, oldOutput: string, newOutput: string }>} */
    const diffSamples = [];

    try {
        for (let i = 0; i < effectiveSamples.length; i++) {
            if (signal?.aborted) {
                stoppedByUser = true;
                break;
            }
            const sample = effectiveSamples[i];
            const newOut = candidateOutputs[i] ?? '';
            onProgress?.({
                status: 'running',
                currentIndex: i,
                currentLabel: sample.label,
                totalSamples: effectiveSamples.length,
                comparedSamples,
                matchedSamples,
                baselinePeakMs: baselinePeakMs > 0 ? baselinePeakMs : null,
                diffSamples: [...diffSamples],
            });

            const baseRes = await session.runSample({
                findRegex: preparedOriginal.findRegex,
                replaceString: preparedOriginal.replaceString,
                trimStrings: preparedOriginal.trimStrings,
                sampleText: sample.text,
                signal,
            });

            if (baseRes.aborted) {
                stoppedByUser = true;
                stoppedSampleElapsedMs = baseRes.elapsedMs || 0;
                baselinePeakMs = Math.max(baselinePeakMs, stoppedSampleElapsedMs);
                break;
            }

            if (!baseRes.ok) {
                return {
                    status: 'error',
                    stoppedByUser: false,
                    baselinePeakMs: baselinePeakMs > 0 ? baselinePeakMs : null,
                    stoppedSampleElapsedMs: 0,
                    totalSamples: effectiveSamples.length,
                    comparedSamples,
                    matchedSamples,
                    diffSamples,
                    errorCode: baseRes.errorCode || baseRes.kind || 'runtime_error',
                    error: baseRes.error || 'Baseline worker execution failed',
                };
            }

            baselinePeakMs = Math.max(baselinePeakMs, baseRes.elapsedMs);
            comparedSamples += 1;
            const oldOut = baseRes.output ?? '';
            if (oldOut === newOut) {
                matchedSamples += 1;
            } else {
                diffSamples.push({
                    label: sample.label,
                    input: sample.text,
                    oldOutput: oldOut,
                    newOutput: newOut,
                });
            }
        }
    } finally {
        session.terminate();
    }

    return {
        status: stoppedByUser ? 'stopped' : 'done',
        stoppedByUser,
        baselinePeakMs: baselinePeakMs > 0 ? baselinePeakMs : null,
        stoppedSampleElapsedMs,
        totalSamples: effectiveSamples.length,
        comparedSamples,
        matchedSamples,
        diffSamples,
        errorCode: null,
        error: null,
    };
}
