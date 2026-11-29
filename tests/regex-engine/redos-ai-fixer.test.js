/**
 * Unit tests for regex ReDoS AI diagnosis, sandbox verification, scope writes, and rollback.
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

const mockSendRequest = jest.fn();
const mockConstructPrompt = jest.fn((messages) => messages);
const mockGenerateRaw = jest.fn();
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

jest.unstable_mockModule('../../public/scripts/extensions/shared.js', () => ({
    ConnectionManagerRequestService: {
        getSupportedProfiles: () => mockProfiles,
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
 * 真实执行 `buildSandboxWorkerSource()` 生成的 Worker 脚本逻辑（仅模拟 postMessage/terminate 管道），
 * 用来验证沙箱编解码、捕获组与 trimStrings 语义和硬超时强杀路径。
 */
function createRealLogicWorkerFactory({ hangWhenPatternIncludes = null } = {}) {
    const workerSource = fixer.buildSandboxWorkerSource();
    const terminatedWorkers = [];

    const createWorker = () => {
        let terminated = false;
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
                    // 故意不返回消息，验证调用方在 timeoutMs 后强杀 terminate()
                    return;
                }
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
                const fn = new Function('self', 'performance', workerSource);
                fn(fakeSelf, performance);
                fakeSelf.onmessage({ data: payload });
            },
        };
        return workerObj;
    };

    return { createWorker, terminatedWorkers };
}

beforeAll(async () => {
    fixer = await import('../../public/scripts/extensions/regex/redos-ai-fixer.js');
});

beforeEach(() => {
    mockAccountStore.clear();
    mockProfiles = [
        { id: 'prof-1', name: 'Fast Fixer', api: 'openai', model: 'gpt-4.1-mini' },
    ];
    mockSendRequest.mockReset();
    mockConstructPrompt.mockClear();
    mockGenerateRaw.mockReset();
    mockSaveSettingsNow.mockClear();
    mockSaveScriptsByType.mockReset();
    mockUpdateScopedRegexScripts.mockReset();
    mockGetScriptsByType.mockReset();
    mockGetRuntimeRegexScripts.mockReset();
    mockResetRegexScriptState.mockReset();
});

describe('analyzeRegexStaticRisks', () => {
    test('detects leading wildcards, nested quantifiers, overlapping alternation, and unbounded lookahead', () => {
        const leading = fixer.analyzeRegexStaticRisks('/[\\s\\S]*<thought>([\\s\\S]*?)<\\/thought>/g');
        expect(leading.valid).toBe(true);
        expect(leading.risks.map(r => r.code)).toEqual(
            expect.arrayContaining(['leading-wildcard', 'multiple-wildcards', 'dotall-workaround']),
        );

        const nested = fixer.analyzeRegexStaticRisks('/^([a-z]+)+$/');
        expect(nested.risks.map(r => r.code)).toContain('nested-quantifier');

        const overlap = fixer.analyzeRegexStaticRisks('/(a|aa)+b/');
        expect(overlap.risks.map(r => r.code)).toContain('overlapping-alternation');

        const lookahead = fixer.analyzeRegexStaticRisks('/(?=[\\s\\S]*DONE)start/');
        expect(lookahead.risks.map(r => r.code)).toContain('unbounded-lookahead');
    });

    test('reports invalid syntax and keeps clean anchored linear regex risk-free', () => {
        const bad = fixer.analyzeRegexStaticRisks('/([unclosed/g');
        expect(bad.valid).toBe(false);
        expect(bad.risks.map(r => r.code)).toContain('invalid-syntax');

        const clean = fixer.analyzeRegexStaticRisks('/^<thought>[^<]*<\\/thought>$/gm');
        expect(clean.valid).toBe(true);
        expect(clean.risks).toHaveLength(0);
    });
});

