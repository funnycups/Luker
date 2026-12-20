/**
 * Unit tests for regex ReDoS AI diagnosis, isolated Web Worker sandbox,
 * non-blocking baseline comparison, scope persistence, and disabled backups.
 *
 * @jest-environment jsdom
 */

import { describe, test, expect, beforeAll, beforeEach, jest } from '@jest/globals';

const mockAccountStore = new Map();
const mockChat = [
    { mes: 'First normal message without tags.' },
    { mes: '<thought>internal plan</thought>Visible reply body with enough characters to stay intact.' },
    { mes: 'Unclosed <thought> trailing paragraph that should not wipe everything out.' },
];

let mockProfiles = [
    { id: 'prof-1', name: 'Fast Fixer', api: 'openai', model: 'gpt-4.1-mini' },
];
let mockProfilesError = null;
let mockIdSeq = 0;

const mockSendRequest = jest.fn();
const mockConstructPrompt = jest.fn((messages) => messages);
const mockGenerateRaw = jest.fn();
const mockResolveTaskAi = jest.fn(() => ({
    apiPresetName: 'Aux Fast',
    llmPresetName: 'user:Aux Preset',
    connectionSource: 'global',
    presetSource: 'global',
}));
const mockGenerateTask = jest.fn();
const mockSaveSettingsNow = jest.fn(async () => ({ ok: true, status: 'saved' }));
const mockSaveScriptsByType = jest.fn(async () => {});
const mockUpdateScopedRegexScripts = jest.fn();
const mockGetScriptsByType = jest.fn(() => []);
const mockCaptureRegexTarget = jest.fn((type) => ({ type, characterId: 0, avatar: 'char.png', presetApiId: 'openai', presetName: 'Default' }));
const mockGetRuntimeRegexScripts = jest.fn(() => []);
const mockResetRegexScriptState = jest.fn();

jest.unstable_mockModule('../../public/script.js', () => ({
    chat: mockChat,
    generateRaw: mockGenerateRaw,
    saveSettings: mockSaveSettingsNow,
    substituteParams: (text) => String(text ?? '').replaceAll('{{char}}', 'Alice').replaceAll('{{user}}', 'Bob'),
    substituteParamsExtended: (text, _extra, postProcessFn) => {
        const sub = (val) => (typeof postProcessFn === 'function' ? postProcessFn(val) : val);
        return String(text ?? '')
            .replaceAll('{{char}}', sub('Alice+Bot'))
            .replaceAll('{{user}}', sub('Bob'));
    },
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    getContext: () => ({
        resolveTaskAi: mockResolveTaskAi,
        generateTask: mockGenerateTask,
    }),
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => strings.reduce((acc, part, i) => acc + part + (i < values.length ? String(values[i]) : ''), ''),
    getCurrentLocale: () => 'zh-cn',
}));

jest.unstable_mockModule('../../public/scripts/util/AccountStorage.js', () => ({
    accountStorage: {
        getItem: (key) => (mockAccountStore.has(key) ? mockAccountStore.get(key) : null),
        setItem: (key, val) => mockAccountStore.set(key, String(val)),
        removeItem: (key) => mockAccountStore.delete(key),
    },
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    uuidv4: () => `uuid-backup-${++mockIdSeq}`,
}));

jest.unstable_mockModule('../../public/scripts/extensions/shared.js', () => ({
    ConnectionManagerRequestService: {
        getSupportedProfiles: () => {
            if (mockProfilesError) {
                throw mockProfilesError;
            }
            return mockProfiles;
        },
        sendRequest: mockSendRequest,
        constructPrompt: mockConstructPrompt,
    },
}));

jest.unstable_mockModule('../../public/scripts/iteration-library/text-diff.js', () => ({
    ensureStylesheetInjected: jest.fn(),
    renderInlineTextDiffElement: (before, after, options = {}) => {
        const el = document.createElement('details');
        el.className = 'luker_lib_diff';
        el.dataset.before = String(before ?? '');
        el.dataset.after = String(after ?? '');
        el.dataset.label = String(options.fileLabel ?? '');
        return el;
    },
}));

