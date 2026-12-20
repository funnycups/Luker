import { describe, test, expect, jest } from '@jest/globals';
import {
    BUILTIN_PRESET_IDS,
    BUILTIN_PRESET_REFS,
    CURRENT_PRESET_SENTINEL,
    isCurrentPresetSentinel,
    resolvePluginPresetRef,
} from '../../public/scripts/lib/builtin-presets.js';
import { applyPluginLaneRegex } from '../../public/scripts/lib/plugin-prompt-regex.js';
import {
    buildClaudeTool,
    buildGeminiFunctionDeclaration,
} from '../../src/util.js';
import {
    IMPERSONATE_REPLY_TOOL_NAME,
    DEFAULT_IMPERSONATION_PROMPT,
    DEFAULT_IMPERSONATE_SETTINGS,
    normalizeImpersonateSettings,
    getEffectiveImpersonationPrompt,
    serializeImpersonationPromptOverride,
    resolveImpersonateTargets,
    flattenImpersonateWorldInfo,
    formatGroupCharactersBlock,
    buildImpersonateTranscript,
    buildImpersonateTools,
    buildImpersonateTaskMessages,
    extractImpersonateCandidates,
} from '../../public/scripts/impersonate-core.js';

describe('impersonate-core settings & prompt override', () => {
    test('normalizes missing, non-object, and partial settings', () => {
        expect(normalizeImpersonateSettings(null)).toEqual(DEFAULT_IMPERSONATE_SETTINGS);
        expect(normalizeImpersonateSettings(undefined)).toEqual(DEFAULT_IMPERSONATE_SETTINGS);
        expect(normalizeImpersonateSettings('bad')).toEqual(DEFAULT_IMPERSONATE_SETTINGS);
        expect(normalizeImpersonateSettings({
            api_preset: '  FastCC  ',
            llm_preset: '  MyPreset  ',
            prompt: '  Custom prompt with spaces  ',
        })).toEqual({
            api_preset: 'FastCC',
            llm_preset: 'MyPreset',
            prompt: '  Custom prompt with spaces  ',
        });
    });

    test('uses live DEFAULT_IMPERSONATION_PROMPT when override is empty and never shadows default on save', () => {
        expect(getEffectiveImpersonationPrompt({ prompt: '' })).toBe(DEFAULT_IMPERSONATION_PROMPT);
        expect(getEffectiveImpersonationPrompt({ prompt: '   \n  ' })).toBe(DEFAULT_IMPERSONATION_PROMPT);
        expect(getEffectiveImpersonationPrompt({ prompt: 'Write tersely.' })).toBe('Write tersely.');

        expect(serializeImpersonationPromptOverride('')).toBe('');
        expect(serializeImpersonationPromptOverride('   ')).toBe('');
        expect(serializeImpersonationPromptOverride(DEFAULT_IMPERSONATION_PROMPT)).toBe('');
        expect(serializeImpersonationPromptOverride(`  ${DEFAULT_IMPERSONATION_PROMPT}\n`)).toBe('');
        expect(serializeImpersonationPromptOverride('Keep it concise.')).toBe('Keep it concise.');
    });
});

function createTaskAiContext() {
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
    return { context: { resolveTaskAi }, resolveTaskAi };
}

