// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure, DOM-free Web Worker regex sandbox core shared by `engine-core.js`
 * (`ctx.regex.testScript`) and `redos-ai-sandbox.js`.
 *
 * Design invariants:
 * - Zero dependency on `public/script.js`, DOM globals, or i18n so Jest tests
 *   and headless contexts can import it cleanly.
 * - Compilation rules mirror Luker's runtime `regexFromString` (rejecting raw
 *   line breaks, surrounding whitespace around delimited literals, duplicate or
 *   non-[gimsu] flags, and empty patterns).
 * - Zero wall-clock timeout: execution runs until completion or caller
 *   `AbortSignal` cancellation, which terminates the Worker immediately.
 */

const VALID_REGEX_FLAGS_RE = /^(?!.*?(.).*?\1)[gimsu]+$/;

const SUBSTITUTE_FIND_REGEX = Object.freeze({
    NONE: 0,
    RAW: 1,
    ESCAPED: 2,
});

/**
 * Escapes regex metacharacters in macro values, matching `engine-core.js`.
 * @param {string} value Macro substitution value
 * @returns {string}
 */
export function sanitizeRegexMacro(value) {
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
 * Resolves `substituteRegex` and `trimStrings` macros on the main thread
 * before passing plain strings into the DOM-free sandbox Worker.
 * `replaceString` is intentionally left unexpanded so capture groups run in
 * the Worker first and macros expand per match afterwards, matching runtime
 * `runRegexScript`.
 * @param {{ findRegex: string, replaceString?: string, trimStrings?: string[], substituteRegex?: number }} script
 * @param {{ substituteExtended?: Function, substitutePlain?: Function, characterOverride?: string }} [deps]
 * @returns {{ findRegex: string, replaceString: string, trimStrings: string[], hasReplaceMacros: boolean }}
 */
export function preprocessRegexScript(script, deps = {}) {
    const subExtended = deps.substituteExtended;
    const subPlain = deps.substitutePlain;
    const characterOverride = deps.characterOverride;
    const rawFind = String(script?.findRegex ?? '');
    const mode = Number(script?.substituteRegex ?? SUBSTITUTE_FIND_REGEX.NONE);

    let resolvedFind = rawFind;
    if (mode === SUBSTITUTE_FIND_REGEX.RAW && typeof subExtended === 'function') {
        resolvedFind = String(subExtended(rawFind));
    } else if (mode === SUBSTITUTE_FIND_REGEX.ESCAPED && typeof subExtended === 'function') {
        resolvedFind = String(subExtended(rawFind, {}, sanitizeRegexMacro));
    }

    const trimStrings = Array.isArray(script?.trimStrings)
        ? script.trimStrings.map((item) => {
            const text = String(item ?? '');
            if (!text) {
                return '';
            }
            return typeof subPlain === 'function'
                ? String(subPlain(text, { name2Override: characterOverride }))
                : text;
        }).filter(Boolean)
        : [];

    const rawReplace = String(script?.replaceString ?? '');
    const withoutMatchMacro = rawReplace.replace(/\{\{match\}\}/gi, '');
    const hasReplaceMacros = /\{\{[^}]+\}\}/.test(withoutMatchMacro);

    return {
        findRegex: resolvedFind,
        replaceString: rawReplace,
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
        return { output: '', matchCount: 0, matches: [] };
    }
    let matchCount = 0;
    const matches = [];
    const normalizedReplace = String(replaceTemplate ?? '').replace(/\\{\\{match\\}\\}/gi, '$0');
    const output = rawString.replace(regex, function () {
        matchCount += 1;
        const args = Array.prototype.slice.call(arguments);
        const fullMatch = String(args[0] ?? '');
        const lastArg = args[args.length - 1];
        const hasNamedGroups = typeof lastArg === 'object' && lastArg !== null;
        const offset = Number(hasNamedGroups ? args[args.length - 3] : args[args.length - 2]);
        const replacement = normalizedReplace.replace(/\\$(\\d+)|\\$<([^>]+)>/g, function (_token, num, groupName) {
            let captured = '';
            if (num) {
                captured = args[Number(num)];
            } else if (groupName) {
                const groups = hasNamedGroups ? lastArg : null;
                captured = groups ? groups[groupName] : '';
            }
            if (!captured) {
                return '';
            }
            return applyTrimStrings(captured, trimStrings);
        });
        matches.push({ start: offset, end: offset + fullMatch.length, replacement });
        return replacement;
    });
    return { output, matchCount, matches };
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
        const { output, matchCount, matches } = executeScript(compiled, replaceString, trimStrings, String(sampleText ?? ''));
        const elapsedMs = performance.now() - t0;
        self.postMessage({
            taskId,
            ok: true,
            output,
            matched: matchCount > 0,
            matchCount,
            matches,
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
                    const outStr = String(payload.output ?? '');
                    finish({
                        ok: true,
                        output: outStr,
                        matched: typeof payload.matched === 'boolean' ? payload.matched : outStr !== String(sampleText ?? ''),
                        matchCount: Number(payload.matchCount || 0),
                        matches: Array.isArray(payload.matches) ? payload.matches : null,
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
 * Tests a single regex script against a sample string inside an isolated Web
 * Worker. Expands macros on the main thread, validates syntax prior to
 * spawning a Worker, and forwards user `AbortSignal` without any wall-clock
 * timeout.
 *
 * @param {{
 *   script: object,
 *   sampleText?: string,
 *   signal?: AbortSignal | null,
 *   createWorker?: (() => any) | null,
 *   macroDeps?: { substituteExtended?: Function, substitutePlain?: Function } | null,
 * }} params
 * @returns {Promise<{
 *   ok: boolean,
 *   status: string,
 *   aborted?: boolean,
 *   errorCode?: string | null,
 *   matched: boolean,
 *   matchCount?: number,
 *   output: string,
 *   preparedFindRegex: string,
 *   elapsedMs: number,
 *   error: string | null,
 * }>}
 */
export async function testRegexScript({
    script,
    sampleText = '',
    signal = null,
    createWorker = null,
    macroDeps = null,
    characterOverride = undefined,
} = {}) {
    const rawInput = String(sampleText ?? '');
    if (!script || typeof script !== 'object') {
        return {
            ok: false,
            status: 'invalid_script',
            errorCode: 'invalid_script',
            matched: false,
            output: rawInput,
            preparedFindRegex: '',
            elapsedMs: 0,
            error: 'Missing regex script object.',
        };
    }

    if (signal?.aborted) {
        return {
            ok: false,
            status: 'aborted',
            aborted: true,
            errorCode: 'aborted',
            matched: false,
            output: rawInput,
            preparedFindRegex: '',
            elapsedMs: 0,
            error: 'Cancelled',
        };
    }

    const effectiveMacroDeps = macroDeps && typeof macroDeps === 'object' ? macroDeps : {};
    const effectiveCharacterOverride = characterOverride !== undefined
        ? characterOverride
        : effectiveMacroDeps.characterOverride;

    const prepared = preprocessRegexScript(script, {
        ...effectiveMacroDeps,
        characterOverride: effectiveCharacterOverride,
    });

    const syntaxCheck = parseRegexLiteral(prepared.findRegex);
    if (!syntaxCheck.regex) {
        return {
            ok: false,
            status: 'syntax_error',
            errorCode: syntaxCheck.errorCode || 'syntax_error',
            matched: false,
            output: rawInput,
            preparedFindRegex: prepared.findRegex,
            elapsedMs: 0,
            error: syntaxCheck.error || 'Invalid regular expression syntax.',
        };
    }

    const res = await runSingleSampleInWorker({
        findRegex: prepared.findRegex,
        replaceString: prepared.replaceString,
        trimStrings: prepared.trimStrings,
        sampleText: rawInput,
        signal,
        createWorker,
    });

    if (res.aborted) {
        return {
            ok: false,
            status: 'aborted',
            aborted: true,
            errorCode: 'aborted',
            matched: false,
            output: rawInput,
            preparedFindRegex: prepared.findRegex,
            elapsedMs: Number(res.elapsedMs || 0),
            error: res.error || 'Cancelled',
        };
    }

    if (!res.ok) {
        return {
            ok: false,
            status: res.kind || 'runtime_error',
            errorCode: res.errorCode || res.kind || 'runtime_error',
            matched: false,
            output: rawInput,
            preparedFindRegex: prepared.findRegex,
            elapsedMs: Number(res.elapsedMs || 0),
            error: res.error || 'Regex Worker execution failed.',
        };
    }

    const subPlain = effectiveMacroDeps.substitutePlain;
    let output = String(res.output ?? '');
    if (typeof subPlain === 'function' && Array.isArray(res.matches) && res.matches.length > 0) {
        let cursor = 0;
        let assembled = '';
        for (const match of res.matches) {
            const start = Number(match.start);
            const end = Number(match.end);
            assembled += rawInput.slice(cursor, start);
            assembled += String(subPlain(String(match.replacement ?? '')));
            cursor = end;
        }
        assembled += rawInput.slice(cursor);
        output = assembled;
    }

    return {
        ok: true,
        status: 'ok',
        matched: Boolean(res.matched),
        matchCount: Number(res.matchCount || 0),
        output,
        preparedFindRegex: prepared.findRegex,
        elapsedMs: Number(res.elapsedMs || 0),
        error: null,
    };
}