const SCRIPT_TYPES = { GLOBAL: 0, SCOPED: 1, PRESET: 2 };
const SCRIPT_TYPE_UNKNOWN = -1;

jest.unstable_mockModule('../../public/scripts/extensions/regex/engine.js', () => ({
    SCRIPT_TYPES,
    SCRIPT_TYPE_UNKNOWN,
    captureRegexTarget: mockCaptureRegexTarget,
    getRuntimeRegexScripts: mockGetRuntimeRegexScripts,
    getScriptsByType: mockGetScriptsByType,
    saveScriptsByType: mockSaveScriptsByType,
    substitute_find_regex: { NONE: 0, RAW: 1, ESCAPED: 2 },
    updateScopedRegexScripts: mockUpdateScopedRegexScripts,
}));

jest.unstable_mockModule('../../public/scripts/extensions/regex/redos-reporter.js', () => ({
    REGEX_HARD_THRESHOLD_MS: 500,
    resetRegexScriptState: mockResetRegexScriptState,
}));

let fixer;

/**
 * Executes the real `buildSandboxWorkerSource()` worker code over an in-memory
 * postMessage/terminate channel to verify compilation, capture groups, trimStrings,
 * Worker reuse across samples, and immediate `AbortSignal` termination.
 */
function createRealLogicWorkerFactory({ hangWhenPatternIncludes = null, fakeElapsedWhenPatternIncludes = null } = {}) {
    const workerSource = fixer.buildSandboxWorkerSource();
    const createdWorkers = [];
    const terminatedWorkers = [];

    const createWorker = () => {
        let terminated = false;
        const fakeSelf = {
            onmessage: null,
            postMessage: (msg) => {
                setTimeout(() => {
                    if (!terminated && typeof workerObj.onmessage === 'function') {
                        workerObj.onmessage({ data: msg });
                    }
                }, 0);
            },
        };
        const fakePerf = {
            _tick: 0,
            now() {
                return performance.now();
            },
        };
        const workerObj = {
            onmessage: null,
            onerror: null,
            terminated: false,
            terminate() {
                terminated = true;
                this.terminated = true;
                terminatedWorkers.push(this);
            },
            postMessage(payload) {
                if (hangWhenPatternIncludes && String(payload.findRegex).includes(hangWhenPatternIncludes)) {
                    return;
                }
                if (!fakeSelf.onmessage) {
                    const fn = new Function('self', 'performance', workerSource);
                    fn(fakeSelf, fakePerf);
                }
                if (fakeElapsedWhenPatternIncludes && String(payload.findRegex).includes(fakeElapsedWhenPatternIncludes.match)) {
                    let calls = 0;
                    fakePerf.now = () => {
                        calls += 1;
                        return calls === 1 ? 0 : fakeElapsedWhenPatternIncludes.ms;
                    };
                } else {
                    fakePerf.now = () => performance.now();
                }
                fakeSelf.onmessage({ data: payload });
            },
        };
        createdWorkers.push(workerObj);
        return workerObj;
    };

    return { createWorker, createdWorkers, terminatedWorkers };
}

beforeAll(async () => {
    fixer = await import('../../public/scripts/extensions/regex/redos-ai-fixer.js');
});

beforeEach(() => {
    mockAccountStore.clear();
    mockProfiles = [
        { id: 'prof-1', name: 'Fast Fixer', api: 'openai', model: 'gpt-4.1-mini' },
    ];
    mockProfilesError = null;
    mockIdSeq = 0;
    mockSendRequest.mockReset();
    mockConstructPrompt.mockClear();
    mockGenerateRaw.mockReset();
    mockResolveTaskAi.mockReset().mockReturnValue({
        apiPresetName: 'Aux Fast',
        llmPresetName: 'user:Aux Preset',
        connectionSource: 'global',
        presetSource: 'global',
    });
    mockGenerateTask.mockReset();
    mockSaveSettingsNow.mockClear();
    mockSaveScriptsByType.mockReset();
    mockUpdateScopedRegexScripts.mockReset();
    mockGetScriptsByType.mockReset();
    mockGetRuntimeRegexScripts.mockReset();
    mockResetRegexScriptState.mockReset();
});

