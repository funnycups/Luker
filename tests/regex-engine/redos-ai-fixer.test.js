/**
 * Unit tests for regex ReDoS AI diagnosis, isolated Web Worker sandbox
 * orchestration, non-blocking baseline comparison, scope persistence, and
 * disabled backups — zero module mocks, zero eval/Function runtime shims.
 */

import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import {
    REGEX_SCRIPT_TYPES,
    REGEX_SCRIPT_TYPE_UNKNOWN,
    parseRegexLiteral,
    preprocessRegexScript,
    runSingleSampleInWorker,
    runCandidateVerification,
    runBaselineComparison,
    collectRegressionSamples,
    selectPromptSamples,
    parseAiFixResponse,
    buildBackupScriptName,
    locateRegexScriptById,
    applyRegexScriptPatch,
    requestAiDiagnosis,
} from '../../public/scripts/extensions/regex/redos-ai-fixer-core.js';

const sampleChat = [
    { mes: 'First normal message without tags.' },
    { mes: '<thought>internal plan</thought>Visible reply body with enough characters to stay intact.' },
    { mes: 'Unclosed <thought> trailing paragraph that should not wipe everything out.' },
];

const macroDeps = {
    substitutePlain: (text) => String(text ?? '').replaceAll('{{char}}', 'Alice').replaceAll('{{user}}', 'Bob'),
    substituteExtended: (text, _extra, postProcessFn) => {
        const sub = (val) => (typeof postProcessFn === 'function' ? postProcessFn(val) : val);
        return String(text ?? '')
            .replaceAll('{{char}}', sub('Alice+Bot'))
            .replaceAll('{{user}}', sub('Bob'));
    },
};

function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

/**
 * Explicit controllable fake Worker implementing the sandbox message protocol
 * (`onmessage` / `onerror` / `postMessage` / `terminate`) without `new Function`.
 */
function createControllableWorkerFactory(handler) {
    const createdWorkers = [];
    const terminatedWorkers = [];

    const createWorker = () => {
        const workerObj = {
            onmessage: null,
            onerror: null,
            terminated: false,
            terminate() {
                if (this.terminated) return;
                this.terminated = true;
                terminatedWorkers.push(this);
            },
            postMessage(payload) {
                const reply = handler(payload, workerObj);
                if (reply === null) {
                    return; // Simulate hanging Worker until aborted
                }
                queueMicrotask(() => {
                    if (!workerObj.terminated && typeof workerObj.onmessage === 'function') {
                        workerObj.onmessage({ data: { taskId: payload.taskId, ...reply } });
                    }
                });
            },
        };
        createdWorkers.push(workerObj);
        return workerObj;
    };

    return { createWorker, createdWorkers, terminatedWorkers };
}

let idSeq = 0;

beforeEach(() => {
    idSeq = 0;
});

describe('parseRegexLiteral and runtime flag alignment', () => {
    test('rejects unsupported (d/v/y), duplicate (gg), empty (//), raw multiline, and surrounding whitespace literals', () => {
        const invalidCases = [
            { pattern: '/foo/gv', code: 'invalid_flags' },
            { pattern: '/foo/gy', code: 'invalid_flags' },
            { pattern: '/foo/gd', code: 'invalid_flags' },
            { pattern: '/foo/gg', code: 'invalid_flags' },
            { pattern: '/foo/igi', code: 'invalid_flags' },
            { pattern: '//', code: 'empty_pattern' },
            { pattern: '//g', code: 'empty_pattern' },
            { pattern: '/foo\nbar/g', code: 'multiline_pattern' },
            { pattern: ' /foo/g ', code: 'surrounding_whitespace' },
        ];

        for (const { pattern, code } of invalidCases) {
            const parsed = parseRegexLiteral(pattern);
            expect(parsed.regex).toBeNull();
            expect(parsed.errorCode).toBe(code);
        }

        const valid = parseRegexLiteral('/foo\\nbar/gimsu');
        expect(valid.regex).toBeInstanceOf(RegExp);
        expect(valid.flags).toBe('gimsu');
        expect(valid.errorCode).toBeNull();
    });

    test('runCandidateVerification rejects invalid candidate literal before spawning a Worker', async () => {
        const createWorker = jest.fn();
        const res = await runCandidateVerification({
            originalScript: { id: 's1', findRegex: '/foo/g', replaceString: 'bar', trimStrings: [] },
            candidate: { findRegex: '/foo/gg', replaceString: 'bar' },
            samples: [{ label: 'Sample 1', text: 'foo' }],
            createWorker,
            macroDeps,
        });
        expect(res.ok).toBe(false);
        expect(res.status).toBe('syntax_error');
        expect(res.errorCode).toBe('invalid_flags');
        expect(createWorker).not.toHaveBeenCalled();
    });
});