describe('resolveImpersonateTargets', () => {
    test('delegates empty connection and preset to context.resolveTaskAi with main role and plugin-only default', () => {
        const { context, resolveTaskAi } = createTaskAiContext();
        expect(resolveImpersonateTargets({
            context,
            settings: { api_preset: '', llm_preset: '', prompt: '' },
            mainApi: 'openai',
            connectionProfiles: [],
            presetNames: ['Default'],
        })).toEqual({
            ok: true,
            apiPresetName: '',
            resolvedPresetRef: BUILTIN_PRESET_REFS.pluginOnly,
        });
        expect(resolveTaskAi).toHaveBeenCalledTimes(1);
        expect(resolveTaskAi).toHaveBeenCalledWith({
            role: 'main',
            ownConnection: '',
            ownPreset: '',
            defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
        });
    });

    test('resolves explicit current-preset sentinel and existing user preset via context.resolveTaskAi', () => {
        const { context, resolveTaskAi } = createTaskAiContext();
        expect(resolveImpersonateTargets({
            context,
            settings: { api_preset: '', llm_preset: CURRENT_PRESET_SENTINEL, prompt: '' },
            mainApi: 'openai',
            connectionProfiles: [],
            presetNames: ['Default'],
        })).toEqual({
            ok: true,
            apiPresetName: '',
            resolvedPresetRef: '',
        });
        expect(resolveTaskAi).toHaveBeenLastCalledWith({
            role: 'main',
            ownConnection: '',
            ownPreset: CURRENT_PRESET_SENTINEL,
            defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
        });

        expect(resolveImpersonateTargets({
            context,
            settings: { api_preset: '', llm_preset: 'MyPreset', prompt: '' },
            mainApi: 'openai',
            connectionProfiles: [],
            presetNames: ['Default', 'MyPreset'],
        })).toEqual({
            ok: true,
            apiPresetName: '',
            resolvedPresetRef: 'MyPreset',
        });

        expect(resolveImpersonateTargets({
            context,
            settings: { api_preset: '', llm_preset: 'mypreset', prompt: '' },
            mainApi: 'openai',
            connectionProfiles: [],
            presetNames: ['Default', 'MyPreset'],
        })).toEqual({
            ok: true,
            apiPresetName: '',
            resolvedPresetRef: 'MyPreset',
        });
    });

    test('fails loudly when configured user preset or built-in ref is missing', () => {
        const { context } = createTaskAiContext();
        expect(resolveImpersonateTargets({
            context,
            settings: { api_preset: '', llm_preset: 'DeletedPreset', prompt: '' },
            mainApi: 'openai',
            connectionProfiles: [],
            presetNames: ['Default'],
        })).toEqual({
            ok: false,
            code: 'missing_llm_preset',
            name: 'DeletedPreset',
        });

        expect(resolveImpersonateTargets({
            context,
            settings: { api_preset: '', llm_preset: 'luker:builtin:nonexistent', prompt: '' },
            mainApi: 'openai',
            connectionProfiles: [],
            presetNames: ['Default'],
        })).toEqual({
            ok: false,
            code: 'missing_llm_preset',
            name: 'luker:builtin:nonexistent',
        });
    });

    test('rejects non-Chat-Completion main API unless an explicit CC connection profile is selected', () => {
        const { context, resolveTaskAi } = createTaskAiContext();
        expect(resolveImpersonateTargets({
            context,
            settings: { api_preset: '', llm_preset: '', prompt: '' },
            mainApi: 'kobold',
            connectionProfiles: [{ name: 'MyCC' }],
            presetNames: ['Default'],
        })).toEqual({
            ok: false,
            code: 'non_cc_api',
        });

        expect(resolveImpersonateTargets({
            context,
            settings: { api_preset: 'MyCC', llm_preset: '', prompt: '' },
            mainApi: 'kobold',
            connectionProfiles: [{ name: 'MyCC' }],
            presetNames: ['Default'],
        })).toEqual({
            ok: true,
            apiPresetName: 'MyCC',
            resolvedPresetRef: BUILTIN_PRESET_REFS.pluginOnly,
        });
        expect(resolveTaskAi).toHaveBeenLastCalledWith({
            role: 'main',
            ownConnection: 'MyCC',
            ownPreset: '',
            defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
        });
    });

    test('fails loudly when configured connection profile is missing or context.resolveTaskAi is absent', () => {
        const { context } = createTaskAiContext();
        expect(resolveImpersonateTargets({
            context,
            settings: { api_preset: 'DeletedProfile', llm_preset: '', prompt: '' },
            mainApi: 'openai',
            connectionProfiles: [{ name: 'OtherCC' }],
            presetNames: ['Default'],
        })).toEqual({
            ok: false,
            code: 'missing_api_preset',
            name: 'DeletedProfile',
        });

        expect(() => resolveImpersonateTargets({
            context: {},
            settings: { api_preset: '', llm_preset: '', prompt: '' },
            mainApi: 'openai',
        })).toThrow(TypeError);
    });
});

