/**
 * Isolated Web Worker sandbox for regex verification and baseline comparison.
 *
 * Design invariants:
 * - Compilation rules mirror Luker's runtime `regexFromString` (rejecting raw
 *   line breaks, surrounding whitespace around delimited literals, duplicate or
 *   non-[gimsu] flags, and empty patterns).
 * - A single Blob Web Worker is reused across samples within a verification
 *   pass to avoid per-sample Worker cold-start overhead.
 * - No hardcoded execution timeout kills a running regex automatically; the
 *   caller's `AbortSignal` terminates the Worker immediately on user action or
 *   lifecycle teardown.
 */
import { substituteParams, substituteParamsExtended } from '../../../script.js';
import { t } from '../../i18n.js';
import { substitute_find_regex } from './engine.js';
import { REGEX_HARD_THRESHOLD_MS } from './redos-reporter.js';

/** Unique runtime-compatible RegExp flags supported by both `regexFromString` and V8. */
const VALID_REGEX_FLAGS_RE = /^(?!.*?(.).*?\1)[gimsu]+$/;

/**
 * Escapes regex metacharacters in macro values, matching `engine-core.js`.
 * @param {string} value Macro substitution value
 * @returns {string}
 */
function sanitizeRegexMacroLocal(value) {
    return (value && typeof value === 'string')
        ? value.replaceAll(/[\n\r\t\v\f\0.^$*+?{}[\]\\/|()]/gs, (s) => {
            switch (s) {
                case '\n': return '\\n';
                case '\r': return '\\r';
                case '\t': return '\\t';
                case '\v': return '\\v';
                case '\f': return '\\f';
                case '\0': return '\\0';
                default: return '\\' + s;
            }
        })
        : value;
}

/**
 * Parses and validates a regex literal (`/pattern/flags` or bare `pattern`)
 * using rules aligned with Luker's runtime `regexFromString`.
 * @param {string} input Raw regex pattern string
 * @returns {{
 *   source: string,
 *   flags: string,
 *   regex: RegExp | null,
 *   errorCode: string | null,
 *   error: string | null,
 *   errorFlags?: string,
 * }}
 */
