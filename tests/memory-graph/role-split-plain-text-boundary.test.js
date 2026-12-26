// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import './_mocks/main-module-stack.js';
import { extensionSettingsMock } from './_mocks/main-module-stack.js';

describe('role-split-plain-text-boundary', () => {
    // SPDX-License-Identifier: AGPL-3.0-or-later

    /**
     * Verifies that all role-split dialogue inputs in memory-graph (extraction,
     * RAG query rewrite, LLM recall route, and LLM recall finalize) keep their
     * opening XML envelope out of leading `role: 'system'` messages so plain-text
     * tool protocol injection (`preparePlainTextToolRequest` ->
     * `mergeSystemAddendumIntoPromptMessages`) lands before the input envelope
     * rather than splitting `<dialogue_batch>` / `<dialogue_context>` /
     * `<recent_dialogue_context>`, while still opting the synthetic head wrapper
     * out of user-input plugin-lane regex cooking.
     */


    globalThis.toastr = {
        info: () => null,
        success: () => null,
        warning: () => null,
        error: () => null,
        clear: () => {},
    };

    let createEmptyStore;
    let resetFloorStateInstance;
    let configureOverrides;
    let normalizeAdvancedSettings;
    let defaultSettings;
    let getDefaultNodeTypeSchema;
    let normalizeNodeTypeSchema;
    let runExtractionForStore;
    let ensureMemoryStoreLoaded;
    let runRecallDebug;
    let applyPluginLaneRegex;
    let preparePlainTextToolRequest;
    let postProcessPrompt;

    beforeAll(async () => {
        const persistence = await import('../../public/scripts/extensions/memory-graph/persistence.js');
        createEmptyStore = persistence.createEmptyStore;
        resetFloorStateInstance = persistence.resetFloorStateInstance;

        const overrides = await import('../../public/scripts/extensions/memory-graph/character-overrides.js');
        configureOverrides = overrides.configure;

        const adv = await import('../../public/scripts/extensions/memory-graph/advanced-settings.js');
        normalizeAdvancedSettings = adv.normalizeAdvancedSettings;

        const main = await import('../../public/scripts/extensions/memory-graph/main.js');
        defaultSettings = main.defaultSettings;
        getDefaultNodeTypeSchema = main.getDefaultNodeTypeSchema;
        normalizeNodeTypeSchema = main.normalizeNodeTypeSchema;
        runExtractionForStore = main.runExtractionForStore;
        ensureMemoryStoreLoaded = main.ensureMemoryStoreLoaded;
        runRecallDebug = main.runRecallDebug;

        const pluginRegex = await import('../../public/scripts/lib/plugin-prompt-regex.js');
        applyPluginLaneRegex = pluginRegex.applyPluginLaneRegex;

        const plainTextTools = await import('../../src/luker-dispatch/plain-text-tool-calling.js');
        preparePlainTextToolRequest = plainTextTools.preparePlainTextToolRequest;

        const promptConverters = await import('../../src/prompt-converters.js');
        postProcessPrompt = promptConverters.postProcessPrompt;
    });

    function makeSettings(extra = {}) {
        return {
            ...structuredClone(defaultSettings),
            enabled: true,
            extractIncludeWorldInfo: false,
            recallIncludeWorldInfo: false,
            autoCompressionEnabled: false,
            extractBatchTurns: 1,
            extractContextTurns: 1,
            extractExcludeRecentTurns: 0,
            toolCallRetryMax: 0,
            nodeTypeSchema: getDefaultNodeTypeSchema(),
            ...extra,
        };
    }

    function makeRuntimeContext(generateTaskImpl) {
        return {
            constants: {
                promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
                promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
                wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
                unset: Symbol('UNSET_VALUE'),
            },
            resolveChatStateTarget: () => ({
                is_group: false,
                avatar_url: 'alice.png',
                file_name: 'chat-role-split-boundary',
            }),
            getCurrentChatId: () => 'chat-role-split-boundary',
            chat: [
                { is_user: true, name: 'User', mes: 'Meet me at the old stone bridge.' },
                { is_user: false, name: 'Alice', mes: 'Alice nodded and brought the silver lantern.' },
            ],
            characters: [{ avatar: 'alice.png', name: 'Alice', data: { extensions: {} } }],
            characterId: 0,
            worldNames: [],
            extensionSettings: extensionSettingsMock,
            saveSettings: () => Promise.resolve({ ok: true, status: 'saved' }),
            saveSettingsDebounced: () => {},
            createFloorState: async () => ({
                ready: async () => {},
                reset: async () => ({ ok: true }),
                get: async () => ({ ok: true, state: {} }),
            }),
            buildObjectPatchOperationsAsync: async () => [],
            getChatState: async () => ({ ok: true, state: null }),
            updateChatState: async () => ({ ok: true }),
            loadWorldInfo: async () => ({ entries: {} }),
            saveWorldInfo: async () => {},
            updateWorldInfoList: async () => {},
            resolveWorldInfoForMessages: async () => ({
                worldInfoBeforeEntries: [],
                worldInfoAfterEntries: [],
                worldInfoDepth: [],
                outletEntries: {},
                worldInfoExamples: [],
                anBefore: [],
                anAfter: [],
            }),
            connectionProfiles: {
                embedding: {
                    getById: (id) => (id ? { id, source: 'openai', model: 'embed-model', secretId: 'sec-1' } : null),
                },
                rerank: { getById: () => null },
            },
            generateTask: jest.fn(generateTaskImpl),
        };
    }

    /**
     * Run a captured `(taskMessages, tools)` pair through the real plugin-lane
     * regex pass, backend plain-text tool protocol injection, and `semi_tools`
     * message post-processing, asserting that the tool protocol precedes the
     * opening XML envelope and never leaks inside `<openTag>...</openTag>`.
     */
    function assertPlainTextToolBoundary({ taskMessages, tools, envelopeTag, dialogueTag }) {
        const regexTouchedContents = [];
        const cooked = applyPluginLaneRegex(taskMessages, {
            applyRegex: (text) => {
                regexTouchedContents.push(text);
                return text;
            },
        });

        // Opening XML envelope must not be cooked by USER_INPUT plugin regex and
        // must not leak internal opt-out fields after applyPluginLaneRegex.
        expect(regexTouchedContents.some(text => text.includes(`<${envelopeTag}>`))).toBe(false);
        expect(cooked.every(msg => !Object.hasOwn(msg, 'applyPluginRegex'))).toBe(true);

        const presetWrapped = [
            { role: 'system', content: 'Preset system prefix' },
            ...cooked,
            { role: 'user', content: 'Now please begin.' },
        ];

        const prepared = preparePlainTextToolRequest({
            messages: presetWrapped,
            luker_plain_text_tools: {
                mode: 'prompt_xml',
                tools,
                triggerSignal: '<Function_Test_Start/>',
            },
        });
        expect(prepared.active).toBe(true);

        const msgs = prepared.dispatchBody.messages;
        const toolProtocolIdx = msgs.findIndex(m => m.role === 'system' && String(m.content).includes('<tool name="'));
        const openEnvelopeIdx = msgs.findIndex(m => String(m.content).includes(`<${envelopeTag}>`));
        const closeDialogueIdx = msgs.findIndex((m, idx) => idx > openEnvelopeIdx && String(m.content).includes(`</${dialogueTag}>`));

        expect(toolProtocolIdx).toBeGreaterThan(-1);
        expect(openEnvelopeIdx).toBeGreaterThan(toolProtocolIdx);
        expect(String(msgs[openEnvelopeIdx].content)).toContain(`<${dialogueTag}>`);
        expect(closeDialogueIdx).toBeGreaterThan(openEnvelopeIdx);

        for (let i = openEnvelopeIdx; i <= closeDialogueIdx; i += 1) {
            expect(msgs[i].role).not.toBe('system');
            expect(String(msgs[i].content)).not.toContain('<tool name="');
        }

        // Also verify after real `semi_tools` post-processing (merges leading system
        // messages and adjacent same-role messages, matching production custom APIs).
        const postProcessed = postProcessPrompt(
            msgs.map(m => ({ ...m })),
            'semi_tools',
            { charName: 'Alice', userName: 'User', groupNames: [], startsWithGroupName: () => false },
        );
        const mergedText = postProcessed.map(m => String(m.content || '')).join('\n---MSG---\n');
        const toolPos = mergedText.indexOf('<tool name="');
        const envelopePos = mergedText.indexOf(`<${envelopeTag}>`);
        const openDialoguePos = mergedText.indexOf(`<${dialogueTag}>`, envelopePos);
        const closeDialoguePos = mergedText.indexOf(`</${dialogueTag}>`, openDialoguePos);

        expect(toolPos).toBeGreaterThan(-1);
        expect(toolPos).toBeLessThan(envelopePos);
        expect(openDialoguePos).toBeGreaterThan(envelopePos);
        expect(closeDialoguePos).toBeGreaterThan(openDialoguePos);
        const dialogueSlice = mergedText.slice(openDialoguePos, closeDialoguePos);
        expect(dialogueSlice).not.toContain('<tool name="');
        expect(dialogueSlice).not.toContain('You have access to the following available tools');
    }

    beforeEach(() => {
        resetFloorStateInstance();
        extensionSettingsMock.memory_graph = makeSettings();
        configureOverrides({
            MODULE_NAME: 'memory_graph',
            defaultSettings,
            normalizeNodeTypeSchema,
            normalizeAdvancedSettings,
            getSettings: () => extensionSettingsMock.memory_graph,
        });
        // Ensure plugin-lane regex has a real placement enum to exercise the
        // opt-out check on role=user messages, and expose connectionProfiles on
        // Luker.getContext() for runRagRecall's embedding profile lookup.
        const activeCtx = globalThis.Luker?.getContext?.();
        if (activeCtx) {
            activeCtx.regex = {
                applyRegex: (text) => text,
                placement: { USER_INPUT: 1, AI_OUTPUT: 2 },
            };
            activeCtx.connectionProfiles = {
                embedding: {
                    getById: (id) => (id ? { id, source: 'openai', model: 'embed-model', secretId: 'sec-1' } : null),
                },
                rerank: { getById: () => null },
            };
            activeCtx.embeddingService = {
                query: async () => ({ results: [] }),
            };
        }
    });

    describe('memory-graph role-split prompt boundary under plain-text function calling', () => {
        test('extraction places plain-text tool protocol before <extract_input>/<dialogue_batch>', async () => {
            const store = createEmptyStore();
            const captured = [];
            const context = makeRuntimeContext(async (opts) => {
                captured.push({
                    taskMessages: opts.taskMessages.map(m => ({ ...m })),
                    tools: opts.tools,
                });
                return {
                    toolCalls: [
                        {
                            name: 'luker_rpg_extract_event_create',
                            args: {
                                summary: 'Met at the old stone bridge with the silver lantern.',
                                links: [],
                                no_link_reason: 'standalone opening event',
                            },
                        },
                        { name: 'luker_rpg_extract_done', args: {} },
                    ],
                };
            });

            const ok = await runExtractionForStore(context, store, { force: true });
            expect(ok).toBe(true);
            expect(captured).toHaveLength(1);

            assertPlainTextToolBoundary({
                taskMessages: captured[0].taskMessages,
                tools: captured[0].tools,
                envelopeTag: 'extract_input',
                dialogueTag: 'dialogue_batch',
            });
        });

        test('LLM recall route and finalize place plain-text tool protocol before <recall_*_input>/<dialogue_context>', async () => {
            const capturedByTool = new Map();
            const context = makeRuntimeContext(async (opts) => {
                const names = (opts.tools || []).map(t => t.function?.name);
                if (names.includes('luker_rpg_recall_plan')) {
                    capturedByTool.set('route', {
                        taskMessages: opts.taskMessages.map(m => ({ ...m })),
                        tools: opts.tools,
                    });
                    return {
                        toolCalls: [{
                            name: 'luker_rpg_recall_plan',
                            args: {
                                action: 'drill',
                                expand_plan: [{ seed_node_id: 'n_1', depth: 1 }],
                                selected_node_ids: ['n_1'],
                                reason: 'drill into location details',
                            },
                        }],
                    };
                }
                if (names.includes('luker_rpg_recall_finalize')) {
                    capturedByTool.set('finalize', {
                        taskMessages: opts.taskMessages.map(m => ({ ...m })),
                        tools: opts.tools,
                    });
                    return {
                        toolCalls: [{
                            name: 'luker_rpg_recall_finalize',
                            args: { selected_node_ids: ['n_1'], reason: 'relevant location' },
                        }],
                    };
                }
                return { toolCalls: [] };
            });

            extensionSettingsMock.memory_graph = makeSettings({ recallMethod: 'llm' });
            const store = await ensureMemoryStoreLoaded(context, { force: true });
            store.nodes.n_1 = {
                id: 'n_1',
                type: 'location_state',
                level: 'semantic',
                title: 'Old Stone Bridge',
                seqFrom: 1,
                seqTo: 1,
                fields: { summary: 'Lantern rendezvous point', state: 'quiet' },
                archived: false,
            };
            store.coveredSeqTo = 1;

            await runRecallDebug(context, 'Who is waiting at the bridge?');

            expect(capturedByTool.has('route')).toBe(true);
            expect(capturedByTool.has('finalize')).toBe(true);

            assertPlainTextToolBoundary({
                taskMessages: capturedByTool.get('route').taskMessages,
                tools: capturedByTool.get('route').tools,
                envelopeTag: 'recall_route_input',
                dialogueTag: 'dialogue_context',
            });
            assertPlainTextToolBoundary({
                taskMessages: capturedByTool.get('finalize').taskMessages,
                tools: capturedByTool.get('finalize').tools,
                envelopeTag: 'recall_finalize_input',
                dialogueTag: 'dialogue_context',
            });
        });

        test('RAG query rewrite places plain-text tool protocol before <rewrite_recall_query_input>/<recent_dialogue_context>', async () => {
            const captured = [];
            const context = makeRuntimeContext(async (opts) => {
                const names = (opts.tools || []).map(t => t.function?.name);
                if (names.includes('rewrite_recall_query')) {
                    captured.push({
                        taskMessages: opts.taskMessages.map(m => ({ ...m })),
                        tools: opts.tools,
                    });
                    return {
                        toolCalls: [{
                            name: 'rewrite_recall_query',
                            args: { rewritten_query: 'old stone bridge silver lantern' },
                        }],
                    };
                }
                return { toolCalls: [] };
            });

            extensionSettingsMock.memory_graph = makeSettings({
                recallMethod: 'rag',
                embeddingProfileId: 'emb-1',
                ragUseQueryRewrite: true,
                ragRewriteApiPresetName: 'RewriteAPI',
            });
            const store = await ensureMemoryStoreLoaded(context, { force: true });
            store.nodes.n_1 = {
                id: 'n_1',
                type: 'location_state',
                level: 'semantic',
                title: 'Old Stone Bridge',
                seqFrom: 1,
                seqTo: 1,
                fields: { summary: 'Lantern rendezvous point', state: 'quiet' },
                archived: false,
            };
            store.coveredSeqTo = 1;

            await runRecallDebug(context, 'Who is waiting at the bridge?');

            expect(captured).toHaveLength(1);
            assertPlainTextToolBoundary({
                taskMessages: captured[0].taskMessages,
                tools: captured[0].tools,
                envelopeTag: 'rewrite_recall_query_input',
                dialogueTag: 'recent_dialogue_context',
            });
        });
    });
});