describe('parseAiFixResponse', () => {
    test('strips <think> tags, markdown code fences, and surrounding prose', () => {
        const raw = [
            '<think>Analyzing nested quantifiers...</think>',
            'Here is the fixed regex:',
            '```json',
            JSON.stringify({
                diagnosis: '前导 [\\s\\S]* 引发回溯，改为精确标签匹配。',
                findRegex: '/<thought>[^<]*<\\/thought>/g',
                replaceString: '',
                notes: ['移除前导通配符'],
            }),
            '```',
            'Hope this helps!',
        ].join('\n');

        const parsed = fixer.parseAiFixResponse(raw, 'ORIGINAL_REPLACE');
        expect(parsed.findRegex).toBe('/<thought>[^<]*<\\/thought>/g');
        expect(parsed.replaceString).toBe('');
        expect(parsed.notes).toEqual(['移除前导通配符']);
    });

    test('falls back to original replaceString when omitted and throws on missing findRegex', () => {
        const parsed = fixer.parseAiFixResponse('prefix {"diagnosis":"ok","findRegex":"/foo/g"} suffix', '<b>$1</b>');
        expect(parsed.replaceString).toBe('<b>$1</b>');

        expect(() => fixer.parseAiFixResponse('{"diagnosis":"missing pattern"}')).toThrow(/findRegex/i);
        expect(() => fixer.parseAiFixResponse('not json at all')).toThrow(/valid JSON/i);
    });
});

describe('verifyCandidateInSandbox', () => {
    test('passes when candidate is fast and matches original output including capture groups and trimStrings', async () => {
        const { createWorker } = createRealLogicWorkerFactory();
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
        ];

        const res = await fixer.verifyCandidateInSandbox({
            originalScript,
            candidate,
            samples,
            reportedPeakMs: 620,
            createWorker,
        });

        expect(res.verdict).toBe('pass');
        expect(res.comparedSamples).toBe(2);
        expect(res.matchedSamples).toBe(2);
        expect(res.diffSamples).toHaveLength(0);
    });

    test('terminates worker immediately and fails when candidate times out', async () => {
        const { createWorker, terminatedWorkers } = createRealLogicWorkerFactory({ hangWhenPatternIncludes: 'HANG_ME' });
        const res = await fixer.verifyCandidateInSandbox({
            originalScript: { id: 's2', findRegex: '/foo/g', replaceString: '', trimStrings: [] },
            candidate: { findRegex: '/HANG_ME/g', replaceString: '' },
            samples: [{ label: 'Slow', text: 'sample text' }],
            candidateTimeoutMs: 30,
            createWorker,
        });

        expect(res.verdict).toBe('fail');
        expect(res.failKind).toBe('timeout');
        expect(terminatedWorkers.length).toBeGreaterThanOrEqual(1);
    });

    test('detects catastrophic content wipe and reports fail so caller can auto-retry', async () => {
        const { createWorker } = createRealLogicWorkerFactory();
        const originalScript = {
            id: 's3',
            findRegex: '/<thought>[^<]*<\\/thought>/g',
            replaceString: '',
            trimStrings: [],
        };
        const destructiveCandidate = {
            findRegex: '/[\\s\\S]+/g',
            replaceString: '',
        };
        const samples = [
            { label: 'Normal reply', text: '<thought>plan</thought>This is a long visible story paragraph that must never be deleted by the regex.' },
        ];

        const res = await fixer.verifyCandidateInSandbox({
            originalScript,
            candidate: destructiveCandidate,
            samples,
            createWorker,
        });

        expect(res.verdict).toBe('fail');
        expect(res.failKind).toBe('catastrophic_drop');
        expect(res.hasCatastrophicDrop).toBe(true);
    });

    test('handles baseline timeout gracefully without blocking a fast valid candidate', async () => {
        const { createWorker } = createRealLogicWorkerFactory({ hangWhenPatternIncludes: 'OLD_HANG' });
        const res = await fixer.verifyCandidateInSandbox({
            originalScript: { id: 's4', findRegex: '/OLD_HANG/g', replaceString: '', trimStrings: [] },
            candidate: { findRegex: '/<note>[^<]*<\\/note>/g', replaceString: '' },
            samples: [{ label: 'Trigger', text: 'Keep this visible body <note>hidden</note> and trailing context.' }],
            reportedPeakMs: 910,
            baselineTimeoutMs: 30,
            createWorker,
        });

        expect(res.verdict).toBe('pass');
        expect(res.baselineTimedOut).toBe(true);
        expect(res.baselinePeakMs).toBeGreaterThanOrEqual(910);
    });

    test('preprocesses substituteRegex escaped macros before running in sandbox', () => {
        const prepared = fixer.preprocessScriptForSandbox({
            findRegex: '/{{char}}: (.*)/g',
            replaceString: '$1',
            trimStrings: ['{{user}}:'],
            substituteRegex: 2,
        });
        expect(prepared.findRegex).toBe('/Alice\\+Bot: (.*)/g');
        expect(prepared.trimStrings).toEqual(['Bob:']);
    });
});