describe('flattenImpersonateWorldInfo', () => {
    test('flattens depth, AN, and EM world info buckets into worldInfoAfterEntries without duplicates', () => {
        const payload = {
            worldInfoBeforeEntries: ['Before lore'],
            worldInfoAfterEntries: ['Existing after', 'Shared note'],
            worldInfoDepth: [
                { depth: 0, role: 'system', entries: ['Depth 0 memory', 'Shared note'] },
                { depth: 9999, role: 'system', entries: ['CorePacket 9999'] },
            ],
            anBefore: ['AN top core'],
            anAfter: ['AN bottom core'],
            worldInfoExamples: [
                { position: 0, content: 'EM top core' },
                { position: 1, content: 'EM bottom core' },
                { position: 0, content: 'AN top core' },
            ],
        };

        const flattened = flattenImpersonateWorldInfo(payload);

        expect(flattened.worldInfoBeforeEntries).toEqual(['Before lore']);
        expect(flattened.worldInfoAfterEntries).toEqual([
            'Existing after',
            'Shared note',
            'Depth 0 memory',
            'CorePacket 9999',
            'AN top core',
            'AN bottom core',
            'EM top core',
            'EM bottom core',
        ]);
        expect(flattened.worldInfoAfterEntries.join('\n')).not.toContain('[object Object]');
        expect(flattened.worldInfoDepth).toEqual([]);
        expect(flattened.anBefore).toEqual([]);
        expect(flattened.anAfter).toEqual([]);
        expect(flattened.worldInfoExamples).toEqual([]);
    });
});

describe('formatGroupCharactersBlock', () => {
    const characters = [
        { avatar: 'alice.png', name: 'Alice', description: 'Alchemist from {{place}}.', personality: 'Sharp', scenario: 'Lab' },
        { avatar: 'bob.png', name: 'Bob', description: 'Guard captain.', personality: '', scenario: '' },
        { avatar: 'muted.png', name: 'Muted', description: 'Should be skipped.', personality: 'Quiet', scenario: '' },
    ];

    test('includes all enabled members regardless of group.generation_mode (SWAP vs APPEND)', () => {
        const substitute = (text, _user, charName) => `${text}`.replaceAll('{{place}}', `${charName}'s tower`);

        const swapBlock = formatGroupCharactersBlock(
            { members: ['alice.png', 'bob.png', 'muted.png'], disabled_members: ['muted.png'], generation_mode: 0 },
            characters,
            { substitute },
        );
        const appendBlock = formatGroupCharactersBlock(
            { members: ['alice.png', 'bob.png', 'muted.png'], disabled_members: ['muted.png'], generation_mode: 1 },
            characters,
            { substitute },
        );

        expect(swapBlock).toBe(appendBlock);
        expect(swapBlock).toContain('Alice');
        expect(swapBlock).toContain('Alchemist from Alice\'s tower.');
        expect(swapBlock).toContain('Bob');
        expect(swapBlock).toContain('Guard captain.');
        expect(swapBlock).not.toContain('Muted');
        expect(swapBlock).not.toContain('Should be skipped.');
    });

    test('returns empty string when group has no enabled members', () => {
        expect(formatGroupCharactersBlock(
            { members: ['muted.png'], disabled_members: ['muted.png'], generation_mode: 0 },
            characters,
        )).toBe('');
    });
});