describe('collectRegressionSamples and parseAiFixResponse', () => {
    test('retains full untruncated samples and respects includeChatSamples toggle', () => {
        const longTrigger = 'HEAD_' + 'x'.repeat(12000) + '_TAIL';
        const withChat = collectRegressionSamples({
            triggerSample: longTrigger,
            chatMessages: sampleChat,
            includeChatSamples: true,
        });
        expect(withChat[0].text).toBe(longTrigger);
        expect(withChat[0].text).not.toContain('truncated');
        expect(withChat.length).toBe(4);

        const withoutChat = collectRegressionSamples({
            triggerSample: longTrigger,
            chatMessages: sampleChat,
            includeChatSamples: false,
        });
        expect(withoutChat).toHaveLength(1);
        expect(withoutChat[0].text).toBe(longTrigger);

        const promptSamples = selectPromptSamples(withChat);
        expect(promptSamples[0].text).toBe(longTrigger);
        expect(promptSamples).toHaveLength(3);
    });

    test('strips <think> tags, preserves all notes without truncation, and assigns error codes', () => {
        const manyNotes = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8'];
        const raw = [
            '<think>Analyzing backtracking...</think>',
            '```json',
            JSON.stringify({
                diagnosis: 'Replaced leading wildcard with explicit tag match.',
                findRegex: '/<thought>[^<]*<\\/thought>/g',
                replaceString: '',
                notes: manyNotes,
            }),
            '```',
        ].join('\n');

        const parsed = parseAiFixResponse(raw, 'ORIGINAL_REPLACE');
        expect(parsed.findRegex).toBe('/<thought>[^<]*<\\/thought>/g');
        expect(parsed.replaceString).toBe('');
        expect(parsed.notes).toEqual(manyNotes);

        const fallback = parseAiFixResponse('prefix {"diagnosis":"ok","findRegex":"/foo/g"} suffix', '<b>$1</b>');
        expect(fallback.replaceString).toBe('<b>$1</b>');

        expect(() => parseAiFixResponse('')).toThrow(expect.objectContaining({ code: 'empty_response' }));
        expect(() => parseAiFixResponse('not json')).toThrow(expect.objectContaining({ code: 'invalid_json' }));
        expect(() => parseAiFixResponse('{"diagnosis":"missing"}')).toThrow(expect.objectContaining({ code: 'missing_find_regex' }));
    });
});