describe('parseRegexLiteral and runtime flag alignment', () => {
    test('rejects unsupported (d/v/y), duplicate (gg), empty (//), raw multiline, and surrounding whitespace literals in both parser and Worker', async () => {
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

        const { createWorker } = createRealLogicWorkerFactory();
        for (const { pattern, code } of invalidCases) {
            const parsed = fixer.parseRegexLiteral(pattern);
            expect(parsed.regex).toBeNull();
            expect(parsed.errorCode).toBe(code);

            const workerRes = await fixer.runSingleSampleInWorker({
                findRegex: pattern,
                replaceString: 'bar',
                trimStrings: [],
                sampleText: 'foo',
                createWorker,
            });
            expect(workerRes.ok).toBe(false);
            expect(workerRes.kind).toBe('syntax_error');
            expect(workerRes.errorCode).toBe(code);
        }

        const valid = fixer.parseRegexLiteral('/foo\\nbar/gimsu');
        expect(valid.regex).toBeInstanceOf(RegExp);
        expect(valid.flags).toBe('gimsu');
        expect(valid.errorCode).toBeNull();
    });
});

describe('collectRegressionSamples and parseAiFixResponse', () => {
    test('retains full untruncated samples and respects includeChatSamples toggle', () => {
        const longTrigger = 'HEAD_' + 'x'.repeat(12000) + '_TAIL';
        const withChat = fixer.collectRegressionSamples({
            triggerSample: longTrigger,
            includeChatSamples: true,
        });
        expect(withChat[0].text).toBe(longTrigger);
        expect(withChat[0].text).not.toContain('truncated');
        expect(withChat.length).toBe(4);

        const withoutChat = fixer.collectRegressionSamples({
            triggerSample: longTrigger,
            includeChatSamples: false,
        });
        expect(withoutChat).toHaveLength(1);
        expect(withoutChat[0].text).toBe(longTrigger);

        const promptSamples = fixer.selectPromptSamples(withChat);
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

        const parsed = fixer.parseAiFixResponse(raw, 'ORIGINAL_REPLACE');
        expect(parsed.findRegex).toBe('/<thought>[^<]*<\\/thought>/g');
        expect(parsed.replaceString).toBe('');
        expect(parsed.notes).toEqual(manyNotes);

        const fallback = fixer.parseAiFixResponse('prefix {"diagnosis":"ok","findRegex":"/foo/g"} suffix', '<b>$1</b>');
        expect(fallback.replaceString).toBe('<b>$1</b>');

        expect(() => fixer.parseAiFixResponse('')).toThrow(expect.objectContaining({ code: 'empty_response' }));
        expect(() => fixer.parseAiFixResponse('not json')).toThrow(expect.objectContaining({ code: 'invalid_json' }));
        expect(() => fixer.parseAiFixResponse('{"diagnosis":"missing"}')).toThrow(expect.objectContaining({ code: 'missing_find_regex' }));
    });
});