export function parseRegexLiteral(input) {
    const raw = String(input ?? '');
    if (!raw.trim()) {
        return { source: '', flags: '', regex: null, errorCode: 'empty_pattern', error: 'Empty regex pattern' };
    }
    if (/[\r\n]/.test(raw)) {
        return {
            source: '',
            flags: '',
            regex: null,
            errorCode: 'multiline_pattern',
            error: 'Regex literal must not contain raw line breaks (use \\n instead).',
        };
    }
    if (/^\s|\s$/.test(raw) && /^\/.*\/[a-zA-Z]*$/.test(raw.trim())) {
        return {
            source: '',
            flags: '',
            regex: null,
            errorCode: 'surrounding_whitespace',
            error: 'Delimited regex literal must not have leading or trailing whitespace.',
        };
    }

    const emptySlashMatch = raw.match(/^\/\/([a-zA-Z]*)$/);
    if (emptySlashMatch) {
        return { source: '', flags: emptySlashMatch[1], regex: null, errorCode: 'empty_pattern', error: 'Empty regex pattern' };
    }

    const slashMatch = raw.match(/^\/(.+)\/([a-zA-Z]*)$/);
    if (slashMatch) {
        const source = slashMatch[1];
        const flags = slashMatch[2];
        if (flags && !VALID_REGEX_FLAGS_RE.test(flags)) {
            return {
                source,
                flags,
                regex: null,
                errorCode: 'invalid_flags',
                errorFlags: flags,
                error: `Unsupported or duplicate regex flags "${flags}". Only unique flags from [gimsu] are allowed.`,
            };
        }
        try {
            const compiled = new RegExp(source, flags);
            return { source, flags, regex: compiled, errorCode: null, error: null };
        } catch (error) {
            return {
                source,
                flags,
                regex: null,
                errorCode: 'syntax_error',
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }

    try {
        const compiled = new RegExp(raw, '');
        return { source: raw, flags: '', regex: compiled, errorCode: null, error: null };
    } catch (error) {
        return {
            source: raw,
            flags: '',
            regex: null,
            errorCode: 'syntax_error',
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

/**
 * Resolves `substituteRegex` and `trimStrings` macros on the main thread before
 * sending plain strings into the DOM-free sandbox Worker.
 * @param {{ findRegex: string, replaceString?: string, trimStrings?: string[], substituteRegex?: number }} script Regex script
 * @param {{ substituteExtended?: Function, substitutePlain?: Function }} [deps] Optional macro hooks for tests
 * @returns {{ findRegex: string, replaceString: string, trimStrings: string[], hasReplaceMacros: boolean }}
 */
export function preprocessScriptForSandbox(script, deps = {}) {
    const subExtended = deps.substituteExtended ?? substituteParamsExtended;
    const subPlain = deps.substitutePlain ?? substituteParams;
    const rawFind = String(script?.findRegex ?? '');
    const mode = Number(script?.substituteRegex ?? substitute_find_regex.NONE);

    let resolvedFind = rawFind;
    if (mode === substitute_find_regex.RAW && typeof subExtended === 'function') {
        resolvedFind = String(subExtended(rawFind));
    } else if (mode === substitute_find_regex.ESCAPED && typeof subExtended === 'function') {
        resolvedFind = String(subExtended(rawFind, {}, sanitizeRegexMacroLocal));
    }

    const trimStrings = Array.isArray(script?.trimStrings)
        ? script.trimStrings.map((item) => {
            const text = String(item ?? '');
            if (!text) {
                return '';
            }
            return typeof subPlain === 'function' ? String(subPlain(text)) : text;
        }).filter(Boolean)
        : [];

    const replaceString = String(script?.replaceString ?? '');
    const withoutMatchMacro = replaceString.replace(/\{\{match\}\}/gi, '');
    const hasReplaceMacros = /\{\{[^}]+\}\}/.test(withoutMatchMacro);

    return {
        findRegex: resolvedFind,
        replaceString,
        trimStrings,
        hasReplaceMacros,
    };
}

/**
 * Builds the standalone Web Worker script source reproducing Luker's
 * `runRegexScript` matching, capture groups (`$1`, `$<name>`, `{{match}}`),
 * and `trimStrings` filtering without touching the main thread.
 * @returns {string}
 */
export function buildSandboxWorkerSource() {
    return `'use strict';
const VALID_FLAGS_RE = /^(?!.*?(.).*?\\1)[gimsu]+$/;

function compileRegexLiteral(rawInput) {
    const raw = String(rawInput ?? '');
    if (!raw.trim()) {
        const err = new Error('Empty regex pattern');
        err.errorCode = 'empty_pattern';
        throw err;
    }
    if (/[\\r\\n]/.test(raw)) {
        const err = new Error('Regex literal must not contain raw line breaks (use \\\\n instead).');
        err.errorCode = 'multiline_pattern';
        throw err;
    }
    if (/^\\s|\\s$/.test(raw) && /^\\/.*\\/[a-zA-Z]*$/.test(raw.trim())) {
        const err = new Error('Delimited regex literal must not have leading or trailing whitespace.');
        err.errorCode = 'surrounding_whitespace';
        throw err;
    }
    if (/^\\/\\/([a-zA-Z]*)$/.test(raw)) {
        const err = new Error('Empty regex pattern');
        err.errorCode = 'empty_pattern';
        throw err;
    }
    const match = raw.match(/^\\/(.+)\\/([a-zA-Z]*)$/);
    if (match) {
        const source = match[1];
        const flags = match[2];
        if (flags && !VALID_FLAGS_RE.test(flags)) {
            const err = new Error('Unsupported or duplicate regex flags: ' + flags);
            err.errorCode = 'invalid_flags';
            err.errorFlags = flags;
            throw err;
        }
        return new RegExp(source, flags);
    }
    return new RegExp(raw, '');
}

function applyTrimStrings(value, trimStrings) {
    let out = String(value ?? '');
    if (!Array.isArray(trimStrings) || trimStrings.length === 0) {
        return out;
    }
    for (let i = 0; i < trimStrings.length; i++) {
        const needle = trimStrings[i];
        if (needle) {
            out = out.split(needle).join('');
        }
    }
    return out;
}

function executeScript(regex, replaceTemplate, trimStrings, rawString) {
    if (!rawString) {
        return '';
    }
    const normalizedReplace = String(replaceTemplate ?? '').replace(/\\{\\{match\\}\\}/gi, '$0');
    return rawString.replace(regex, function () {
        const args = Array.prototype.slice.call(arguments);
        return normalizedReplace.replace(/\\$(\\d+)|\\$<([^>]+)>/g, function (_token, num, groupName) {
            let captured = '';
            if (num) {
                captured = args[Number(num)];
            } else if (groupName) {
                const groups = args[args.length - 1];
                captured = groups && typeof groups === 'object' ? groups[groupName] : '';
            }
            if (!captured) {
                return '';
            }
            return applyTrimStrings(captured, trimStrings);
        });
    });
}

let cachedPatternKey = null;
let cachedCompiled = null;

self.onmessage = function (event) {
    const data = event.data || {};
    const { taskId, findRegex, replaceString, trimStrings, sampleText } = data;
    let compiled;
    try {
        if (cachedPatternKey === findRegex && cachedCompiled) {
            compiled = cachedCompiled;
            compiled.lastIndex = 0;
        } else {
            compiled = compileRegexLiteral(findRegex);
            cachedPatternKey = findRegex;
            cachedCompiled = compiled;
        }
    } catch (error) {
        self.postMessage({
            taskId,
            ok: false,
            kind: 'syntax_error',
            errorCode: (error && error.errorCode) || 'syntax_error',
            errorFlags: error && error.errorFlags ? String(error.errorFlags) : '',
            error: error && error.message ? error.message : String(error),
        });
        return;
    }
    try {
        const t0 = performance.now();
        const output = executeScript(compiled, replaceString, trimStrings, String(sampleText ?? ''));
        const elapsedMs = performance.now() - t0;
        self.postMessage({
            taskId,
            ok: true,
            output,
            elapsedMs,
        });
    } catch (error) {
        self.postMessage({
            taskId,
            ok: false,
            kind: 'runtime_error',
            errorCode: 'runtime_error',
            error: error && error.message ? error.message : String(error),
        });
    }
};
`;
}

/**
 * Creates a reusable Blob Web Worker session. One Worker handles sequential
 * sample runs and is terminated immediately on `AbortSignal` or `terminate()`.
 * @param {{ createWorker?: (() => any) | null }} [options]
 * @returns {{
 *   runSample: (params: {
 *     findRegex: string,
 *     replaceString: string,
 *     trimStrings: string[],
 *     sampleText: string,
 *     signal?: AbortSignal | null,
 *   }) => Promise<{
 *     ok: boolean,
 *     aborted?: boolean,
 *     kind?: string,
 *     errorCode?: string,
 *     errorFlags?: string,
 *     error?: string,
 *     output?: string,
 *     elapsedMs: number,
 *   }>,
 *   terminate: () => void,
 * }}
 */
export function createSandboxWorkerSession({ createWorker = null } = {}) {
    let worker = null;
    let blobUrl = null;
    let activeAbort = null;

    const terminate = () => {
        if (activeAbort) {
            const abortFn = activeAbort;
            activeAbort = null;
            abortFn();
        }
        if (worker) {
            try {
                worker.onmessage = null;
                worker.onerror = null;
                worker.terminate();
            } catch {
                // Worker already terminated
            }
            worker = null;
        }
        if (blobUrl) {
            try {
                URL.revokeObjectURL(blobUrl);
            } catch {
                // Ignore revoke failure on closed context
            }
            blobUrl = null;
        }
    };

    const ensureWorker = () => {
        if (worker) {
            return worker;
        }
        if (typeof createWorker === 'function') {
            worker = createWorker();
            return worker;
        }
        if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
            throw new Error('Web Worker is unavailable in this environment.');
        }
        const blob = new Blob([buildSandboxWorkerSource()], { type: 'application/javascript' });
        blobUrl = URL.createObjectURL(blob);
        try {
            worker = new Worker(blobUrl);
            return worker;
        } catch (error) {
            try {
                URL.revokeObjectURL(blobUrl);
            } catch {
                // Ignore revoke failure
            }
            blobUrl = null;
            throw error;
        }
    };

    const runSample = ({ findRegex, replaceString, trimStrings, sampleText, signal = null }) => {
        if (signal?.aborted) {
            return Promise.resolve({
                ok: false,
                aborted: true,
                kind: 'aborted',
                errorCode: 'aborted',
                error: 'Cancelled',
                elapsedMs: 0,
            });
        }

        let currentWorker;
        try {
            currentWorker = ensureWorker();
        } catch (error) {
            return Promise.resolve({
                ok: false,
                kind: 'worker_unavailable',
                errorCode: 'worker_unavailable',
                error: error instanceof Error ? error.message : String(error),
                elapsedMs: 0,
            });
        }

        return new Promise((resolve) => {
            let settled = false;
            const startAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
            const taskId = `rx_${Math.random().toString(36).slice(2, 10)}`;

            const detachListeners = () => {
                if (signal && onAbort) {
                    signal.removeEventListener('abort', onAbort);
                }
                if (currentWorker) {
                    currentWorker.onmessage = null;
                    currentWorker.onerror = null;
                }
                activeAbort = null;
            };

            const finish = (result, shouldTerminate = false) => {
                if (settled) {
                    return;
                }
                settled = true;
                detachListeners();
                if (shouldTerminate) {
                    terminate();
                }
                resolve(result);
            };

            const onAbort = () => {
                const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startAt;
                finish({
                    ok: false,
                    aborted: true,
                    kind: 'aborted',
                    errorCode: 'aborted',
                    error: 'Cancelled',
                    elapsedMs,
                }, true);
            };

            activeAbort = onAbort;
            if (signal) {
                signal.addEventListener('abort', onAbort, { once: true });
            }

            currentWorker.onmessage = (event) => {
                const payload = event?.data || {};
                if (payload.taskId && payload.taskId !== taskId) {
                    return;
                }
                if (payload.ok) {
                    finish({
                        ok: true,
                        output: String(payload.output ?? ''),
                        elapsedMs: Number(payload.elapsedMs) || 0,
                    }, false);
                } else {
                    finish({
                        ok: false,
                        kind: payload.kind || 'runtime_error',
                        errorCode: payload.errorCode || payload.kind || 'runtime_error',
                        errorFlags: payload.errorFlags || '',
                        error: payload.error || 'Worker execution failed',
                        elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startAt,
                    }, false);
                }
            };

            currentWorker.onerror = (event) => {
                finish({
                    ok: false,
                    kind: 'worker_error',
                    errorCode: 'worker_error',
                    error: event?.message || 'Sandbox worker error',
                    elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startAt,
                }, true);
            };

            currentWorker.postMessage({
                taskId,
                findRegex,
                replaceString,
                trimStrings,
                sampleText,
            });
        });
    };

    return { runSample, terminate };
}

/**
 * Convenience wrapper for single-sample execution in a one-shot Worker.
 * Terminates the Worker as soon as the sample settles or is aborted.
 * @param {{
 *   findRegex: string,
 *   replaceString: string,
 *   trimStrings: string[],
 *   sampleText: string,
 *   signal?: AbortSignal | null,
 *   createWorker?: (() => any) | null,
 * }} params
 */
export async function runSingleSampleInWorker({
    findRegex,
    replaceString,
    trimStrings,
    sampleText,
    signal = null,
    createWorker = null,
}) {
    const session = createSandboxWorkerSession({ createWorker });
    try {
        return await session.runSample({ findRegex, replaceString, trimStrings, sampleText, signal });
    } finally {
        session.terminate();
    }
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
}) {
    const preparedCandidate = preprocessScriptForSandbox(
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
        ? [{ label: t`Synthetic probe`, text: 'Hello world.\n<thought>sample content</thought>\nEnd of message.', isTrigger: false }]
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

    const exceedsSlowThreshold = candidatePeakMs >= REGEX_HARD_THRESHOLD_MS;
    return {
        ok: true,
        status: exceedsSlowThreshold ? 'slow' : 'ok',
        failKind: exceedsSlowThreshold ? 'slow' : null,
        errorCode: exceedsSlowThreshold ? 'candidate_slow' : null,
        errorFlags: '',
        failReason: exceedsSlowThreshold
            ? `Candidate took ${Math.round(candidatePeakMs)}ms, exceeding Luker's ${REGEX_HARD_THRESHOLD_MS}ms slow-script threshold.`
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
}) {
    const effectiveSamples = samples.length > 0
        ? samples
        : [{ label: t`Synthetic probe`, text: 'Hello world.\n<thought>sample content</thought>\nEnd of message.', isTrigger: false }];

    const preparedOriginal = preprocessScriptForSandbox(originalScript, macroDeps);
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