describe('buildImpersonateTranscript', () => {
    test('formats floors with speaker names and trims oldest floors to fit maxTokens while keeping newest floor', async () => {
        const chat = [
            { name: 'Seraphina', is_user: false, mes: 'First message' },
            { name: 'Traveler', is_user: true, mes: 'Second message' },
            { name: 'Seraphina', is_user: false, mes: 'Third message that is newest' },
        ];
        const floorRecords = [
            { sourceIndex: 0, is_user: false, mesCooked: 'First message' },
            { sourceIndex: 1, is_user: true, mesCooked: 'Second message' },
            { sourceIndex: 2, is_user: false, mesCooked: 'Third message that is newest' },
        ];
        const countTokens = async (text) => text.length;

        const full = await buildImpersonateTranscript(floorRecords, {
            chat,
            name1: 'Traveler',
            name2: 'Seraphina',
            maxTokens: 1000,
            countTokens,
        });
        expect(full).toBe(
            '[Seraphina]: First message\n\n[Traveler]: Second message\n\n[Seraphina]: Third message that is newest',
        );

        const trimmed = await buildImpersonateTranscript(floorRecords, {
            chat,
            name1: 'Traveler',
            name2: 'Seraphina',
            maxTokens: 75,
            countTokens,
        });
        expect(trimmed).not.toContain('First message');
        expect(trimmed).toContain('[Traveler]: Second message');
        expect(trimmed).toContain('[Seraphina]: Third message that is newest');

        const keptNewest = await buildImpersonateTranscript(floorRecords, {
            chat,
            name1: 'Traveler',
            name2: 'Seraphina',
            maxTokens: 5,
            countTokens,
        });
        expect(keptNewest).toBe('[Seraphina]: Third message that is newest');

        const zeroBudget = await buildImpersonateTranscript(floorRecords, {
            chat,
            name1: 'Traveler',
            name2: 'Seraphina',
            maxTokens: 0,
            countTokens,
        });
        expect(zeroBudget).toBe('[Seraphina]: Third message that is newest');

        const empty = await buildImpersonateTranscript([], {
            chat: [],
            name1: 'Traveler',
            name2: 'Seraphina',
            maxTokens: 100,
            countTokens,
        });
        expect(empty).toBe('');
    });

    test('uses single-call fast path when whole transcript fits, batch counts when trimming, and respects abort signal', async () => {
        const chat = [
            { name: 'Seraphina', is_user: false, mes: 'Alpha line' },
            { name: 'Traveler', is_user: true, mes: 'Beta line' },
            { name: 'Seraphina', is_user: false, mes: 'Gamma newest line' },
        ];
        const floorRecords = [
            { sourceIndex: 0, is_user: false, mesCooked: 'Alpha line' },
            { sourceIndex: 1, is_user: true, mesCooked: 'Beta line' },
            { sourceIndex: 2, is_user: false, mesCooked: 'Gamma newest line' },
        ];

        let countCalls = 0;
        const countTokens = async (text) => {
            countCalls += 1;
            return text.length;
        };
        const fitted = await buildImpersonateTranscript(floorRecords, {
            chat,
            name1: 'Traveler',
            name2: 'Seraphina',
            maxTokens: 500,
            countTokens,
        });
        expect(countCalls).toBe(1);
        expect(fitted).toContain('Alpha line');
        expect(fitted).toContain('Gamma newest line');

        let batchCalls = 0;
        const countTokensBatch = async (items) => {
            batchCalls += 1;
            return items.map(s => s.length);
        };
        countCalls = 0;
        const batchTrimmed = await buildImpersonateTranscript(floorRecords, {
            chat,
            name1: 'Traveler',
            name2: 'Seraphina',
            maxTokens: 60,
            countTokens,
            countTokensBatch,
        });
        expect(countCalls).toBe(1);
        expect(batchCalls).toBe(1);
        expect(batchTrimmed).not.toContain('Alpha line');
        expect(batchTrimmed).toContain('Beta line');
        expect(batchTrimmed).toContain('Gamma newest line');

        const ac = new AbortController();
        ac.abort();
        countCalls = 0;
        const aborted = await buildImpersonateTranscript(floorRecords, {
            chat,
            name1: 'Traveler',
            name2: 'Seraphina',
            maxTokens: 500,
            countTokens,
            signal: ac.signal,
        });
        expect(aborted).toBe('');
        expect(countCalls).toBe(0);
    });
});

