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
    runCandidateVerification as runCandidateVerificationCore,
    runBaselineComparison as runBaselineComparisonCore,
} from './redos-ai-fixer-core.js';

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
    return runCandidateVerificationCore({
        originalScript,
        candidate,
        samples,
        signal,
        onSampleProgress,
        createWorker,
        macroDeps: {
            substituteExtended: macroDeps.substituteExtended ?? substituteParamsExtended,
            substitutePlain: macroDeps.substitutePlain ?? substituteParams,
        },
        hardThresholdMs: REGEX_HARD_THRESHOLD_MS,
        syntheticProbeLabel: t`Synthetic probe`,
    });
}

/**
 * Runs baseline comparison for the original regex in an isolated reusable Web
 * Worker. Designed to run asynchronously without blocking the diagnosis result
 * or apply controls; `signal` stops the Worker cleanly and returns all partial
 * progress collected so far.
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
    return runBaselineComparisonCore({
        originalScript,
        candidateOutputs,
        samples,
        reportedPeakMs,
        signal,
        onProgress,
        createWorker,
        macroDeps: {
            substituteExtended: macroDeps.substituteExtended ?? substituteParamsExtended,
            substitutePlain: macroDeps.substitutePlain ?? substituteParams,
        },
        syntheticProbeLabel: t`Synthetic probe`,
    });
}
