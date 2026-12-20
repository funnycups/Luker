import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import {
    BUILTIN_PRESET_IDS,
    BUILTIN_PRESET_REFS,
    clearBuiltinPresetCache,
    ensureBuiltinPresetLoaded,
    isCurrentPresetSentinel,
    resolvePluginPresetRef,
} from '../../public/scripts/lib/builtin-presets.js';
import {
    IMPERSONATE_REPLY_TOOL_NAME,
    buildImpersonateTools,
    flattenImpersonateWorldInfo,
} from '../../public/scripts/impersonate-core.js';
import { runIsolatedImpersonate } from '../../public/scripts/impersonate.js';

function makeFetchForPluginOnly(overrides = {}) {
    const body = {
        openai_max_context: 128000,
        openai_max_tokens: 2048,
        stream_openai: false,
        prompts: [],
        prompt_order: [],
        ...overrides,
    };
    return async () => ({
        ok: true,
        status: 200,
        json: async () => body,
    });
}

function makeToolResult(replies, assistantText = 'Sure, here is a draft:') {
    return {
        assistantText,
        toolCalls: [
            {
                name: IMPERSONATE_REPLY_TOOL_NAME,
                args: { replies },
            },
        ],
    };
}

function createHarness(overrides = {}) {
    const textareaHistory = [];
    let currentTextarea = 'existing draft';
    const errors = [];
    const readyEvents = [];
    const lifecycleOrder = [];
    let epoch = 1;
    let focusCount = 0;
    let sendCount = 0;
    let leaseActive = false;
    let leaseEnterCount = 0;
    let leaseExitCount = 0;
    const generateTaskCalls = [];
    const generateTaskStreamCalls = [];
    const pickerCalls = [];

    const resolveTaskAi = jest.fn(({
        role = 'auxiliary',
        ownConnection = '',
        ownPreset = '',
        defaultBuiltin,
    } = {}) => {
        const ownConn = String(ownConnection || '').trim();
        const ownPre = String(ownPreset || '').trim();
        const defaultId = String(defaultBuiltin || '').trim() || (role === 'main' ? BUILTIN_PRESET_IDS.agentDirector : BUILTIN_PRESET_IDS.pluginOnly);
        const llmPresetName = ownPre
            ? (isCurrentPresetSentinel(ownPre) ? '' : resolvePluginPresetRef(ownPre, { defaultBuiltin: defaultId }))
            : resolvePluginPresetRef('', { defaultBuiltin: defaultId });
        return {
            apiPresetName: ownConn,
            llmPresetName,
            connectionSource: ownConn ? 'own' : 'main',
            presetSource: ownPre ? 'own' : 'builtin',
        };
    });

    const context = {
        resolveTaskAi,
        chat: [
            { name: 'Seraphina', is_user: false, mes: 'The lantern flickers near the pier.' },
        ],
        characters: [
            { avatar: 'seraphina.png', name: 'Seraphina', description: 'Lantern keeper', personality: 'Wary', scenario: 'Harbor' },
        ],
        groups: [],
        characterId: 0,
        groupId: null,
        name1: 'Traveler',
        name2: 'Seraphina',
        connectionProfiles: {
            list: () => [{ name: 'FastCC', api: 'openai', model: 'gpt-4o' }],
            resolve: ({ profileName }) => (profileName === 'FastCC'
                ? { requestApi: 'openai', apiSettingsOverride: { chat_completion_source: 'openai', openai_model: 'gpt-4o' } }
                : { requestApi: 'openai', apiSettingsOverride: null }),
        },
        getPresetManager: () => ({
            getAllPresets: () => ['Default', 'StreamPreset'],
            ensurePresetHydrated: async () => {},
            getStoredPreset: (name) => (name === 'StreamPreset'
                ? { openai_max_context: 64000, openai_max_tokens: 1024, stream_openai: true }
                : { openai_max_context: 64000, openai_max_tokens: 1024, stream_openai: false }),
        }),
        readPluginFloors: () => [
            { sourceIndex: 0, is_user: false, mesCooked: 'The lantern flickers near the pier.' },
        ],
        generateTask: async (opts) => {
            generateTaskCalls.push(opts);
            return makeToolResult([
                { label: 'Direct', text: 'Traveler: I step closer to the pier.' },
            ]);
        },
        generateTaskStream: (opts) => {
            generateTaskStreamCalls.push(opts);
            throw new Error('generateTaskStream should not be called by tool-based impersonate');
        },
        ...(overrides.context || {}),
    };

    const oaiSettings = {
        chat_completion_source: 'openai',
        openai_model: 'gpt-4o',
        openai_max_context: 64000,
        openai_max_tokens: 1024,
        stream_openai: false,
        ...(overrides.oaiSettings || {}),
    };

    const powerUser = {
        persona_description: 'Curious wanderer',
        ...(overrides.powerUser || {}),
        impersonate: {
            api_preset: '',
            llm_preset: '',
            prompt: '',
            ...(overrides.impersonate || {}),
        },
    };

    const args = {
        context,
        quietPrompt: overrides.quietPrompt ?? '',
        signal: overrides.signal,
        genEpoch: overrides.genEpoch ?? 1,
        getChatTransitionEpoch: () => epoch,
        mainApi: overrides.mainApi ?? 'openai',
        oaiSettings,
        powerUser,
        cleanUpMessage: ({ getMessage }) => String(getMessage || '').replace(/^Traveler:\s*/, '').trim(),
        getStoppingStrings: () => ['\nSeraphina:'],
        getTokenCountAsync: async (text) => String(text || '').length,
        substituteParams: (text, opts = {}) => {
            const name2 = opts.name2Override ?? context.name2 ?? '';
            return String(text || '')
                .replaceAll('{{user}}', context.name1)
                .replaceAll('{{char}}', name2)
                .replaceAll('{{charIfNotGroup}}', name2 || 'Group');
        },
        notifyError: (msg) => errors.push(msg),
        setTextareaValue: (val) => {
            currentTextarea = val;
            textareaHistory.push(val);
            lifecycleOrder.push(`textarea:${val}`);
        },
        focusTextarea: () => {
            focusCount += 1;
            lifecycleOrder.push('focus');
        },
        emitImpersonateReady: async (text) => {
            readyEvents.push(text);
            lifecycleOrder.push(`ready:${text}`);
        },
        runInGenerationLease: async (fn) => {
            leaseEnterCount += 1;
            leaseActive = true;
            lifecycleOrder.push('lease:enter');
            try {
                return await fn();
            } finally {
                leaseActive = false;
                leaseExitCount += 1;
                lifecycleOrder.push('lease:exit');
            }
        },
        canSendImmediately: overrides.canSendImmediately ?? (() => true),
        sendMessage: async () => {
            sendCount += 1;
            lifecycleOrder.push(`send:leaseActive=${leaseActive}`);
        },
        pickCandidate: async (pickerArgs) => {
            pickerCalls.push({ ...pickerArgs, leaseActiveAtOpen: leaseActive });
            lifecycleOrder.push(`picker:leaseActive=${leaseActive}`);
            if (typeof overrides.pickCandidate === 'function') {
                return await overrides.pickCandidate(pickerArgs);
            }
            return { action: 'fill', text: pickerArgs.candidates[0].text };
        },
        fetchImpl: overrides.fetchImpl ?? makeFetchForPluginOnly(),
    };

    return {
        args,
        context,
        textareaHistory,
        getTextarea: () => currentTextarea,
        errors,
        readyEvents,
        lifecycleOrder,
        getFocusCount: () => focusCount,
        getSendCount: () => sendCount,
        getLeaseEnterCount: () => leaseEnterCount,
        getLeaseExitCount: () => leaseExitCount,
        isLeaseActive: () => leaseActive,
        generateTaskCalls,
        generateTaskStreamCalls,
        pickerCalls,
        bumpEpoch: () => { epoch += 1; },
    };
}