describe('buildImpersonateTaskMessages', () => {
    test('wraps persona, group characters, transcript, direction, and opts out of plugin regex double-cooking', () => {
        const messages = buildImpersonateTaskMessages({
            systemPrompt: 'Draft Traveler reply only.',
            transcript: '[Seraphina]: Hold {{setvar::x::1}} steady.',
            userPersona: 'A cautious navigator.',
            groupCharactersBlock: '### Seraphina\nDescription: Lantern keeper.',
            direction: 'Refuse politely and mention {{char}}.',
            userName: 'Traveler',
        });

        expect(messages).toHaveLength(2);
        expect(messages[0]).toEqual({
            role: 'system',
            content: 'Draft Traveler reply only.',
            substituteMacros: false,
            applyPluginRegex: false,
        });
        expect(messages[1].role).toBe('user');
        expect(messages[1].substituteMacros).toBe(false);
        expect(messages[1].applyPluginRegex).toBe(false);
        expect(messages[1].content).toContain('<user_persona>\nA cautious navigator.\n</user_persona>');
        expect(messages[1].content).toContain('<group_characters>\n### Seraphina\nDescription: Lantern keeper.\n</group_characters>');
        expect(messages[1].content).toContain('<chat_transcript>\n[Seraphina]: Hold {{setvar::x::1}} steady.\n</chat_transcript>');
        expect(messages[1].content).toContain('<direction>\nRefuse politely and mention {{char}}.\n</direction>');
        expect(messages[1].content).toContain(IMPERSONATE_REPLY_TOOL_NAME);
        expect(messages[1].content).toContain('Do not output the reply as plain text.');

        // Integration check with real applyPluginLaneRegex: USER_INPUT regex must NOT run over transcript/XML.
        const cooked = applyPluginLaneRegex(messages, {
            cook: (text) => `COOKED:${text}`,
            placementEnum: { USER_INPUT: 1, AI_OUTPUT: 2 },
        });
        expect(cooked[1].content).toBe(messages[1].content);
        expect(cooked[1]).not.toHaveProperty('applyPluginRegex');
    });

    test('includes opening-message placeholder when transcript is empty', () => {
        const messages = buildImpersonateTaskMessages({
            systemPrompt: 'System',
            transcript: '',
            groupCharactersBlock: '',
            direction: '',
            userName: 'Traveler',
        });

        expect(messages[1].content).toContain('Draft Traveler\'s opening message.');
        expect(messages[1].content).not.toContain('<group_characters>');
        expect(messages[1].content).not.toContain('<direction>');
    });
    test('keeps tool submission protocol independent of custom user prompt', () => {
        const messages = buildImpersonateTaskMessages({
            systemPrompt: 'Write one terse sarcastic reply.',
            transcript: '[Seraphina]: Keep your voice down.',
            userName: 'Traveler',
        });
        expect(messages[0].content).toBe('Write one terse sarcastic reply.');
        expect(messages[1].content).toContain(IMPERSONATE_REPLY_TOOL_NAME);
        expect(messages[1].content).toContain('Do not output the reply as plain text.');
    });
});

