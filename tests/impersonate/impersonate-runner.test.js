import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import {
    BUILTIN_PRESET_REFS,
    clearBuiltinPresetCache,
    ensureBuiltinPresetLoaded,
} from '../../public/scripts/lib/builtin-presets.js';
import { flattenImpersonateWorldInfo } from '../../public/scripts/impersonate-core.js';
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

function createHarness(overrides = {}) {
    const textareaHistory = [];
    let currentTextarea = 'existing draft';
    const errors = [];
    const readyEvents = [];
    let epoch = 1;
    const generateTaskCalls = [];
    const generateTaskStreamCalls = [];

    const context = {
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
            return { assistantText: 'Traveler: I step closer to the pier.' };
        },
        generateTaskStream: (opts) => {
            generateTaskStreamCalls.push(opts);
            return {
                stream: (async function* () {
                    yield { type: 'reasoning', delta: 'internal thinking should never show' };
                    yield { type: 'text', delta: 'I step ' };
                    yield { type: 'text', delta: 'closer.' };
                })(),
                result: Promise.resolve({ assistantText: 'I step closer.' }),
            };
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

    const openAiRuntime = {
        oai_settings: oaiSettings,
        openai_settings: [
            { openai_max_context: 64000, openai_max_tokens: 1024, stream_openai: false },
            { openai_max_context: 64000, openai_max_tokens: 1024, stream_openai: true },
        ],
        openai_setting_names: { Default: 0, StreamPreset: 1 },
        ...(overrides.openAiRuntime || {}),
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
        openAiRuntime,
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
        },
        emitImpersonateReady: async (text) => {
            readyEvents.push(text);
        },
        resolveModelCapabilities: overrides.resolveModelCapabilities,
        fetchImpl: overrides.fetchImpl ?? makeFetchForPluginOnly(),
    };

    return {
        args,
        context,
        textareaHistory,
        getTextarea: () => currentTextarea,
        errors,
        readyEvents,
        generateTaskCalls,
        generateTaskStreamCalls,
        bumpEpoch: () => { epoch += 1; },
    };
}