describe('applyRegexScriptPatch and backup rollback', () => {
    test('writes GLOBAL, SCOPED, and PRESET scopes, clears allowSlow, resets state, and enforces 20-backup cap', async () => {
        const globalScripts = [{ id: 'g1', scriptName: 'G1', findRegex: '/old/g', replaceString: 'a', allowSlow: true }];
        mockGetScriptsByType.mockImplementation((type) => (type === SCRIPT_TYPES.GLOBAL ? globalScripts : []));

        const globalRes = await fixer.applyRegexScriptPatch({
            scriptId: 'g1',
            scriptType: SCRIPT_TYPES.GLOBAL,
            findRegex: '/new/g',
            replaceString: 'b',
        });

        expect(globalRes.ok).toBe(true);
        expect(globalRes.updatedScript.findRegex).toBe('/new/g');
        expect(globalRes.updatedScript.allowSlow).toBeUndefined();
        expect(mockSaveScriptsByType).toHaveBeenCalledTimes(1);
        expect(mockResetRegexScriptState).toHaveBeenCalledWith('g1');

        const backup = fixer.getLatestRegexFixBackup('g1', SCRIPT_TYPES.GLOBAL);
        expect(backup?.findRegex).toBe('/old/g');
        expect(backup?.replaceString).toBe('a');

        // SCOPED 作用域走 updateScopedRegexScripts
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
        });
        expect(scopedRes.ok).toBe(true);
        expect(scopedRes.updatedScript.allowSlow).toBeUndefined();
        expect(mockUpdateScopedRegexScripts).toHaveBeenCalledTimes(1);

        // PRESET 作用域走 saveScriptsByType
        const presetScripts = [{ id: 'p1', scriptName: 'P1', findRegex: '/p-old/g', replaceString: '' }];
        mockGetScriptsByType.mockImplementation((type) => (type === SCRIPT_TYPES.PRESET ? presetScripts : []));
        const presetRes = await fixer.applyRegexScriptPatch({
            scriptId: 'p1',
            scriptType: SCRIPT_TYPES.PRESET,
            findRegex: '/p-new/g',
            replaceString: '',
        });
        expect(presetRes.ok).toBe(true);

        // 只读/未知作用域拒绝写回
        await expect(fixer.applyRegexScriptPatch({
            scriptId: 'rt1',
            scriptType: SCRIPT_TYPE_UNKNOWN,
            findRegex: '/x/g',
            replaceString: '',
        })).rejects.toThrow(/Read-only/i);

        // 验证最多保留 20 条滚动备份
        for (let i = 0; i < 25; i++) {
            fixer.saveRegexFixBackup({
                scriptId: `cap-${i}`,
                scope: SCRIPT_TYPES.GLOBAL,
                scriptName: `Cap ${i}`,
                findRegex: `/cap${i}/`,
                replaceString: '',
                savedAt: 1000 + i,
            });
        }
        const allBackups = fixer.listRegexFixBackups();
        expect(allBackups).toHaveLength(fixer.AI_FIX_MAX_BACKUPS);
        expect(allBackups[0].scriptId).toBe('cap-24');
    });
});