describe('buildImpersonateTools & extractImpersonateCandidates', () => {
    test('buildImpersonateTools defines provider-safe array schema compatible with Gemini and Claude', () => {
        const tools = buildImpersonateTools();
        expect(tools).toHaveLength(1);
        expect(tools[0].function.name).toBe(IMPERSONATE_REPLY_TOOL_NAME);
        const params = tools[0].function.parameters;
        expect(params.properties.replies.type).toBe('array');
        expect(params.properties.replies.items.type).toBe('object');
        expect(params.properties.replies.items.required).toEqual(['text']);

        const geminiDecl = buildGeminiFunctionDeclaration(tools[0].function);
        expect(geminiDecl.parameters.properties.replies.type).toBe('ARRAY');
        expect(geminiDecl.parameters.properties.replies.items.type).toBe('OBJECT');
        expect(geminiDecl.parameters.properties.replies.items.properties.label.type).toBe('STRING');
        expect(geminiDecl.parameters.properties.replies.items.properties.text.type).toBe('STRING');

        const claudeTool = buildClaudeTool(tools[0]);
        expect(claudeTool.name).toBe(IMPERSONATE_REPLY_TOOL_NAME);
        expect(claudeTool.input_schema.properties.replies.type).toBe('array');
    });

    test('extractImpersonateCandidates parses object arrays, parallel calls, optional labels, and boundary string shapes', () => {
        const res = extractImpersonateCandidates([
            {
                name: IMPERSONATE_REPLY_TOOL_NAME,
                args: {
                    replies: [
                        { label: '  Calm\n\treassuring  ', text: 'Traveler: Take a breath first.' },
                        { text: 'Traveler: Tell me everything.' },
                    ],
                },
            },
            {
                name: IMPERSONATE_REPLY_TOOL_NAME,
                args: JSON.stringify({ replies: ['Traveler: Bare string item.'] }),
            },
        ], { cleanText: s => s.replace(/^Traveler:\s*/, '').trim() });

        expect(res).toEqual({
            ok: true,
            candidates: [
                { label: 'Calm reassuring', text: 'Take a breath first.' },
                { label: '', text: 'Tell me everything.' },
                { label: '', text: 'Bare string item.' },
            ],
        });

        const bareStringRes = extractImpersonateCandidates([
            { name: IMPERSONATE_REPLY_TOOL_NAME, args: { replies: 'Single bare string.' } },
        ]);
        expect(bareStringRes).toEqual({
            ok: true,
            candidates: [{ label: '', text: 'Single bare string.' }],
        });
    });

    test('extractImpersonateCandidates drops empty cleaned items and deduplicates identical texts keeping first non-empty label', () => {
        const res = extractImpersonateCandidates([
            {
                name: IMPERSONATE_REPLY_TOOL_NAME,
                args: {
                    replies: [
                        { label: 'Empty', text: 'Traveler:   ' },
                        { label: '', text: 'Traveler: Hold steady.' },
                        { label: 'Firm', text: 'Hold steady.' },
                    ],
                },
            },
        ], { cleanText: s => s.replace(/^Traveler:\s*/, '').trim() });

        expect(res).toEqual({
            ok: true,
            candidates: [{ label: 'Firm', text: 'Hold steady.' }],
        });
    });

    test('extractImpersonateCandidates reports missing_tool_call and empty_replies cleanly', () => {
        expect(extractImpersonateCandidates([])).toEqual({ ok: false, code: 'missing_tool_call', candidates: [] });
        expect(extractImpersonateCandidates([{ name: 'other_tool', args: { replies: [{ text: 'hi' }] } }]))
            .toEqual({ ok: false, code: 'missing_tool_call', candidates: [] });
        expect(extractImpersonateCandidates([{ name: IMPERSONATE_REPLY_TOOL_NAME, args: '{bad json' }]))
            .toEqual({ ok: false, code: 'empty_replies', candidates: [] });
        expect(extractImpersonateCandidates([{ name: IMPERSONATE_REPLY_TOOL_NAME, args: { replies: [] } }]))
            .toEqual({ ok: false, code: 'empty_replies', candidates: [] });
        expect(extractImpersonateCandidates([{ name: IMPERSONATE_REPLY_TOOL_NAME, args: { replies: [{ label: 'X', text: '   ' }] } }]))
            .toEqual({ ok: false, code: 'empty_replies', candidates: [] });
    });
});