describe('sandbox verification and non-blocking baseline comparison', () => {
    test('reuses a single Worker across all samples and reproduces capture groups, trimStrings, and escaped macros', async () => {
        const { createWorker, createdWorkers, terminatedWorkers } = createRealLogicWorkerFactory();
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

        const candRes = await fixer.runCandidateVerification({
            originalScript,
            candidate,
            samples,
            createWorker,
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

        const baseRes = await fixer.runBaselineComparison({
            originalScript,
            candidateOutputs: candRes.candidateOutputs,
            samples,
            reportedPeakMs: 620,
            createWorker,
        });
        expect(baseRes.status).toBe('done');
        expect(baseRes.comparedSamples).toBe(3);
        expect(baseRes.matchedSamples).toBe(3);
        expect(baseRes.diffSamples).toEqual([]);
        expect(createdWorkers).toHaveLength(2);
        expect(terminatedWorkers).toHaveLength(2);

        const prepared = fixer.preprocessScriptForSandbox({
            findRegex: '/{{char}}: (.*)/g',
            replaceString: '{{user}} says $1',
            trimStrings: ['{{user}}:'],
            substituteRegex: 2,
        });
        expect(prepared.findRegex).toBe('/Alice\\+Bot: (.*)/g');
        expect(prepared.trimStrings).toEqual(['Bob:']);
        expect(prepared.hasReplaceMacros).toBe(true);
    });

    test('terminates hanging baseline Worker immediately on AbortSignal and preserves partial comparison progress', async () => {
        const { createWorker, terminatedWorkers } = createRealLogicWorkerFactory({ hangWhenPatternIncludes: 'OLD_HANG' });
        const controller = new AbortController();

        const baselinePromise = fixer.runBaselineComparison({
            originalScript: { id: 's-hang', findRegex: '/OLD_HANG/g', replaceString: '', trimStrings: [] },
            candidateOutputs: ['output'],
            samples: [{ label: 'Trigger', text: 'sample text' }],
            reportedPeakMs: 910,
            signal: controller.signal,
            createWorker,
        });

        await new Promise(resolve => setTimeout(resolve, 10));
        controller.abort();

        const res = await baselinePromise;
        expect(res.status).toBe('stopped');
        expect(res.stoppedByUser).toBe(true);
        expect(res.comparedSamples).toBe(0);
        expect(terminatedWorkers.length).toBeGreaterThanOrEqual(1);
    });

    test('marks candidate as slow when measured execution reaches REGEX_HARD_THRESHOLD_MS', async () => {
        const { createWorker } = createRealLogicWorkerFactory({
            fakeElapsedWhenPatternIncludes: { match: 'STILL_SLOW', ms: 650 },
        });
        const res = await fixer.runCandidateVerification({
            originalScript: { id: 's-slow', findRegex: '/old/g', replaceString: '', trimStrings: [] },
            candidate: { findRegex: '/STILL_SLOW/g', replaceString: '' },
            samples: [{ label: 'Trigger', text: 'STILL_SLOW' }],
            createWorker,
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
            const res = await fixer.runSingleSampleInWorker({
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
        mockGetScriptsByType.mockImplementation((type) => (type === SCRIPT_TYPES.GLOBAL ? globalScripts : []));

        const globalRes = await fixer.applyRegexScriptPatch({
            scriptId: 'g1',
            scriptType: SCRIPT_TYPES.GLOBAL,
            findRegex: '/new/g',
            replaceString: 'b',
            createDisabledBackup: true,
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

        const [savedGlobalList, savedGlobalType, saveGlobalOpts] = mockSaveScriptsByType.mock.calls[0];
        expect(savedGlobalType).toBe(SCRIPT_TYPES.GLOBAL);
        expect(savedGlobalList).toHaveLength(2);
        expect(savedGlobalList[0].id).toBe('g1');
        expect(savedGlobalList[1].id).toBe(globalRes.backupScript.id);
        expect(typeof saveGlobalOpts.persistGlobal).toBe('function');
        await saveGlobalOpts.persistGlobal();
        expect(mockSaveSettingsNow).toHaveBeenCalledTimes(1);
        expect(mockResetRegexScriptState).toHaveBeenCalledWith('g1');

        // Backup naming deduplicates and strips prior "(Backup)" suffix
        expect(fixer.buildBackupScriptName('Rule (Backup)', ['Rule (Backup)'])).toBe('Rule (Backup 2)');
        expect(fixer.buildBackupScriptName('Rule (Backup 2)', ['Rule (Backup)', 'Rule (Backup 2)'])).toBe('Rule (Backup 3)');

        // SCOPED scope without backup when createDisabledBackup is false
        const scopedScripts = [{ id: 'sc1', scriptName: 'SC1', findRegex: '/slow/g', replaceString: '$1', allowSlow: true }];
        mockUpdateScopedRegexScripts.mockImplementation(async (updater) => {
            const next = await updater(scopedScripts);
            return { changed: Boolean(next), scripts: next || scopedScripts };
        });

        const scopedRes = await fixer.applyRegexScriptPatch({
            scriptId: 'sc1',
            scriptType: SCRIPT_TYPES.SCOPED,
            findRegex: '/fast/g',
            replaceString: '$1',
            createDisabledBackup: false,
        });
        expect(scopedRes.ok).toBe(true);
        expect(scopedRes.backupScript).toBeNull();
        expect(scopedRes.updatedScript.allowSlow).toBeUndefined();

        // PRESET scope
        const presetScripts = [{ id: 'p1', scriptName: 'P1', findRegex: '/p-old/g', replaceString: '' }];
        mockGetScriptsByType.mockImplementation((type) => (type === SCRIPT_TYPES.PRESET ? presetScripts : []));
        const presetRes = await fixer.applyRegexScriptPatch({
            scriptId: 'p1',
            scriptType: SCRIPT_TYPES.PRESET,
            findRegex: '/p-new/g',
            replaceString: '',
        });
        expect(presetRes.ok).toBe(true);
        expect(presetRes.backupScript?.disabled).toBe(true);

        // Read-only / unknown scope rejects persistence
        await expect(fixer.applyRegexScriptPatch({
            scriptId: 'rt1',
            scriptType: SCRIPT_TYPE_UNKNOWN,
            findRegex: '/x/g',
            replaceString: '',
        })).rejects.toThrow(/Read-only/i);
    });

    test('safely clones runtime plugin scripts containing non-cloneable function properties', () => {
        mockGetScriptsByType.mockReturnValue([]);
        mockGetRuntimeRegexScripts.mockReturnValue([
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
        ]);

        const located = fixer.locateRegexScriptById('rt-fn');
        expect(located).toBeTruthy();
        expect(located.readOnly).toBe(true);
        expect(located.runtimeOwner).toBe('custom-plugin');
        expect(located.script.findRegex).toBe('/a+/');
        expect(located.script.helperFn).toBeUndefined();
    });
});

describe('requestAiDiagnosis', () => {
    test('defaults maxTokens to 8192 and passes messages + signal directly to ConnectionManagerRequestService', async () => {
        mockSendRequest.mockResolvedValue({ content: '{"diagnosis":"ok","findRegex":"/a/g","replaceString":"","notes":[]}' });
        const messages = [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'usr' },
        ];
        const controller = new AbortController();

        const result = await fixer.requestAiDiagnosis({
            profileId: 'prof-1',
            messages,
            signal: controller.signal,
        });

        expect(result).toContain('"/a/g"');
        expect(mockConstructPrompt).not.toHaveBeenCalled();
        expect(mockSendRequest).toHaveBeenCalledWith(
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
        mockGenerateTask.mockResolvedValue({
            assistantText: '{"diagnosis":"ok","findRegex":"/x/g","replaceString":"","notes":[]}',
        });
        const controller = new AbortController();
        const messages = [
            { role: 'system', content: 'Never break {{match}} or /a{1,3}/.' },
            { role: 'user', content: 'Sample has {{char}}, {{getvar::hp}}, and {{{nested}}}.' },
        ];

        const output = await fixer.requestAiDiagnosis({
            profileId: '',
            messages,
            signal: controller.signal,
        });

        expect(output).toContain('"/x/g"');
        expect(mockGenerateRaw).not.toHaveBeenCalled();
        expect(mockResolveTaskAi).toHaveBeenCalledWith({ role: 'auxiliary' });
        expect(mockGenerateTask).toHaveBeenCalledTimes(1);
        expect(mockGenerateTask).toHaveBeenCalledWith({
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
        mockGenerateTask.mockRejectedValue(taskAbortErr);

        await expect(fixer.requestAiDiagnosis({
            profileId: '',
            messages: [
                { role: 'system', content: 'sys' },
                { role: 'user', content: 'usr' },
            ],
        })).rejects.toMatchObject({ name: 'AbortError' });
    });
});

describe('mountRegexAiFixPanel UX, non-blocking baseline, auto-retry, and concurrency', () => {
    test('does not auto-send requests in editor mode until user clicks Start AI diagnosis and honors includeChatSamples toggle', async () => {
        const container = document.createElement('div');
        document.body.appendChild(container);
        const { createWorker } = createRealLogicWorkerFactory();
        const requestDiagnosisFn = jest.fn(async () => JSON.stringify({
            diagnosis: '优化完成。',
            findRegex: '/<tag>[^<]*<\\/tag>/g',
            replaceString: '',
            notes: ['ok'],
        }));

        const handle = fixer.mountRegexAiFixPanel({
            container,
            mode: 'editor',
            getScript: () => ({ id: 'ed-1', scriptName: 'Editor', findRegex: '/<tag>.*?<\\/tag>/g', replaceString: '', trimStrings: [] }),
            scriptType: SCRIPT_TYPES.GLOBAL,
            requestDiagnosisFn,
            runCandidateFn: (args) => fixer.runCandidateVerification({ ...args, createWorker }),
            runBaselineFn: (args) => fixer.runBaselineComparison({ ...args, createWorker }),
        });

        expect(requestDiagnosisFn).not.toHaveBeenCalled();

        // Uncheck "Include recent chat samples" before starting
        const includeChatBox = container.querySelector('.regex-ai-fix__include-chat-checkbox');
        includeChatBox.checked = false;

        await handle.runDiagnosis();
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(requestDiagnosisFn).toHaveBeenCalledTimes(1);
        const sentUserMsg = requestDiagnosisFn.mock.calls[0][0].messages[1].content;
        expect(sentUserMsg).not.toContain('First normal message without tags.');

        handle.destroy();
        container.remove();
    });

    test('unlocks Apply immediately after candidate passes while baseline runs in background and can be stopped by user', async () => {
        const container = document.createElement('div');
        const footerContainer = document.createElement('div');
        document.body.appendChild(container);
        document.body.appendChild(footerContainer);
        const { createWorker } = createRealLogicWorkerFactory();

        let capturedBaselineSignal = null;
        const runBaselineFn = jest.fn(({ signal }) => {
            capturedBaselineSignal = signal;
            return new Promise((resolve) => {
                signal.addEventListener('abort', () => {
                    resolve({
                        status: 'stopped',
                        stoppedByUser: true,
                        baselinePeakMs: 3200,
                        stoppedSampleElapsedMs: 3200,
                        totalSamples: 3,
                        comparedSamples: 0,
                        matchedSamples: 0,
                        diffSamples: [],
                        errorCode: null,
                        error: null,
                    });
                }, { once: true });
            });
        });

        const handle = fixer.mountRegexAiFixPanel({
            container,
            footerContainer,
            mode: 'popup',
            getScript: () => ({ id: 'bg-1', scriptName: 'BG', findRegex: '/(a+)+$/g', replaceString: '', trimStrings: [] }),
            scriptType: SCRIPT_TYPES.GLOBAL,
            stats: { peakMs: 2400, hits: 1, totalMs: 2400 },
            autoStart: false,
            requestDiagnosisFn: async () => JSON.stringify({
                diagnosis: 'Eliminated nested quantifier.',
                findRegex: '/a+$/g',
                replaceString: '',
                notes: ['linear'],
            }),
            runCandidateFn: (args) => fixer.runCandidateVerification({ ...args, createWorker }),
            runBaselineFn,
            onFillEditor: jest.fn(),
        });

        expect(container.querySelector('.regex-ai-fix__footer')).toBeNull();
        const applyBtn = footerContainer.querySelector('.regex-ai-fix__btn-primary');
        expect(applyBtn.disabled).toBe(true);

        await handle.runDiagnosis();

        // Candidate passed: Apply is immediately enabled even while baseline is still running!
        expect(applyBtn.disabled).toBe(false);
        expect(capturedBaselineSignal).toBeTruthy();
        expect(capturedBaselineSignal.aborted).toBe(false);

        const stopBaselineBtn = container.querySelector('.regex-ai-fix__stop-baseline-btn');
        expect(stopBaselineBtn.classList.contains('displayNone')).toBe(false);

        stopBaselineBtn.click();
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(capturedBaselineSignal.aborted).toBe(true);
        expect(stopBaselineBtn.classList.contains('displayNone')).toBe(true);
        expect(container.textContent).toContain('Baseline stopped');

        handle.destroy();
        expect(footerContainer.innerHTML).toBe('');
        container.remove();
        footerContainer.remove();
    });

    test('automatically retries once after syntax failure, then enables Apply and passes createDisabledBackup flag', async () => {
        const container = document.createElement('div');
        document.body.appendChild(container);
        const { createWorker } = createRealLogicWorkerFactory();

        const liveScript = {
            id: 'retry-1',
            scriptName: 'Retry Script',
            findRegex: '/<thought>([\\s\\S]*?)<\\/thought>/g',
            replaceString: '',
            trimStrings: [],
        };

        let callCount = 0;
        const requestDiagnosisFn = jest.fn(async () => {
            callCount += 1;
            if (callCount === 1) {
                return JSON.stringify({
                    diagnosis: 'bad multiline regex',
                    findRegex: '/<thought>\n<\\/thought>/g',
                    replaceString: '',
                    notes: ['bad first try'],
                });
            }
            return JSON.stringify({
                diagnosis: 'fixed linear regex',
                findRegex: '/<thought>[^<]*<\\/thought>/g',
                replaceString: '',
                notes: ['safe'],
            });
        });

        const applyPatchFn = jest.fn(async (params) => ({
            ok: true,
            updatedScript: { ...liveScript, findRegex: params.findRegex, replaceString: params.replaceString },
            backupScript: params.createDisabledBackup ? { id: 'bk-1', scriptName: 'Retry Script (Backup)', disabled: true } : null,
        }));

        const handle = fixer.mountRegexAiFixPanel({
            container,
            mode: 'editor',
            getScript: () => liveScript,
            scriptType: SCRIPT_TYPES.GLOBAL,
            autoStart: false,
            requestDiagnosisFn,
            runCandidateFn: (args) => fixer.runCandidateVerification({ ...args, createWorker }),
            runBaselineFn: (args) => fixer.runBaselineComparison({ ...args, createWorker }),
            applyPatchFn,
            onApplySaved: ({ findRegex, replaceString }) => {
                liveScript.findRegex = findRegex;
                liveScript.replaceString = replaceString;
            },
        });

        await handle.runDiagnosis();
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(requestDiagnosisFn).toHaveBeenCalledTimes(2);
        expect(container.textContent).toContain('Auto-retried');

        const applyBtn = container.querySelector('.regex-ai-fix__btn-primary');
        expect(applyBtn.disabled).toBe(false);
        applyBtn.click();
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(applyPatchFn).toHaveBeenCalledTimes(1);
        expect(applyPatchFn).toHaveBeenCalledWith(expect.objectContaining({ createDisabledBackup: true }));
        expect(applyBtn.disabled).toBe(true);

        // User edits script -> Apply re-enables
        liveScript.findRegex = '/<thought>[^<]+<\\/thought>/g';
        handle.refreshActionState();
        expect(applyBtn.disabled).toBe(false);

        handle.destroy();
        container.remove();
    });

    test('isolates concurrent runDiagnosis calls via runId, refreshes deleted profiles, and supports read-only mode', async () => {
        fixer.saveAiFixProfileId('prof-1');
        const container = document.createElement('div');
        document.body.appendChild(container);
        const { createWorker } = createRealLogicWorkerFactory();

        const deferreds = [];
        const signals = [];
        const requestDiagnosisFn = jest.fn(({ signal }) => {
            signals.push(signal);
            return new Promise((resolve, reject) => {
                deferreds.push({ resolve, reject });
            });
        });

        const handle = fixer.mountRegexAiFixPanel({
            container,
            mode: 'popup',
            getScript: () => ({ id: 'race-1', scriptName: 'Race', findRegex: '/a+/', replaceString: '', trimStrings: [] }),
            scriptType: SCRIPT_TYPE_UNKNOWN,
            readOnly: true,
            runtimeOwner: 'ext-ro',
            autoStart: false,
            requestDiagnosisFn,
            runCandidateFn: (args) => fixer.runCandidateVerification({ ...args, createWorker }),
            runBaselineFn: (args) => fixer.runBaselineComparison({ ...args, createWorker }),
        });

        // Delete saved profile before diagnosing -> falls back to Main API
        mockProfiles = [];
        const run1 = handle.runDiagnosis();
        const run2 = handle.runDiagnosis();

        expect(signals).toHaveLength(2);
        expect(signals[0].aborted).toBe(true);
        expect(signals[1].aborted).toBe(false);
        expect(fixer.getSavedAiFixProfileId()).toBe('');

        deferreds[0].reject(new DOMException('Aborted', 'AbortError'));
        await run1;
        expect(container.querySelector('.regex-ai-fix__loading')).toBeTruthy();

        deferreds[1].resolve(JSON.stringify({
            diagnosis: 'Run 2 result.',
            findRegex: '/a/',
            replaceString: '',
            notes: [],
        }));
        await run2;
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(container.textContent).toContain('Run 2 result.');
        expect(container.textContent).toContain('Plugin (ext-ro)');
        expect(container.querySelector('.regex-ai-fix__btn-primary').classList.contains('displayNone')).toBe(true);
        expect(container.querySelector('.regex-ai-fix__btn-copy').classList.contains('displayNone')).toBe(false);

        handle.destroy();
        container.remove();
    });

    test('shows localized error without fake 0.1ms speed chip after double syntax failure', async () => {
        const container = document.createElement('div');
        document.body.appendChild(container);
        const { createWorker } = createRealLogicWorkerFactory();

        const handle = fixer.mountRegexAiFixPanel({
            container,
            mode: 'editor',
            getScript: () => ({ id: 'syn-2x', scriptName: 'Bad Syntax', findRegex: '/(a+)+$/g', replaceString: '', trimStrings: [] }),
            scriptType: SCRIPT_TYPES.GLOBAL,
            stats: { peakMs: 628, hits: 1, totalMs: 628 },
            autoStart: false,
            onClosePanel: jest.fn(),
            requestDiagnosisFn: async () => JSON.stringify({
                diagnosis: 'Bad regex.',
                findRegex: '/([unclosed/g',
                replaceString: '',
                notes: [],
            }),
            runCandidateFn: (args) => fixer.runCandidateVerification({ ...args, createWorker }),
            runBaselineFn: (args) => fixer.runBaselineComparison({ ...args, createWorker }),
        });

        await handle.runDiagnosis();

        const metricsText = container.querySelector('.regex-ai-fix__metrics')?.textContent || '';
        expect(metricsText).toContain('Syntax error');
        expect(metricsText).toContain('Auto-retried (still failed)');
        expect(metricsText).not.toContain('0.1ms');
        expect(metricsText).not.toContain('→');

        const closeBtn = container.querySelector('.regex-ai-fix__close-btn');
        expect(closeBtn).toBeTruthy();
        expect(closeBtn.parentElement?.classList.contains('regex-ai-fix__header')).toBe(true);
        expect(container.querySelector('.regex-ai-fix__controls')?.contains(closeBtn)).toBe(false);

        handle.destroy();
        container.remove();
    });
});