describe('runIsolatedImpersonate', () => {
    beforeEach(() => {
        clearBuiltinPresetCache();
    });

    test('dispatches tool-based generateTask, ignores prose preamble, fills single reply directly without picker, and emits IMPERSONATE_READY', async () => {
        const h = createHarness({ quietPrompt: 'Check the lantern carefully.' });
        const result = await runIsolatedImpersonate(h.args);

        expect(h.errors).toEqual([]);
        expect(h.context.resolveTaskAi).toHaveBeenCalledWith({
            role: 'main',
            ownConnection: '',
            ownPreset: '',
            defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
        });
        expect(h.generateTaskStreamCalls).toHaveLength(0);
        expect(h.generateTaskCalls).toHaveLength(1);
        expect(h.pickerCalls).toHaveLength(0);

        const call = h.generateTaskCalls[0];
        expect(call.llmPresetName).toBe(BUILTIN_PRESET_REFS.pluginOnly);
        expect(call.apiPresetName).toBe('');
        expect(call.worldInfoSource).toBe('chat');
        expect(call.worldInfoType).toBe('impersonate');
        expect(call.includeCharacterCard).toBe(true);
        expect(call.postActivationHook).toBe(flattenImpersonateWorldInfo);
        expect(call.tools).toEqual(buildImpersonateTools());
        expect(call.toolChoice).toBe('auto');
        expect(call.functionCallMode).toBe('auto');
        expect(call.functionCallOptions).toEqual({
            protocolStyle: 'json_schema',
            requiredFunctionName: IMPERSONATE_REPLY_TOOL_NAME,
        });
        expect(call.taskMessages).toHaveLength(2);
        expect(call.taskMessages[0].role).toBe('system');
        expect(call.taskMessages[0].substituteMacros).toBe(false);
        expect(call.taskMessages[1].content).toContain('[Seraphina]: The lantern flickers near the pier.');
        expect(call.taskMessages[1].content).toContain('<direction>\nCheck the lantern carefully.\n</direction>');
        expect(call.taskMessages[1].content).toContain(IMPERSONATE_REPLY_TOOL_NAME);

        expect(result).toBe('I step closer to the pier.');
        expect(h.getTextarea()).toBe('I step closer to the pier.');
        expect(h.readyEvents).toEqual(['I step closer to the pier.']);
        expect(h.getSendCount()).toBe(0);
    });

    test('skips picker when duplicate and empty replies collapse to a single unique candidate', async () => {
        const h = createHarness({
            context: {
                generateTask: async () => makeToolResult([
                    { label: 'Blank', text: 'Traveler:   ' },
                    { label: '', text: 'Traveler: Hold steady.' },
                    { label: 'Calm', text: 'Hold steady.' },
                ]),
            },
        });

        const result = await runIsolatedImpersonate(h.args);

        expect(h.errors).toEqual([]);
        expect(h.pickerCalls).toHaveLength(0);
        expect(result).toBe('Hold steady.');
        expect(h.getTextarea()).toBe('Hold steady.');
        expect(h.readyEvents).toEqual(['Hold steady.']);
    });

    test('exits generation lease before opening picker for 2+ candidates, forwards signal, and handles Fill input', async () => {
        const abortController = new AbortController();
        const h = createHarness({
            signal: abortController.signal,
            context: {
                generateTask: async () => makeToolResult([
                    { label: 'Cautious', text: 'Traveler: Stay back from the lantern.' },
                    { label: 'Direct', text: 'Traveler: Hand me that lantern.' },
                ]),
            },
            pickCandidate: async (pickerArgs) => ({ action: 'fill', text: pickerArgs.candidates[1].text }),
        });

        const result = await runIsolatedImpersonate(h.args);

        expect(h.errors).toEqual([]);
        expect(h.getLeaseEnterCount()).toBe(1);
        expect(h.getLeaseExitCount()).toBe(1);
        expect(h.isLeaseActive()).toBe(false);
        expect(h.pickerCalls).toHaveLength(1);
        expect(h.pickerCalls[0].leaseActiveAtOpen).toBe(false);
        expect(h.pickerCalls[0].signal).toBe(abortController.signal);
        expect(h.pickerCalls[0].allowSend).toBe(true);
        expect(h.pickerCalls[0].candidates).toEqual([
            { label: 'Cautious', text: 'Stay back from the lantern.' },
            { label: 'Direct', text: 'Hand me that lantern.' },
        ]);
        expect(h.lifecycleOrder).toEqual([
            'lease:enter',
            'lease:exit',
            'picker:leaseActive=false',
            'textarea:Hand me that lantern.',
            'ready:Hand me that lantern.',
            'focus',
        ]);
        expect(result).toBe('Hand me that lantern.');
        expect(h.getFocusCount()).toBe(1);
        expect(h.getSendCount()).toBe(0);
    });

    test('handles Fill & send outside the finished generation lease by filling textarea, awaiting IMPERSONATE_READY, then invoking sendMessage', async () => {
        const h = createHarness({
            context: {
                generateTask: async () => makeToolResult([
                    { label: 'Gentle', text: 'Traveler: Take your time.' },
                    { label: 'Firm', text: 'Traveler: Answer me now.' },
                ]),
            },
            pickCandidate: async (pickerArgs) => ({ action: 'send', text: pickerArgs.candidates[0].text }),
        });

        const result = await runIsolatedImpersonate(h.args);

        expect(h.errors).toEqual([]);
        expect(h.lifecycleOrder).toEqual([
            'lease:enter',
            'lease:exit',
            'picker:leaseActive=false',
            'textarea:Take your time.',
            'ready:Take your time.',
            'send:leaseActive=false',
        ]);
        expect(result).toBe('Take your time.');
        expect(h.getSendCount()).toBe(1);
        expect(h.getFocusCount()).toBe(0);
    });

    test('preserves existing textarea when picker is cancelled or chat switches while picker is open', async () => {
        const cancelled = createHarness({
            context: {
                generateTask: async () => makeToolResult([
                    { label: 'A', text: 'Draft one.' },
                    { label: 'B', text: 'Draft two.' },
                ]),
            },
            pickCandidate: async () => ({ action: 'cancel' }),
        });

        expect(await runIsolatedImpersonate(cancelled.args)).toBe('');
        expect(cancelled.getTextarea()).toBe('existing draft');
        expect(cancelled.readyEvents).toEqual([]);
        expect(cancelled.getSendCount()).toBe(0);

        let bump;
        const staleWhilePicking = createHarness({
            context: {
                generateTask: async () => makeToolResult([
                    { label: 'A', text: 'Draft one.' },
                    { label: 'B', text: 'Draft two.' },
                ]),
            },
            pickCandidate: async () => {
                bump();
                return { action: 'send', text: 'Draft one.' };
            },
        });
        bump = staleWhilePicking.bumpEpoch;

        expect(await runIsolatedImpersonate(staleWhilePicking.args)).toBe('');
        expect(staleWhilePicking.getTextarea()).toBe('existing draft');
        expect(staleWhilePicking.readyEvents).toEqual([]);
        expect(staleWhilePicking.getSendCount()).toBe(0);
    });

    test('propagates allowSend: false during active chat-input slash commands and blocks sending', async () => {
        const h = createHarness({
            canSendImmediately: () => false,
            context: {
                generateTask: async () => makeToolResult([
                    { label: 'A', text: 'Option A.' },
                    { label: 'B', text: 'Option B.' },
                ]),
            },
            pickCandidate: async (pickerArgs) => ({ action: 'send', text: pickerArgs.candidates[0].text }),
        });

        const result = await runIsolatedImpersonate(h.args);

        expect(h.pickerCalls[0].allowSend).toBe(false);
        expect(result).toBe('Option A.');
        expect(h.getTextarea()).toBe('Option A.');
        expect(h.getSendCount()).toBe(0);
        expect(h.getFocusCount()).toBe(1);
    });

    test('fails fast without retry or assistantText fallback when model omits tool call or returns empty replies', async () => {
        const plainTextOnly = createHarness({
            context: {
                generateTask: async (opts) => {
                    plainTextOnly.generateTaskCalls.push(opts);
                    return { assistantText: 'Plain text that must never leak into textarea.', toolCalls: [] };
                },
            },
        });

        expect(await runIsolatedImpersonate(plainTextOnly.args)).toBe('');
        expect(plainTextOnly.generateTaskCalls).toHaveLength(1);
        expect(plainTextOnly.errors).toHaveLength(1);
        expect(plainTextOnly.errors[0]).toMatch(/reply tool/i);
        expect(plainTextOnly.getTextarea()).toBe('existing draft');
        expect(plainTextOnly.readyEvents).toEqual([]);

        const emptyReplies = createHarness({
            context: {
                generateTask: async () => makeToolResult([{ label: 'Blank', text: '   ' }]),
            },
        });

        expect(await runIsolatedImpersonate(emptyReplies.args)).toBe('');
        expect(emptyReplies.errors).toHaveLength(1);
        expect(emptyReplies.errors[0]).toMatch(/no usable replies/i);
        expect(emptyReplies.getTextarea()).toBe('existing draft');
        expect(emptyReplies.readyEvents).toEqual([]);
    });

    test('always dispatches via generateTask even when resolved preset has stream_openai: true', async () => {
        const h = createHarness({
            impersonate: { llm_preset: 'StreamPreset' },
        });

        const result = await runIsolatedImpersonate(h.args);

        expect(h.errors).toEqual([]);
        expect(h.context.resolveTaskAi).toHaveBeenCalledWith({
            role: 'main',
            ownConnection: '',
            ownPreset: 'StreamPreset',
            defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
        });
        expect(h.generateTaskStreamCalls).toHaveLength(0);
        expect(h.generateTaskCalls).toHaveLength(1);
        expect(result).toBe('I step closer to the pier.');
    });

    test('builds <group_characters> and substitutes {{char}} with active group members without mutating characterId', async () => {
        const substituteSpy = jest.fn((text, opts = {}) => {
            const name2 = opts.name2Override ?? '';
            return String(text || '')
                .replaceAll('{{user}}', 'Traveler')
                .replaceAll('{{char}}', name2)
                .replaceAll('{{charIfNotGroup}}', name2);
        });

        const h = createHarness({
            impersonate: { prompt: 'Reply as {{user}} to {{char}} only.' },
            powerUser: { persona_description: 'Harbor watchman.' },
            context: {
                characterId: 2,
                groupId: 'grp-1',
                name2: '',
                groups: [{
                    id: 'grp-1',
                    members: ['alice.png', 'bob.png', 'muted.png'],
                    disabled_members: ['muted.png'],
                    generation_mode: 0,
                }],
                characters: [
                    { avatar: 'alice.png', name: 'Alice', description: 'Alchemist', personality: 'Sharp', scenario: 'Dock' },
                    { avatar: 'bob.png', name: 'Bob', description: 'Guard', personality: 'Blunt', scenario: '' },
                    { avatar: 'muted.png', name: 'Muted', description: 'Hidden', personality: '', scenario: '' },
                ],
                chat: [{ name: 'Alice', is_user: false, mes: 'Pass me the flask.' }],
                readPluginFloors: () => [{ sourceIndex: 0, is_user: false, mesCooked: 'Pass me the flask.' }],
            },
        });
        h.args.substituteParams = substituteSpy;

        await runIsolatedImpersonate(h.args);

        expect(h.context.characterId).toBe(2);
        expect(substituteSpy).toHaveBeenCalledWith(
            'Reply as {{user}} to {{char}} only.',
            expect.objectContaining({ skipSideEffects: true, name2Override: 'Alice, Bob' }),
        );
        const call = h.generateTaskCalls[0];
        expect(call.includeCharacterCard).toBe(false);
        expect(call.taskMessages[0].content).toBe('Reply as Traveler to Alice, Bob only.');
        expect(call.taskMessages[1].content).toContain('<user_persona>\nHarbor watchman.\n</user_persona>');
        expect(call.taskMessages[1].content).toContain('<group_characters>');
        expect(call.taskMessages[1].content).toContain('### Alice');
        expect(call.taskMessages[1].content).toContain('### Bob');
        expect(call.taskMessages[1].content).not.toContain('Muted');
    });

    test('notifies actionable errors and does not touch textarea on non-CC API, missing profile/preset, or LLM error', async () => {
        const nonCc = createHarness({ mainApi: 'kobold' });
        await runIsolatedImpersonate(nonCc.args);
        expect(nonCc.errors).toHaveLength(1);
        expect(nonCc.errors[0]).toMatch(/Chat Completion/i);
        expect(nonCc.getTextarea()).toBe('existing draft');
        expect(nonCc.readyEvents).toEqual([]);

        const missingProfile = createHarness({ impersonate: { api_preset: 'GhostCC' } });
        await runIsolatedImpersonate(missingProfile.args);
        expect(missingProfile.errors[0]).toContain('GhostCC');
        expect(missingProfile.generateTaskCalls).toHaveLength(0);

        const missingPreset = createHarness({ impersonate: { llm_preset: 'GhostPreset' } });
        await runIsolatedImpersonate(missingPreset.args);
        expect(missingPreset.errors[0]).toContain('GhostPreset');
        expect(missingPreset.generateTaskCalls).toHaveLength(0);

        const llmFail = createHarness({
            context: {
                generateTask: async () => { throw new Error('upstream 500'); },
            },
        });
        await runIsolatedImpersonate(llmFail.args);
        expect(llmFail.errors[0]).toContain('upstream 500');
        expect(llmFail.getTextarea()).toBe('existing draft');
        expect(llmFail.readyEvents).toEqual([]);
    });

    test('preserves existing textarea on user abort without error toast or IMPERSONATE_READY', async () => {
        const abortController = new AbortController();
        const h = createHarness({
            signal: abortController.signal,
            context: {
                generateTask: async () => {
                    abortController.abort();
                    throw Object.assign(new Error('request aborted'), { name: 'AbortError', code: 'aborted' });
                },
            },
        });

        const res = await runIsolatedImpersonate(h.args);

        expect(res).toBe('');
        expect(h.getTextarea()).toBe('existing draft');
        expect(h.errors).toEqual([]);
        expect(h.readyEvents).toEqual([]);
    });

    test('ignores late response after chat switch (stale epoch)', async () => {
        let bump;
        const h = createHarness({
            context: {
                generateTask: async () => {
                    bump();
                    return makeToolResult([{ text: 'Should not land in new chat' }]);
                },
            },
        });
        bump = h.bumpEpoch;

        const res = await runIsolatedImpersonate(h.args);

        expect(res).toBe('');
        expect(h.getTextarea()).toBe('existing draft');
        expect(h.readyEvents).toEqual([]);
    });

    test('hydrates built-in plugin-only preset when uncached', async () => {
        const fetchMock = jest.fn(makeFetchForPluginOnly());
        const h = createHarness({ fetchImpl: fetchMock });

        await runIsolatedImpersonate(h.args);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(await ensureBuiltinPresetLoaded(BUILTIN_PRESET_REFS.pluginOnly, { fetchImpl: fetchMock })).toBeTruthy();
    });

    test('pre-resolves runtimeWorldInfo once for budget overhead and forwards it to generateTask', async () => {
        const largeCorePacket = 'CORE_PACKET '.repeat(30);
        const resolveWorldInfoForMessages = jest.fn(async (_msgs, opts) => {
            expect(opts.type).toBe('impersonate');
            expect(opts.fallbackToCurrentChat).toBe(true);
            return opts.postActivationHook({
                worldInfoBeforeEntries: [],
                worldInfoAfterEntries: [],
                worldInfoDepth: [{ depth: 9999, role: 'system', entries: [largeCorePacket] }],
                worldInfoExamples: [{ position: 0, content: 'EM memory' }],
                anBefore: [],
                anAfter: [],
            });
        });

        const h = createHarness({
            impersonate: { llm_preset: 'StreamPreset' },
            context: {
                resolveWorldInfoForMessages,
                getPresetManager: () => ({
                    getAllPresets: () => ['Default', 'StreamPreset'],
                    ensurePresetHydrated: async () => {},
                    getStoredPreset: () => ({
                        openai_max_context: 900,
                        openai_max_tokens: 100,
                        stream_openai: false,
                    }),
                }),
                chat: [
                    { name: 'Seraphina', is_user: false, mes: 'OLD_FLOOR_SHOULD_TRIM '.repeat(8) },
                    { name: 'Seraphina', is_user: false, mes: 'NEWEST_FLOOR' },
                ],
                readPluginFloors: () => [
                    { sourceIndex: 0, is_user: false, mesCooked: 'OLD_FLOOR_SHOULD_TRIM '.repeat(8) },
                    { sourceIndex: 1, is_user: false, mesCooked: 'NEWEST_FLOOR' },
                ],
            },
        });
        h.args.getTokenCountAsync = async (text) => String(text || '').length;

        await runIsolatedImpersonate(h.args);

        expect(resolveWorldInfoForMessages).toHaveBeenCalledTimes(1);
        const call = h.generateTaskCalls[0];
        expect(call.runtimeWorldInfo.worldInfoAfterEntries).toEqual([largeCorePacket.trim(), 'EM memory']);
        expect(call.taskMessages[1].content).toContain('NEWEST_FLOOR');
        expect(call.taskMessages[1].content).not.toContain('OLD_FLOOR_SHOULD_TRIM');
    });
});