describe('mountRegexAiFixPanel auto-retry and read-only mode', () => {
    test('automatically retries once when first candidate fails sandbox check, then enables Apply & reload', async () => {
        const container = document.createElement('div');
        document.body.appendChild(container);
        const { createWorker } = createRealLogicWorkerFactory();

        const script = {
            id: 'retry-1',
            scriptName: 'Retry Script',
            findRegex: '/<thought>[^<]*<\\/thought>/g',
            replaceString: '',
            trimStrings: [],
        };

        let callCount = 0;
        const requestDiagnosisFn = jest.fn(async () => {
            callCount += 1;
            if (callCount === 1) {
                return JSON.stringify({
                    diagnosis: '第一次返回了清空正文的错误正则。',
                    findRegex: '/[\\s\\S]+/g',
                    replaceString: '',
                    notes: ['bad first try'],
                });
            }
            return JSON.stringify({
                diagnosis: '修正为仅匹配闭合标签。',
                findRegex: '/<thought>[^<]*<\\/thought>/g',
                replaceString: '',
                notes: ['safe linear regex'],
            });
        });

        const handle = fixer.mountRegexAiFixPanel({
            container,
            mode: 'popup',
            getScript: () => script,
            scriptType: SCRIPT_TYPES.GLOBAL,
            readOnly: false,
            autoStart: false,
            requestDiagnosisFn,
            verifySandboxFn: (args) => fixer.verifyCandidateInSandbox({ ...args, createWorker }),
        });

        await handle.runDiagnosis();

        expect(requestDiagnosisFn).toHaveBeenCalledTimes(2);
        expect(container.textContent).toContain('Auto-retried');
        const applyBtn = container.querySelector('.regex-ai-fix__btn-primary');
        expect(applyBtn).toBeTruthy();
        expect(applyBtn.classList.contains('displayNone')).toBe(false);
        expect(applyBtn.disabled).toBe(false);

        handle.destroy();
        container.remove();
    });

    test('disables direct persistence and offers copy button for read-only plugin scripts', async () => {
        const container = document.createElement('div');
        document.body.appendChild(container);
        const { createWorker } = createRealLogicWorkerFactory();

        const handle = fixer.mountRegexAiFixPanel({
            container,
            mode: 'popup',
            getScript: () => ({ id: 'rt-1', scriptName: 'Plugin Rule', findRegex: '/a+/', replaceString: '', trimStrings: [] }),
            scriptType: SCRIPT_TYPE_UNKNOWN,
            readOnly: true,
            runtimeOwner: 'third-party-ext',
            autoStart: false,
            requestDiagnosisFn: async () => JSON.stringify({
                diagnosis: '测试只读脚本诊断。',
                findRegex: '/a/',
                replaceString: '',
                notes: ['keep safe'],
            }),
            verifySandboxFn: (args) => fixer.verifyCandidateInSandbox({ ...args, createWorker }),
        });

        await handle.runDiagnosis();

        expect(container.textContent).toContain('Plugin (third-party-ext)');
        expect(container.querySelector('.regex-ai-fix__btn-primary').classList.contains('displayNone')).toBe(true);
        expect(container.querySelector('.regex-ai-fix__btn-copy').classList.contains('displayNone')).toBe(false);

        handle.destroy();
        container.remove();
    });
});