describe('sandbox verification and non-blocking baseline comparison', () => {
    test('reuses a single Worker across all samples, compares baseline outputs, and preprocesses escaped macros', async () => {
        const seenPayloads = [];
        const { createWorker, createdWorkers, terminatedWorkers } = createControllableWorkerFactory((payload) => {
            seenPayloads.push(payload);
            const parsed = parseRegexLiteral(payload.findRegex);
            const output = payload.sampleText.replace(parsed.regex, (_full, cap1 = '') => {
                let cleaned = cap1;
                for (const needle of payload.trimStrings || []) {
                    cleaned = cleaned.split(needle).join('');
                }
                return payload.replaceString.replace('$1', cleaned);
            });
            return { ok: true, output, matched: output !== payload.sampleText, matchCount: 1, elapsedMs: 1.5 };
        });

        const originalScript = {
            id: 's1',
            scriptName: 'Tag cleaner',
            findRegex: '/<tag>([\\s\\S]*?)<\\/tag>/g',
            replaceString: '[$1]',
            trimStrings: ['TRIMME'],
            substituteRegex: 0,
        };
        const candidate = {
            findRegex: '/<tag>([^<]*)<\\/tag>/g',
            replaceString: '[$1]',
        };
        const samples = [
            { label: 'Sample 1', text: 'Before <tag>TRIMMEhello</tag> After' },
            { label: 'Sample 2', text: 'No tag present here at all.' },
            { label: 'Sample 3', text: '<tag>TRIMMEworld</tag>' },
        ];

        const candRes = await runCandidateVerification({
            originalScript,
            candidate,
            samples,
            createWorker,
            macroDeps,
        });
        expect(candRes.ok).toBe(true);
        expect(candRes.status).toBe('ok');
        expect(candRes.candidateOutputs).toEqual([
            'Before [hello] After',
            'No tag present here at all.',
            '[world]',
        ]);
        // Only one Worker created for all 3 samples and terminated on exit
        expect(createdWorkers).toHaveLength(1);
        expect(terminatedWorkers).toHaveLength(1);

        const baseRes = await runBaselineComparison({
            originalScript,
            candidateOutputs: candRes.candidateOutputs,
            samples,
            reportedPeakMs: 620,
            createWorker,
            macroDeps,
        });
        expect(baseRes.status).toBe('done');
        expect(baseRes.comparedSamples).toBe(3);
        expect(baseRes.matchedSamples).toBe(3);
        expect(baseRes.diffSamples).toEqual([]);
        expect(createdWorkers).toHaveLength(2);
        expect(terminatedWorkers).toHaveLength(2);
        expect(seenPayloads).toHaveLength(6);

        const prepared = preprocessRegexScript(
            {
                findRegex: '/{{char}}: (.*)/g',
                replaceString: '{{user}} says $1',
                trimStrings: ['{{user}}:'],
                substituteRegex: 2,
            },
            macroDeps,
        );
        expect(prepared.findRegex).toBe('/Alice\\+Bot: (.*)/g');
        expect(prepared.trimStrings).toEqual(['Bob:']);
        expect(prepared.hasReplaceMacros).toBe(true);
    });

    test('terminates hanging baseline Worker immediately on AbortSignal and preserves partial comparison progress', async () => {
        const entered = deferred();
        const { createWorker, terminatedWorkers } = createControllableWorkerFactory(() => {
            entered.resolve();
            return null;
        });
        const controller = new AbortController();

        const baselinePromise = runBaselineComparison({
            originalScript: { id: 's-hang', findRegex: '/OLD_HANG/g', replaceString: '', trimStrings: [] },
            candidateOutputs: ['output'],
            samples: [{ label: 'Trigger', text: 'sample text' }],
            reportedPeakMs: 910,
            signal: controller.signal,
            createWorker,
            macroDeps,
        });

        await entered.promise;
        controller.abort();

        const res = await baselinePromise;
        expect(res.status).toBe('stopped');
        expect(res.stoppedByUser).toBe(true);
        expect(res.comparedSamples).toBe(0);
        expect(terminatedWorkers).toHaveLength(1);
    });

    test('marks candidate as slow when measured execution reaches REGEX_HARD_THRESHOLD_MS', async () => {
        const { createWorker } = createControllableWorkerFactory(() => ({
            ok: true,
            output: '',
            matched: true,
            matchCount: 1,
            elapsedMs: 650,
        }));
        const res = await runCandidateVerification({
            originalScript: { id: 's-slow', findRegex: '/old/g', replaceString: '', trimStrings: [] },
            candidate: { findRegex: '/STILL_SLOW/g', replaceString: '' },
            samples: [{ label: 'Trigger', text: 'STILL_SLOW' }],
            createWorker,
            macroDeps,
        });
        expect(res.ok).toBe(true);
        expect(res.status).toBe('slow');
        expect(res.candidatePeakMs).toBe(650);
    });

    test('revokes blob URL when Worker constructor throws', async () => {
        const origWorker = globalThis.Worker;
        const origCreateObjectURL = URL.createObjectURL;
        const origRevokeObjectURL = URL.revokeObjectURL;
        const revokeSpy = jest.fn();
        URL.createObjectURL = jest.fn(() => 'blob:mock-worker-url');
        URL.revokeObjectURL = revokeSpy;
        globalThis.Worker = jest.fn(() => {
            throw new Error('Blocked by CSP');
        });

        try {
            const res = await runSingleSampleInWorker({
                findRegex: '/a/',
                replaceString: '',
                trimStrings: [],
                sampleText: 'aaa',
            });
            expect(res.ok).toBe(false);
            expect(res.kind).toBe('worker_unavailable');
            expect(res.errorCode).toBe('worker_unavailable');
            expect(revokeSpy).toHaveBeenCalledWith('blob:mock-worker-url');
        } finally {
            globalThis.Worker = origWorker;
            URL.createObjectURL = origCreateObjectURL;
            URL.revokeObjectURL = origRevokeObjectURL;
        }
    });
});