describe('role-split-floor-provenance', () => {
    /**
     * Verifies that role-split chat messages built for extraction / recall /
     * rewrite LLM inputs carry the plugin-floor provenance marker
     * (`sourceFloorIndex`) equal to each frame's `source_index`, so the
     * request dispatcher (`applyPluginLaneRegex`) skips re-cooking texts that
     * were already cooked once at build time (exactly-once contract).
     */


    let createEmptyStore;
    let defaultSettings;
    let getDefaultNodeTypeSchema;
    let normalizeNodeTypeSchema;
    let normalizeAdvancedSettings;
    let configureOverrides;
    let runExtractionForStore;

    beforeAll(async () => {
        const persistence = await import('../../public/scripts/extensions/memory-graph/persistence.js');
        createEmptyStore = persistence.createEmptyStore;
        const overrides = await import('../../public/scripts/extensions/memory-graph/character-overrides.js');
        configureOverrides = overrides.configure;
        const adv = await import('../../public/scripts/extensions/memory-graph/advanced-settings.js');
        normalizeAdvancedSettings = adv.normalizeAdvancedSettings;
        const main = await import('../../public/scripts/extensions/memory-graph/main.js');
        defaultSettings = main.defaultSettings;
        getDefaultNodeTypeSchema = main.getDefaultNodeTypeSchema;
        normalizeNodeTypeSchema = main.normalizeNodeTypeSchema;
        runExtractionForStore = main.runExtractionForStore;
    });

    describe('role-split chat message floor provenance', () => {
        test('extraction dialogue turns carry numeric sourceFloorIndex equal to chat[] index while envelope turns leave it unset', async () => {
            const settings = {
                ...structuredClone(defaultSettings),
                enabled: true,
                extractIncludeWorldInfo: false,
                autoCompressionEnabled: false,
                extractBatchTurns: 1,
                extractContextTurns: 1,
                extractExcludeRecentTurns: 0,
                nodeTypeSchema: getDefaultNodeTypeSchema(),
            };
            extensionSettingsMock.memory_graph = settings;
            configureOverrides({
                MODULE_NAME: 'memory_graph',
                defaultSettings,
                normalizeNodeTypeSchema,
                normalizeAdvancedSettings,
                getSettings: () => extensionSettingsMock.memory_graph,
            });

            let capturedTaskMessages = [];
            const context = {
                chat: [
                    { mes: 'hello', is_user: true, name: 'User' },
                    { mes: 'hi there', is_user: false, name: 'Guide' },
                ],
                characters: [],
                characterId: null,
                worldNames: [],
                generateTask: async (opts) => {
                    capturedTaskMessages = opts.taskMessages;
                    return {
                        toolCalls: [
                            {
                                name: 'luker_rpg_extract_event_create',
                                args: { summary: 'Greeted the guide.', links: [], no_link_reason: 'No entities mentioned' },
                            },
                            { name: 'luker_rpg_extract_done', args: {} },
                        ],
                    };
                },
            };

            await runExtractionForStore(context, createEmptyStore(), { force: true });

            const floorTagged = capturedTaskMessages.filter(m => Number.isFinite(m.sourceFloorIndex));
            expect(floorTagged).toHaveLength(2);
            expect(floorTagged[0].role).toBe('user');
            expect(floorTagged[0].sourceFloorIndex).toBe(0);
            expect(floorTagged[0].content).toContain('hello');
            expect(floorTagged[1].role).toBe('assistant');
            expect(floorTagged[1].sourceFloorIndex).toBe(1);
            expect(floorTagged[1].content).toContain('hi there');

            const envelopeMsgs = capturedTaskMessages.filter(m => !Number.isFinite(m.sourceFloorIndex));
            expect(envelopeMsgs.length).toBeGreaterThan(0);
        });
    });
});
