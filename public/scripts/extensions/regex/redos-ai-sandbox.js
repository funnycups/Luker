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
import { REGEX_HARD_THRESHOLD_MS } from './redos-reporter.js';
import {
    parseRegexLiteral,
    preprocessRegexScript,
    buildSandboxWorkerSource,
    createSandboxWorkerSession,
    runSingleSampleInWorker,
} from './sandbox-core.js';

export {
    parseRegexLiteral,
    buildSandboxWorkerSource,
    createSandboxWorkerSession,
    runSingleSampleInWorker,
};

/**
 * Resolves `substituteRegex` and `trimStrings` macros on the main thread before
 * sending plain strings into the DOM-free sandbox Worker.
 * @param {{ findRegex: string, replaceString?: string, trimStrings?: string[], substituteRegex?: number }} script Regex script
 * @param {{ substituteExtended?: Function, substitutePlain?: Function }} [deps] Optional macro hooks for tests
 * @returns {{ findRegex: string, replaceString: string, trimStrings: string[], hasReplaceMacros: boolean }}
 */
export function preprocessScriptForSandbox(script, deps = {}) {
    return preprocessRegexScript(script, {
        substituteExtended: deps.substituteExtended ?? substituteParamsExtended,
        substitutePlain: deps.substitutePlain ?? substituteParams,
    });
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