describe('applyRegexScriptPatch, disabled backup copies, and safe runtime script cloning', () => {
    test('writes GLOBAL, SCOPED, and PRESET scopes with adjacent disabled backup copies and non-stacking names', async () => {
        const globalScripts = [
            { id: 'g1', scriptName: 'Thought Stripper', findRegex: '/old/g', replaceString: 'a', allowSlow: true },
        ];
        const getScriptsByTypeFn = jest.fn((type) => (type === REGEX_SCRIPT_TYPES.GLOBAL ? globalScripts : []));
        const saveScriptsByTypeFn = jest.fn(async () => {});
        const updateScopedRegexScriptsFn = jest.fn();
        const captureRegexTargetFn = jest.fn((type) => ({ type, characterId: 0, avatar: 'char.png', presetApiId: 'openai', presetName: 'Default' }));
        const resetRegexScriptStateFn = jest.fn();
        const persistGlobal = jest.fn(async () => ({ ok: true, status: 'saved' }));
        const createIdFn = () => `uuid-backup-${++idSeq}`;

        const baseDeps = {
            getScriptsByTypeFn,
            saveScriptsByTypeFn,
            updateScopedRegexScriptsFn,
            captureRegexTargetFn,
            resetRegexScriptStateFn,
            createIdFn,
            persistGlobal,
        };

        const globalRes = await applyRegexScriptPatch({
            scriptId: 'g1',
            scriptType: REGEX_SCRIPT_TYPES.GLOBAL,
            findRegex: '/new/g',
            replaceString: 'b',
            createDisabledBackup: true,
            deps: baseDeps,
        });

        expect(globalRes.ok).toBe(true);
        expect(globalRes.updatedScript.findRegex).toBe('/new/g');
        expect(globalRes.updatedScript.allowSlow).toBeUndefined();
        expect(globalRes.backupScript).toMatchObject({
            scriptName: 'Thought Stripper (Backup)',
            findRegex: '/old/g',
            replaceString: 'a',
            disabled: true,
        });
        expect(globalRes.backupScript.id).not.toBe('g1');
        expect(globalRes.backupScript.allowSlow).toBeUndefined();

        const [savedGlobalList, savedGlobalType, saveGlobalOpts] = saveScriptsByTypeFn.mock.calls[0];
        expect(savedGlobalType).toBe(REGEX_SCRIPT_TYPES.GLOBAL);
        expect(savedGlobalList).toHaveLength(2);
        expect(savedGlobalList[0].id).toBe('g1');
        expect(savedGlobalList[1].id).toBe(globalRes.backupScript.id);
        expect(typeof saveGlobalOpts.persistGlobal).toBe('function');
        await saveGlobalOpts.persistGlobal();
        expect(persistGlobal).toHaveBeenCalledTimes(1);
        expect(resetRegexScriptStateFn).toHaveBeenCalledWith('g1');

        // Backup naming deduplicates and strips prior "(Backup)" suffix
        expect(buildBackupScriptName('Rule (Backup)', ['Rule (Backup)'])).toBe('Rule (Backup 2)');
        expect(buildBackupScriptName('Rule (Backup 2)', ['Rule (Backup)', 'Rule (Backup 2)'])).toBe('Rule (Backup 3)');

        // SCOPED scope without backup when createDisabledBackup is false
        const scopedScripts = [{ id: 'sc1', scriptName: 'SC1', findRegex: '/slow/g', replaceString: '$1', allowSlow: true }];
        updateScopedRegexScriptsFn.mockImplementation(async (updater) => {
            const next = await updater(scopedScripts);
            return { changed: Boolean(next), scripts: next || scopedScripts };
        });

        const scopedRes = await applyRegexScriptPatch({
            scriptId: 'sc1',
            scriptType: REGEX_SCRIPT_TYPES.SCOPED,
            findRegex: '/fast/g',
            replaceString: '$1',
            createDisabledBackup: false,
            deps: baseDeps,
        });
        expect(scopedRes.ok).toBe(true);
        expect(scopedRes.backupScript).toBeNull();
        expect(scopedRes.updatedScript.allowSlow).toBeUndefined();

        // PRESET scope
        const presetScripts = [{ id: 'p1', scriptName: 'P1', findRegex: '/p-old/g', replaceString: '' }];
        getScriptsByTypeFn.mockImplementation((type) => (type === REGEX_SCRIPT_TYPES.PRESET ? presetScripts : []));
        const presetRes = await applyRegexScriptPatch({
            scriptId: 'p1',
            scriptType: REGEX_SCRIPT_TYPES.PRESET,
            findRegex: '/p-new/g',
            replaceString: '',
            deps: baseDeps,
        });
        expect(presetRes.ok).toBe(true);
        expect(presetRes.backupScript?.disabled).toBe(true);

        // Read-only / unknown scope rejects persistence
        await expect(applyRegexScriptPatch({
            scriptId: 'rt1',
            scriptType: REGEX_SCRIPT_TYPE_UNKNOWN,
            findRegex: '/x/g',
            replaceString: '',
            deps: baseDeps,
        })).rejects.toThrow(/Read-only/i);
    });

    test('safely clones runtime plugin scripts containing non-cloneable function properties', () => {
        const located = locateRegexScriptById('rt-fn', {
            getScriptsByTypeFn: () => [],
            captureRegexTargetFn: (type) => ({ type }),
            getRuntimeRegexScriptsFn: () => [
                {
                    id: 'rt-fn',
                    scriptName: 'Plugin Rule',
                    findRegex: '/a+/',
                    replaceString: '',
                    trimStrings: [],
                    placement: [2],
                    __runtime_owner: 'custom-plugin',
                    helperFn: () => 'cannot structuredClone',
                },
            ],
        });
        expect(located).toBeTruthy();
        expect(located.readOnly).toBe(true);
        expect(located.runtimeOwner).toBe('custom-plugin');
        expect(located.script.findRegex).toBe('/a+/');
        expect(located.script.helperFn).toBeUndefined();
    });
});