describe('flag alignment, requestAiDiagnosis, error extraction, and concurrency hardening', () => {
    test('rejects unsupported (d/v/y), duplicate (gg), and empty (//) regex literals consistently in parser and sandbox worker', async () => {
        for (const invalidPattern of ['/foo/gv', '/foo/gy', '/foo/gd', '/foo/gg', '/foo/igi', '//', '//g']) {
            const parsed = fixer.parseRegexLiteral(invalidPattern);
            expect(parsed.regex).toBeNull();
            expect(parsed.error).toBeTruthy();

            const analysis = fixer.analyzeRegexStaticRisks(invalidPattern);
            expect(analysis.valid).toBe(false);
        }

        const valid = fixer.parseRegexLiteral('/foo/gimsu');
        expect(valid.regex).toBeInstanceOf(RegExp);
        expect(valid.flags).toBe('gimsu');

        const { createWorker } = createRealLogicWorkerFactory();
        const workerRejectV = await fixer.runSingleSampleInWorker({
            findRegex: '/foo/gv',
            replaceString: 'bar',
            trimStrings: [],
            sampleText: 'foo',
            timeoutMs: 100,
            createWorker,
        });
        expect(workerRejectV.ok).toBe(false);
        expect(workerRejectV.kind).toBe('syntax_error');

        const workerRejectDup = await fixer.runSingleSampleInWorker({
            findRegex: '/foo/gg',
            replaceString: 'bar',
            trimStrings: [],
            sampleText: 'foo',
            timeoutMs: 100,
            createWorker,
        });
        expect(workerRejectDup.ok).toBe(false);
        expect(workerRejectDup.kind).toBe('syntax_error');

        const sandboxRes = await fixer.verifyCandidateInSandbox({
            originalScript: { id: 's-flags', findRegex: '/foo/g', replaceString: 'bar', trimStrings: [] },
            candidate: { findRegex: '/foo/gv', replaceString: 'bar' },
            samples: [{ label: 'S1', text: 'foo' }],
            createWorker,
        });
        expect(sandboxRes.verdict).toBe('fail');
        expect(sandboxRes.failKind).toBe('syntax_error');

        const messages = fixer.buildDiagnosisMessages({
            script: { scriptName: 'Test', findRegex: '/foo/g', replaceString: '' },
            scopeLabel: 'Global',
        });
        expect(messages[0].content).toContain('g, i, m, s, u');
        expect(messages[0].content).toContain('d, v, y');
    });

    test('passes messages array directly to ConnectionManagerRequestService.sendRequest with includeInstruct: true and skips constructPrompt', async () => {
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
            maxTokens: 1024,
        });

        expect(result).toContain('"/a/g"');
        expect(mockConstructPrompt).not.toHaveBeenCalled();
        expect(mockSendRequest).toHaveBeenCalledWith(
            'prof-1',
            messages,
            1024,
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

    test('escapes macros on generateRaw fallback and aborts immediately via Promise.race', async () => {
        mockGenerateRaw.mockResolvedValue('{"diagnosis":"ok","findRegex":"/x/g","replaceString":"","notes":[]}');
        await fixer.requestAiDiagnosis({
            profileId: '',
            messages: [
                { role: 'system', content: 'Never break {{match}} or /a{1,3}/.' },
                { role: 'user', content: 'Sample has {{char}}, {{getvar::hp}}, and {{{nested}}}.' },
            ],
        });

        expect(mockGenerateRaw).toHaveBeenCalledTimes(1);
        const callArgs = mockGenerateRaw.mock.calls[0][0];
        expect(callArgs.systemPrompt).toBe('Never break \\{{match}} or /a{1,3}/.');
        expect(callArgs.prompt).toBe('Sample has \\{{char}}, \\{{getvar::hp}}, and \\{\\{{nested}}}.');

        // 模拟主 API 长时间未返回，AbortSignal 应立刻中断等待
        mockGenerateRaw.mockImplementation(() => new Promise(() => {}));
        const controller = new AbortController();
        const pending = fixer.requestAiDiagnosis({
            profileId: '',
            messages: [{ role: 'user', content: 'slow request' }],
            signal: controller.signal,
        });
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    });

    test('unwraps error.cause.message in extractErrorMessage and panel error UI', async () => {
        expect(fixer.extractErrorMessage(new Error('API request failed', { cause: new Error('401 Invalid API key') })))
            .toBe('401 Invalid API key');
        expect(fixer.extractErrorMessage(new Error('API request failed', { cause: 'Rate limit exceeded' })))
            .toBe('Rate limit exceeded');
        expect(fixer.extractErrorMessage(new Error('Plain failure'))).toBe('Plain failure');

        const container = document.createElement('div');
        document.body.appendChild(container);
        const handle = fixer.mountRegexAiFixPanel({
            container,
            mode: 'popup',
            getScript: () => ({ id: 'err-1', scriptName: 'Err', findRegex: '/a+/', replaceString: '' }),
            scriptType: SCRIPT_TYPES.GLOBAL,
            autoStart: false,
            requestDiagnosisFn: async () => {
                throw new Error('API request failed', { cause: new Error('429 Too Many Requests') });
            },
        });

        await handle.runDiagnosis();
        expect(container.textContent).toContain('429 Too Many Requests');
        expect(container.textContent).not.toContain('API request failed');

        handle.destroy();
        container.remove();
    });

    test('passes persistGlobal for GLOBAL scope writes and prevents duplicate Apply & reload from overwriting original backup', async () => {
        const globalScripts = [{ id: 'g-persist', scriptName: 'G', findRegex: '/old/g', replaceString: 'orig' }];
        mockGetScriptsByType.mockImplementation((type) => (type === SCRIPT_TYPES.GLOBAL ? globalScripts : []));

        await fixer.applyRegexScriptPatch({
            scriptId: 'g-persist',
            scriptType: SCRIPT_TYPES.GLOBAL,
            findRegex: '/new/g',
            replaceString: 'next',
        });

        expect(mockSaveScriptsByType).toHaveBeenCalledTimes(1);
        const saveOpts = mockSaveScriptsByType.mock.calls[0][2];
        expect(typeof saveOpts.persistGlobal).toBe('function');
        await saveOpts.persistGlobal();
        expect(mockSaveSettingsNow).toHaveBeenCalledTimes(1);

        // 编辑器内点击一次「应用并重载」后表单已与候选一致，禁止二次误点覆写原备份，改动后才重新启用
        const container = document.createElement('div');
        document.body.appendChild(container);
        const { createWorker } = createRealLogicWorkerFactory();
        const liveScript = {
            id: 'ed-dup',
            scriptName: 'Editor Script',
            findRegex: '/<tag>([\\s\\S]*?)<\\/tag>/g',
            replaceString: '[$1]',
            trimStrings: [],
        };
        const applyPatchFn = jest.fn(async ({ findRegex, replaceString }) => {
            const backup = fixer.saveRegexFixBackup({
                scriptId: liveScript.id,
                scope: SCRIPT_TYPES.GLOBAL,
                scriptName: liveScript.scriptName,
                findRegex: liveScript.findRegex,
                replaceString: liveScript.replaceString,
            });
            return { ok: true, backup, updatedScript: { ...liveScript, findRegex, replaceString } };
        });

        const handle = fixer.mountRegexAiFixPanel({
            container,
            mode: 'editor',
            getScript: () => liveScript,
            scriptType: SCRIPT_TYPES.GLOBAL,
            autoStart: false,
            requestDiagnosisFn: async () => JSON.stringify({
                diagnosis: '优化标签匹配。',
                findRegex: '/<tag>([^<]*)<\\/tag>/g',
                replaceString: '[$1]',
                notes: ['使用否定字符类'],
            }),
            verifySandboxFn: (args) => fixer.verifyCandidateInSandbox({ ...args, createWorker }),
            applyPatchFn,
            onApplySaved: ({ findRegex, replaceString }) => {
                liveScript.findRegex = findRegex;
                liveScript.replaceString = replaceString;
            },
        });

        await handle.runDiagnosis();
        const applyBtn = container.querySelector('.regex-ai-fix__btn-primary');
        const applyWrap = applyBtn.closest('.regex-ai-fix__btn-wrap');
        expect(applyBtn.disabled).toBe(false);

        applyBtn.click();
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(applyPatchFn).toHaveBeenCalledTimes(1);
        expect(applyBtn.disabled).toBe(true);
        expect(applyWrap.classList.contains('is-disabled')).toBe(true);
        expect(applyWrap.title).toContain('already applied');
        expect(fixer.getLatestRegexFixBackup('ed-dup', SCRIPT_TYPES.GLOBAL)?.findRegex).toBe('/<tag>([\\s\\S]*?)<\\/tag>/g');

        // 再次点击不会二次写回，原始备份保持不变
        applyBtn.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(applyPatchFn).toHaveBeenCalledTimes(1);
        expect(fixer.getLatestRegexFixBackup('ed-dup', SCRIPT_TYPES.GLOBAL)?.findRegex).toBe('/<tag>([\\s\\S]*?)<\\/tag>/g');

        // 用户修改编辑器内容并触发状态刷新后，按钮重新可用
        liveScript.findRegex = '/<tag>([^<]+)<\\/tag>/g';
        handle.refreshActionState();
        expect(applyBtn.disabled).toBe(false);
        expect(applyWrap.classList.contains('is-disabled')).toBe(false);

        handle.destroy();
        container.remove();
    });

    test('isolates concurrent runDiagnosis calls via runId so stale run finally does not clobber newer run', async () => {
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
            scriptType: SCRIPT_TYPES.GLOBAL,
            autoStart: false,
            requestDiagnosisFn,
            verifySandboxFn: (args) => fixer.verifyCandidateInSandbox({ ...args, createWorker }),
        });

        const run1 = handle.runDiagnosis();
        const run2 = handle.runDiagnosis();

        expect(signals).toHaveLength(2);
        expect(signals[0].aborted).toBe(true);
        expect(signals[1].aborted).toBe(false);

        // 旧请求晚到抛错结束，不应把新请求的 loading 覆盖为取消态，也不应清空新请求的 abortController
        deferreds[0].reject(new DOMException('Aborted', 'AbortError'));
        await run1;

        expect(container.querySelector('.regex-ai-fix__loading')).toBeTruthy();
        expect(container.querySelector('.regex-ai-fix__error')).toBeNull();

        // 新请求仍可正常完成并渲染结果
        deferreds[1].resolve(JSON.stringify({
            diagnosis: '第二次请求的结果。',
            findRegex: '/a/',
            replaceString: '',
            notes: ['run 2'],
        }));
        await run2;

        expect(container.textContent).toContain('第二次请求的结果。');
        expect(signals[1].aborted).toBe(false);

        handle.destroy();
        container.remove();
    });

    test('refreshes profiles before runDiagnosis and falls back to Current Main API when selected profile was deleted', async () => {
        fixer.saveAiFixProfileId('prof-1');
        const container = document.createElement('div');
        document.body.appendChild(container);
        const { createWorker } = createRealLogicWorkerFactory();

        const requestDiagnosisFn = jest.fn(async () => JSON.stringify({
            diagnosis: '回退主 API 成功。',
            findRegex: '/a/',
            replaceString: '',
            notes: [],
        }));

        const handle = fixer.mountRegexAiFixPanel({
            container,
            mode: 'popup',
            getScript: () => ({ id: 'prof-del', scriptName: 'Del', findRegex: '/a+/', replaceString: '', trimStrings: [] }),
            scriptType: SCRIPT_TYPES.GLOBAL,
            autoStart: false,
            requestDiagnosisFn,
            verifySandboxFn: (args) => fixer.verifyCandidateInSandbox({ ...args, createWorker }),
        });

        const selectEl = container.querySelector('.regex-ai-fix__profile-select');
        expect(selectEl.value).toBe('prof-1');

        // 面板打开期间该 Profile 被删除
        mockProfiles = [];
        await handle.runDiagnosis();

        expect(selectEl.value).toBe('');
        expect([...selectEl.options].map(o => o.value)).toEqual(['']);
        expect(fixer.getSavedAiFixProfileId()).toBe('');
        expect(requestDiagnosisFn).toHaveBeenCalledWith(expect.objectContaining({ profileId: '' }));

        handle.destroy();
        container.remove();
    });

    test('detects <2% catastrophic drop without baseline and revokes blob URL when Worker constructor throws', async () => {
        const longInput = 'x'.repeat(200);
        expect(fixer.detectCatastrophicOutputDrop(longInput, null, 'xx')).toBe(true); // 1% < 2%
        expect(fixer.detectCatastrophicOutputDrop(longInput, null, 'xxxxx')).toBe(false); // 2.5% >= 2%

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
                timeoutMs: 100,
            });
            expect(res.ok).toBe(false);
            expect(res.kind).toBe('worker_unavailable');
            expect(revokeSpy).toHaveBeenCalledWith('blob:mock-worker-url');
        } finally {
            globalThis.Worker = origWorker;
            URL.createObjectURL = origCreateObjectURL;
            URL.revokeObjectURL = origRevokeObjectURL;
        }
    });

    test('mounts actions into external footerContainer without inner footer and keeps primary Apply button persistent across loading, error, and pass', async () => {
        const container = document.createElement('div');
        const footerContainer = document.createElement('div');
        document.body.appendChild(container);
        document.body.appendChild(footerContainer);
        const { createWorker } = createRealLogicWorkerFactory();

        let resolveDiagnosis;
        let callIndex = 0;
        const requestDiagnosisFn = jest.fn(() => {
            callIndex += 1;
            if (callIndex === 1) {
                return new Promise((resolve) => {
                    resolveDiagnosis = resolve;
                });
            }
            return Promise.reject(new Error('Network down'));
        });

        const handle = fixer.mountRegexAiFixPanel({
            container,
            footerContainer,
            mode: 'popup',
            getScript: () => ({ id: 'uf-1', scriptName: 'Unified', findRegex: '/a+/', replaceString: '', trimStrings: [] }),
            scriptType: SCRIPT_TYPES.GLOBAL,
            autoStart: false,
            requestDiagnosisFn,
            verifySandboxFn: (args) => fixer.verifyCandidateInSandbox({ ...args, createWorker }),
            onFillEditor: jest.fn(),
        });

        // 绝不在滚动容器内渲染重复的 .regex-ai-fix__footer
        expect(container.querySelector('.regex-ai-fix__footer')).toBeNull();

        const applyWrap = footerContainer.querySelector('.regex-ai-fix__btn-wrap--primary:not(.displayNone)');
        const applyBtn = footerContainer.querySelector('.regex-ai-fix__btn-primary');
        expect(applyWrap).toBeTruthy();
        expect(applyBtn).toBeTruthy();
        expect(applyBtn.classList.contains('displayNone')).toBe(false);
        expect(applyBtn.disabled).toBe(true);

        // 诊断进行中：主按钮保持可见但禁用并显示等待提示
        const runPromise = handle.runDiagnosis();
        expect(applyBtn.classList.contains('displayNone')).toBe(false);
        expect(applyBtn.disabled).toBe(true);
        expect(applyWrap.title).toContain('Waiting for AI diagnosis');

        // 诊断成功通过沙箱：主按钮立即可点
        resolveDiagnosis(JSON.stringify({
            diagnosis: '优化完成。',
            findRegex: '/a/',
            replaceString: '',
            notes: ['linear'],
        }));
        await runPromise;

        expect(applyBtn.classList.contains('displayNone')).toBe(false);
        expect(applyBtn.disabled).toBe(false);
        expect(footerContainer.querySelector('.regex-ai-fix__btn-secondary').classList.contains('displayNone')).toBe(false);

        // 再次诊断失败：主按钮仍常驻不消失但恢复禁用态
        await handle.runDiagnosis();
        expect(applyBtn.classList.contains('displayNone')).toBe(false);
        expect(applyBtn.disabled).toBe(true);
        expect(applyWrap.title).toContain('Run AI diagnosis');

        handle.destroy();
        expect(footerContainer.innerHTML).toBe('');
        container.remove();
        footerContainer.remove();
    });

    test('mounts read-only Copy button as persistent primary action inside external footerContainer', async () => {
        const container = document.createElement('div');
        const footerContainer = document.createElement('div');
        document.body.appendChild(container);
        document.body.appendChild(footerContainer);
        const { createWorker } = createRealLogicWorkerFactory();

        const handle = fixer.mountRegexAiFixPanel({
            container,
            footerContainer,
            mode: 'popup',
            getScript: () => ({ id: 'uf-ro', scriptName: 'RO', findRegex: '/a+/', replaceString: '', trimStrings: [] }),
            scriptType: SCRIPT_TYPE_UNKNOWN,
            readOnly: true,
            runtimeOwner: 'ext-ro',
            autoStart: false,
            requestDiagnosisFn: async () => JSON.stringify({
                diagnosis: '只读脚本优化。',
                findRegex: '/a/',
                replaceString: '',
                notes: [],
            }),
            verifySandboxFn: (args) => fixer.verifyCandidateInSandbox({ ...args, createWorker }),
        });

        expect(container.querySelector('.regex-ai-fix__footer')).toBeNull();
        const copyBtn = footerContainer.querySelector('.regex-ai-fix__btn-copy');
        const applyBtn = footerContainer.querySelector('.regex-ai-fix__btn-primary');
        expect(applyBtn.classList.contains('displayNone')).toBe(true);
        expect(copyBtn.classList.contains('regex-ai-fix__btn-copy-primary')).toBe(true);
        expect(copyBtn.classList.contains('displayNone')).toBe(false);
        expect(copyBtn.disabled).toBe(true);

        await handle.runDiagnosis();
        expect(copyBtn.disabled).toBe(false);

        handle.destroy();
        expect(footerContainer.innerHTML).toBe('');
        container.remove();
        footerContainer.remove();
    });

    test('shows Syntax error and Auto-retried (still failed) without fake 0.1ms speed chip after double syntax failure, and places editor close button directly in header', async () => {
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
                diagnosis: '返回了未闭合字符类的语法错误。',
                findRegex: '/([unclosed/g',
                replaceString: '',
                notes: ['bad syntax'],
            }),
            verifySandboxFn: (args) => fixer.verifyCandidateInSandbox({ ...args, createWorker }),
        });

        await handle.runDiagnosis();

        const metricsText = container.querySelector('.regex-ai-fix__metrics')?.textContent || '';
        expect(metricsText).toContain('Syntax error');
        expect(metricsText).toContain('Auto-retried (still failed)');
        expect(metricsText).not.toContain('0.1ms');
        expect(metricsText).not.toContain('→');

        // 编辑器模式关闭按钮直挂在 header 下（非 controlsGroup），保证 390px 窄屏与标题同行不落单
        const closeBtn = container.querySelector('.regex-ai-fix__close-btn');
        expect(closeBtn).toBeTruthy();
        expect(closeBtn.parentElement?.classList.contains('regex-ai-fix__header')).toBe(true);
        expect(container.querySelector('.regex-ai-fix__controls')?.contains(closeBtn)).toBe(false);

        handle.destroy();
        container.remove();
    });
});