describe('runIsolatedImpersonate', () => {
    beforeEach(() => {
        clearBuiltinPresetCache();
    });

    test('runs non-streaming built-in plugin-only task, cleans output, writes textarea, and emits IMPERSONATE_READY', async () => {
        const h = createHarness({ quietPrompt: 'Check the lantern carefully.' });
        const result = await runIsolatedImpersonate(h.args);

        expect(h.errors).toEqual([]);
        expect(h.generateTaskStreamCalls).toHaveLength(0);
        expect(h.generateTaskCalls).toHaveLength(1);
        const call = h.generateTaskCalls[0];
        expect(call.llmPresetName).toBe(BUILTIN_PRESET_REFS.pluginOnly);
        expect(call.apiPresetName).toBe('');
        expect(call.worldInfoSource).toBe('chat');
        expect(call.worldInfoType).toBe('impersonate');
        expect(call.includeCharacterCard).toBe(true);
        expect(call.postActivationHook).toBe(flattenImpersonateWorldInfo);
        expect(call.taskMessages).toHaveLength(2);
        expect(call.taskMessages[0].role).toBe('system');
        expect(call.taskMessages[0].substituteMacros).toBe(false);
        expect(call.taskMessages[1].content).toContain('[Seraphina]: The lantern flickers near the pier.');
        expect(call.taskMessages[1].content).toContain('<direction>\nCheck the lantern carefully.\n</direction>');
        expect(result).toBe('I step closer to the pier.');
        expect(h.getTextarea()).toBe('I step closer to the pier.');
        expect(h.readyEvents).toEqual(['I step closer to the pier.']);
    });

    test('streams text deltas while ignoring reasoning deltas when preset & model support streaming', async () => {
        const h = createHarness({
            impersonate: { llm_preset: 'StreamPreset' },
            resolveModelCapabilities: () => ({ streaming: true }),
        });

        const result = await runIsolatedImpersonate(h.args);

        expect(h.errors).toEqual([]);
        expect(h.generateTaskCalls).toHaveLength(0);
        expect(h.generateTaskStreamCalls).toHaveLength(1);
        expect(h.textareaHistory[0]).toBe('I step');
        expect(h.textareaHistory.some(val => val.includes('internal thinking'))).toBe(false);
        expect(h.textareaHistory).toContain('I step');
        expect(h.getTextarea()).toBe('I step closer.');
        expect(result).toBe('I step closer.');
        expect(h.readyEvents).toEqual(['I step closer.']);
    });

    test('uses non-streaming generateTask when model capability reports streaming: false even if preset has stream_openai: true', async () => {
        const h = createHarness({
            impersonate: { llm_preset: 'StreamPreset' },
            resolveModelCapabilities: () => ({ streaming: false }),
        });

        const result = await runIsolatedImpersonate(h.args);

        expect(h.errors).toEqual([]);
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
                characterId: 2, // stale/peeked muted member must NOT leak via includeCharacterCard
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

    test('preserves partial streamed text on user abort without error toast or IMPERSONATE_READY', async () => {
        const abortController = new AbortController();
        const h = createHarness({
            impersonate: { llm_preset: 'StreamPreset' },
            signal: abortController.signal,
            resolveModelCapabilities: () => ({ streaming: true }),
            context: {
                generateTaskStream: () => {
                    const abortErr = Object.assign(new Error('request aborted'), { name: 'AbortError', code: 'aborted' });
                    return {
                        stream: (async function* () {
                            yield { type: 'text', delta: 'Partial reply' };
                            abortController.abort();
                            throw abortErr;
                        })(),
                        result: Promise.reject(abortErr),
                    };
                },
            },
        });

        const res = await runIsolatedImpersonate(h.args);

        expect(res).toBe('');
        expect(h.getTextarea()).toBe('Partial reply');
        expect(h.errors).toEqual([]);
        expect(h.readyEvents).toEqual([]);
    });

    test('ignores late response after chat switch (stale epoch)', async () => {
        let bump;
        const h = createHarness({
            context: {
                generateTask: async () => {
                    bump();
                    return { assistantText: 'Should not land in new chat' };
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

    test('streaming error before first delta preserves existing textarea draft', async () => {
        const h = createHarness({
            impersonate: { llm_preset: 'StreamPreset' },
            resolveModelCapabilities: () => ({ streaming: true }),
            context: {
                generateTaskStream: () => {
                    const err = new Error('stream handshake failed');
                    return {
                        stream: (async function* () {
                            throw err;
                        })(),
                        result: Promise.reject(err),
                    };
                },
            },
        });

        await runIsolatedImpersonate(h.args);

        expect(h.errors[0]).toContain('stream handshake failed');
        expect(h.getTextarea()).toBe('existing draft');
        expect(h.readyEvents).toEqual([]);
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
            resolveModelCapabilities: () => ({ streaming: false }),
            openAiRuntime: {
                oai_settings: {
                    chat_completion_source: 'openai',
                    openai_max_context: 1000,
                    openai_max_tokens: 100,
                    stream_openai: false,
                },
                openai_settings: [{
                    openai_max_context: 600,
                    openai_max_tokens: 100,
                    stream_openai: false,
                }],
                openai_setting_names: { StreamPreset: 0 },
            },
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
        // Token counter = text.length so 500 budget minus ~400 overhead leaves room only for NEWEST_FLOOR.
        h.args.getTokenCountAsync = async (text) => String(text || '').length;

        await runIsolatedImpersonate(h.args);

        expect(resolveWorldInfoForMessages).toHaveBeenCalledTimes(1);
        const call = h.generateTaskCalls[0];
        expect(call.runtimeWorldInfo.worldInfoAfterEntries).toEqual([largeCorePacket.trim(), 'EM memory']);
        expect(call.taskMessages[1].content).toContain('NEWEST_FLOOR');
        expect(call.taskMessages[1].content).not.toContain('OLD_FLOOR_SHOULD_TRIM');
    });
});