describe('requestAiDiagnosis', () => {
    test('defaults maxTokens to 8192 and passes messages + signal directly to sendRequestFn', async () => {
        const sendRequestFn = jest.fn().mockResolvedValue({
            content: '{"diagnosis":"ok","findRegex":"/a/g","replaceString":"","notes":[]}',
        });
        const messages = [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'usr' },
        ];
        const controller = new AbortController();

        const result = await requestAiDiagnosis({
            profileId: 'prof-1',
            messages,
            signal: controller.signal,
            deps: { sendRequestFn },
        });

        expect(result).toContain('"/a/g"');
        expect(sendRequestFn).toHaveBeenCalledWith(
            'prof-1',
            messages,
            8192,
            {
                stream: false,
                extractData: true,
                includePreset: false,
                includeInstruct: true,
                signal: controller.signal,
            },
            { temperature: 0.2 },
        );
    });

    test('resolves Background auxiliary model via context.resolveTaskAi and dispatches through context.generateTask when profileId is empty', async () => {
        const resolveTaskAi = jest.fn(() => ({
            apiPresetName: 'Aux Fast',
            llmPresetName: 'user:Aux Preset',
            connectionSource: 'global',
            presetSource: 'global',
        }));
        const generateTask = jest.fn().mockResolvedValue({
            assistantText: '{"diagnosis":"ok","findRegex":"/x/g","replaceString":"","notes":[]}',
        });
        const controller = new AbortController();
        const messages = [
            { role: 'system', content: 'Never break {{match}} or /a{1,3}/.' },
            { role: 'user', content: 'Sample has {{char}}, {{getvar::hp}}, and {{{nested}}}.' },
        ];

        const output = await requestAiDiagnosis({
            profileId: '',
            messages,
            signal: controller.signal,
            context: { resolveTaskAi, generateTask },
        });

        expect(output).toContain('"/x/g"');
        expect(resolveTaskAi).toHaveBeenCalledWith({ role: 'auxiliary' });
        expect(generateTask).toHaveBeenCalledTimes(1);
        expect(generateTask).toHaveBeenCalledWith({
            taskMessages: messages,
            includeCharacterCard: false,
            worldInfoSource: 'none',
            substituteMacros: false,
            apiPresetName: 'Aux Fast',
            llmPresetName: 'user:Aux Preset',
            abortSignal: controller.signal,
        });
    });

    test('normalizes GenerateTaskError(aborted) into AbortError when diagnosis is cancelled', async () => {
        const taskAbortErr = Object.assign(new Error('request aborted'), { code: 'aborted' });
        const context = {
            resolveTaskAi: () => ({ apiPresetName: 'Aux Fast', llmPresetName: 'user:Aux Preset' }),
            generateTask: jest.fn().mockRejectedValue(taskAbortErr),
        };

        await expect(requestAiDiagnosis({
            profileId: '',
            messages: [
                { role: 'system', content: 'sys' },
                { role: 'user', content: 'usr' },
            ],
            context,
        })).rejects.toMatchObject({ name: 'AbortError' });
    });
});
