// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest } from '@jest/globals';

describe('character visual exploration agent', () => {
    test('exposes selected card readers alongside archive tools without image generation', async () => {
        const { buildExplorationToolDefs } = await import('../public/scripts/extensions/stable-diffusion/exploration/tools.js');
        const defs = buildExplorationToolDefs({
            sourcePolicy: { kind: 'card', card: { avatar: 'selected-source.png' }, worldBooks: [] },
        });
        const names = defs.map(t => t.function.name);

        expect(names).toEqual(expect.arrayContaining([
            'read_character_card',
            'world_book_list',
            'lorebook_list',
            'lorebook_query',
            'lorebook_get',
            'list_character_profiles',
            'read_character_profiles',
            'search_character_sources',
            'visit_character_page',
            'fetch_reference_image',
            'save_character_profile',
        ]));
        expect(names).not.toContain('generate_image');
        expect(names).not.toContain('generate_reference_image');

        const saveDef = defs.find(t => t.function.name === 'save_character_profile');
        const saveProps = saveDef.function.parameters.properties;
        expect(saveDef.function.parameters.required).toEqual(['name']);
        expect(Object.keys(saveProps)).toEqual(expect.arrayContaining([
            'id',
            'name',
            'aliases',
            'source_work',
            'description',
            'reference_images',
        ]));
        expect(saveProps).not.toHaveProperty('source_card_avatars');
        expect(saveProps).not.toHaveProperty('canonical_tags');
        expect(saveProps).not.toHaveProperty('negative_tags');
        expect(saveProps).not.toHaveProperty('prose_description');
        expect(saveProps).not.toHaveProperty('outfits');
        expect(saveProps).not.toHaveProperty('default_outfit_id');
        expect(saveProps.reference_images.type).toBe('array');
        expect(saveProps.reference_images.items.required).toEqual(['path']);
        expect(Object.keys(saveProps.reference_images.items.properties)).toEqual(expect.arrayContaining(['path', 'label']));
    });

    test('resolveExplorationLlm inherits preset.llm as a pair when empty and resolves empty slots to built-in plugin-only', async () => {
        const { resolveExplorationLlm } = await import('../public/scripts/extensions/stable-diffusion/exploration/agent.js');

        expect(resolveExplorationLlm({
            llm: { apiPresetName: 'main-conn', llmPresetName: 'main-completion' },
            explorationLlm: { apiPresetName: '', llmPresetName: '' },
        })).toEqual({
            apiPresetName: 'main-conn',
            llmPresetName: 'main-completion',
        });

        expect(resolveExplorationLlm({
            llm: { apiPresetName: 'original-conn', llmPresetName: 'original-completion' },
            explorationLlm: { apiPresetName: 'overridden-conn', llmPresetName: '' },
        })).toEqual({
            apiPresetName: 'overridden-conn',
            llmPresetName: 'luker:builtin:plugin-only',
        });

        expect(resolveExplorationLlm({
            llm: { apiPresetName: '', llmPresetName: '' },
            explorationLlm: { apiPresetName: '', llmPresetName: '' },
        })).toEqual({
            apiPresetName: '',
            llmPresetName: 'luker:builtin:plugin-only',
        });

        expect(resolveExplorationLlm({
            llm: { apiPresetName: '', llmPresetName: '' },
            explorationLlm: { apiPresetName: '', llmPresetName: 'luker:current-preset' },
        })).toEqual({
            apiPresetName: '',
            llmPresetName: '',
        });
    });

    test('resolveExplorationLlm delegates empty and partial pairs to context.resolveTaskAi without reading connection-manager', async () => {
        const { resolveExplorationLlm } = await import('../public/scripts/extensions/stable-diffusion/exploration/agent.js');

        const resolveTaskAi = jest.fn(({ ownConnection, ownPreset }) => ({
            apiPresetName: ownConnection || 'AuxFast',
            llmPresetName: ownPreset || 'AuxPreset',
            connectionSource: ownConnection ? 'own' : 'global',
            presetSource: ownPreset ? 'own' : 'global',
        }));
        const getExtensionApi = jest.fn(() => ({
            getState: () => ({ auxiliaryProfile: 'ShouldNotRead', auxiliaryPreset: 'ShouldNotRead' }),
        }));
        const context = { resolveTaskAi, getExtensionApi };

        expect(resolveExplorationLlm({
            llm: { apiPresetName: '', llmPresetName: '' },
            explorationLlm: { apiPresetName: '', llmPresetName: '' },
        }, context)).toEqual({
            apiPresetName: 'AuxFast',
            llmPresetName: 'AuxPreset',
        });
        expect(resolveTaskAi).toHaveBeenLastCalledWith({
            role: 'auxiliary',
            ownConnection: '',
            ownPreset: '',
        });

        expect(resolveExplorationLlm({
            llm: { apiPresetName: 'IllConn', llmPresetName: 'IllPreset' },
            explorationLlm: { apiPresetName: '', llmPresetName: '' },
        }, context)).toEqual({
            apiPresetName: 'IllConn',
            llmPresetName: 'IllPreset',
        });
        expect(resolveTaskAi).toHaveBeenLastCalledWith({
            role: 'auxiliary',
            ownConnection: 'IllConn',
            ownPreset: 'IllPreset',
        });

        expect(resolveExplorationLlm({
            llm: { apiPresetName: 'IllConn', llmPresetName: 'IllPreset' },
            explorationLlm: { apiPresetName: 'ExpConn', llmPresetName: '' },
        }, context)).toEqual({
            apiPresetName: 'ExpConn',
            llmPresetName: 'AuxPreset',
        });
        expect(resolveTaskAi).toHaveBeenLastCalledWith({
            role: 'auxiliary',
            ownConnection: 'ExpConn',
            ownPreset: '',
        });

        expect(resolveExplorationLlm({
            llm: { apiPresetName: 'IllConn', llmPresetName: 'IllPreset' },
            explorationLlm: { apiPresetName: '', llmPresetName: 'ExpPreset' },
        }, context)).toEqual({
            apiPresetName: 'AuxFast',
            llmPresetName: 'ExpPreset',
        });
        expect(resolveTaskAi).toHaveBeenLastCalledWith({
            role: 'auxiliary',
            ownConnection: '',
            ownPreset: 'ExpPreset',
        });

        expect(getExtensionApi).not.toHaveBeenCalled();
    });

    test('propagates AbortSignal cancellation before accessing dependencies', async () => {
        const { runExplorationAgent } = await import('../public/scripts/extensions/stable-diffusion/exploration/agent.js');
        const controller = new AbortController();
        controller.abort();

        await expect(runExplorationAgent({
            abortSignal: controller.signal,
        })).rejects.toThrow(/abort/i);
    });

    test('routes media, promptContext, transientSessionId, and onTrace while preserving savedProfiles/finalText contract', async () => {
        const { runExplorationAgent } = await import('../public/scripts/extensions/stable-diffusion/exploration/agent.js');
        const { createCharacterProfileStore } = await import('../public/scripts/extensions/stable-diffusion/character-archive/store.js');

        const state = new Map();
        const profileStore = createCharacterProfileStore({
            async getGlobalState(ns) {
                return { ok: true, state: state.has(ns) ? structuredClone(state.get(ns)) : {} };
            },
            async updateGlobalState(ns, updater) {
                const prev = state.has(ns) ? structuredClone(state.get(ns)) : {};
                const next = await updater(prev);
                if (next !== null && next !== undefined) state.set(ns, structuredClone(next));
                return { ok: true, state: state.has(ns) ? structuredClone(state.get(ns)) : {} };
            },
        });
        const mediaFetchCalls = [];
        const previewCalls = [];
        const traceEvents = [];
        const promptContext = { scope: 'preset', envelope: { version: 1 }, runtimeWorldInfo: {}, macroEnv: { names: { user: '', char: '' } } };
        let round = 0;

        const seenPreviewRounds = [];
        const context = {
            async generateTask(opts) {
                expect(opts.promptContext).toBe(promptContext);
                expect(opts.transientSessionId).toBe('sess_exp_1');
                expect(opts.includeCharacterCard).toBe(false);
                round += 1;
                opts.onPreparedRequest?.({ requestApi: 'openai', payload: { round, messages: opts.taskMessages } });
                if (round === 1) {
                    return {
                        toolCalls: [{
                            id: 'call_fetch',
                            name: 'fetch_reference_image',
                            args: { image_url: 'https://example.test/portrait.png', profile_id: 'char_iris' },
                        }],
                        assistantText: 'Fetching candidate reference.',
                        reasoning: 'Checking candidate image.',
                    };
                }
                if (round === 2) {
                    const hasPreviewImg = opts.taskMessages.some(m => Array.isArray(m.content)
                        && m.content.some(p => p.type === 'image_url' && p.image_url?.url === 'data:image/png;base64,PREVIEW'));
                    seenPreviewRounds.push(hasPreviewImg);
                    return {
                        toolCalls: [{
                            id: 'call_save',
                            name: 'save_character_profile',
                            args: {
                                id: 'char_iris',
                                name: 'Iris',
                                description: 'Danbooru character tag: iris\nSilver-haired archivist wearing a navy coat.',
                                reference_images: [{
                                    path: '/user/images/_references/iris.png',
                                    label: 'Default',
                                }],
                            },
                        }],
                        assistantText: '',
                    };
                }
                return { toolCalls: [], assistantText: 'Archived Iris.' };
            },
        };

        const result = await runExplorationAgent({
            context,
            profileStore,
            targets: [{ name: 'Iris' }],
            sourcePolicy: { kind: 'none' },
            preset: {
                explorationPrompt: 'Build accurate profiles.',
                visualInspection: true,
                llm: { apiPresetName: 'Api', llmPresetName: 'Preset' },
            },
            media: {
                async fetchReferenceImage(args) {
                    mediaFetchCalls.push(args);
                    return { imagePath: '/user/images/_references/iris.png' };
                },
                async preview(imagePath) {
                    previewCalls.push(imagePath);
                    return 'data:image/png;base64,PREVIEW';
                },
            },
            promptContext,
            transientSessionId: 'sess_exp_1',
            onTrace: event => traceEvents.push(event),
        });

        expect(result.finalText).toBe('Archived Iris.');
        expect(seenPreviewRounds).toEqual([true]);
        expect(result.savedProfiles.map(p => p.id)).toEqual(['char_iris']);
        expect(result.savedProfiles[0]).toMatchObject({
            id: 'char_iris',
            name: 'Iris',
            description: 'Danbooru character tag: iris\nSilver-haired archivist wearing a navy coat.',
            referenceImages: [{ path: '/user/images/_references/iris.png', label: 'Default' }],
        });
        expect(mediaFetchCalls).toHaveLength(1);
        expect(previewCalls).toEqual(['/user/images/_references/iris.png']);
        expect(traceEvents.some(e => e.type === 'prepared_request')).toBe(true);
        expect(traceEvents.some(e => e.type === 'tool_result' && e.name === 'save_character_profile')).toBe(true);
        expect(traceEvents.some(e => e.type === 'visual_preview')).toBe(true);
    });

    test('rejects empty explorationPrompt without hidden default fallback', async () => {
        const { runExplorationAgent } = await import('../public/scripts/extensions/stable-diffusion/exploration/agent.js');
        const { createCharacterProfileStore } = await import('../public/scripts/extensions/stable-diffusion/character-archive/store.js');

        await expect(runExplorationAgent({
            context: {},
            profileStore: createCharacterProfileStore({}),
            targets: [{ name: 'Iris' }],
            sourcePolicy: { kind: 'none' },
            preset: { explorationPrompt: '   ' },
        })).rejects.toThrow(/prompt|reset/i);
    });

    test('preserves provider-native replay fields and call signatures across exploration tool rounds', async () => {
        const { runExplorationAgent } = await import('../public/scripts/extensions/stable-diffusion/exploration/agent.js');
        const { createCharacterProfileStore } = await import('../public/scripts/extensions/stable-diffusion/character-archive/store.js');

        const state = new Map();
        const profileStore = createCharacterProfileStore({
            async getGlobalState(ns) {
                return { ok: true, state: state.has(ns) ? structuredClone(state.get(ns)) : {} };
            },
            async updateGlobalState(ns, updater) {
                const prev = state.has(ns) ? structuredClone(state.get(ns)) : {};
                const next = await updater(prev);
                if (next !== null && next !== undefined) state.set(ns, structuredClone(next));
                return { ok: true, state: state.has(ns) ? structuredClone(state.get(ns)) : {} };
            },
        });

        const capturedRounds = [];
        const nativeParts = [{ functionCall: { name: 'list_character_profiles', args: {} }, thoughtSignature: 'sig-exp-g' }];
        const nativeContentBlocks = [{ type: 'tool_use', id: 'call_list_1', name: 'list_character_profiles', input: {} }];
        const responsesOutputItems = [{ type: 'function_call', call_id: 'call_list_1', name: 'list_character_profiles', arguments: '{}' }];
        const context = {
            async generateTask(opts) {
                capturedRounds.push(structuredClone(opts.taskMessages));
                if (capturedRounds.length === 1) {
                    return {
                        assistantText: 'Checking archive',
                        reasoning: 'check existing entries',
                        signature: 'sig-exp-c',
                        nativeParts,
                        nativeContentBlocks,
                        responsesOutputItems,
                        toolCalls: [{
                            id: 'call_list_1',
                            name: 'list_character_profiles',
                            args: {},
                            signature: 'sig-exp-g',
                            extra_content: { google: { thought_signature: 'sig-exp-g' } },
                        }],
                    };
                }
                return { toolCalls: [], assistantText: 'Done.' };
            },
        };

        await runExplorationAgent({
            context,
            profileStore,
            targets: [{ name: 'Iris' }],
            sourcePolicy: { kind: 'none' },
            preset: { explorationPrompt: 'Inspect profiles.' },
        });

        expect(capturedRounds).toHaveLength(2);
        const replayedAssistant = capturedRounds[1].find(m => m.role === 'assistant' && Array.isArray(m.tool_calls));
        expect(replayedAssistant).toMatchObject({
            signature: 'sig-exp-c',
            native_parts: nativeParts,
            native_content_blocks: nativeContentBlocks,
            responses_output_items: responsesOutputItems,
        });
        expect(replayedAssistant.tool_calls[0]).toMatchObject({
            id: 'call_list_1',
            signature: 'sig-exp-g',
            extra_content: { google: { thought_signature: 'sig-exp-g' } },
        });
    });

    test('validates tool calls per-call: runs valid sibling and returns schema error for malformed call without aborting', async () => {
        const { runExplorationAgent } = await import('../public/scripts/extensions/stable-diffusion/exploration/agent.js');
        const { createCharacterProfileStore } = await import('../public/scripts/extensions/stable-diffusion/character-archive/store.js');

        const state = new Map();
        const profileStore = createCharacterProfileStore({
            async getGlobalState(ns) {
                return { ok: true, state: state.has(ns) ? structuredClone(state.get(ns)) : {} };
            },
            async updateGlobalState(ns, updater) {
                const prev = state.has(ns) ? structuredClone(state.get(ns)) : {};
                const next = await updater(prev);
                if (next !== null && next !== undefined) state.set(ns, structuredClone(next));
                return { ok: true, state: state.has(ns) ? structuredClone(state.get(ns)) : {} };
            },
        });

        const capturedRounds = [];
        const context = {
            async generateTask(opts) {
                capturedRounds.push(structuredClone(opts.taskMessages));
                if (capturedRounds.length === 1) {
                    return {
                        assistantText: '',
                        toolCalls: [
                            { id: 'exp_ok', name: 'list_character_profiles', args: {} },
                            { id: 'exp_bad', name: 'save_character_profile', args: { name: null } },
                        ],
                    };
                }
                return { toolCalls: [], assistantText: 'Recovered.' };
            },
        };

        const out = await runExplorationAgent({
            context,
            profileStore,
            targets: [{ name: 'Iris' }],
            sourcePolicy: { kind: 'none' },
            preset: { explorationPrompt: 'Inspect profiles.' },
        });

        expect(out.finalText).toBe('Recovered.');
        expect(capturedRounds).toHaveLength(2);
        const okMsg = capturedRounds[1].find(m => m.role === 'tool' && m.tool_call_id === 'exp_ok');
        const badMsg = capturedRounds[1].find(m => m.role === 'tool' && m.tool_call_id === 'exp_bad');
        expect(okMsg).toBeDefined();
        expect(typeof okMsg.content).toBe('string');
        expect(okMsg.content).not.toContain('schema validation failed');
        expect(badMsg).toBeDefined();
        expect(JSON.parse(badMsg.content).error).toContain('expected type \'string\', got \'null\'');
    });

    test('defaultLoadVisualPreviewDataUrl preserves full original image bytes without 512px canvas downscaling', async () => {
        const { defaultLoadVisualPreviewDataUrl } = await import('../public/scripts/extensions/stable-diffusion/exploration/agent.js');
        const prevFetch = globalThis.fetch;
        const prevCreateImageBitmap = globalThis.createImageBitmap;
        const prevDocument = globalThis.document;
        const rawBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
        const expectedBase64 = Buffer.from(rawBytes).toString('base64');
        const createImageBitmapSpy = jest.fn(async () => ({ width: 2048, height: 2048, close: jest.fn() }));
        try {
            globalThis.document = {
                createElement: jest.fn(() => {
                    throw new Error('canvas downscaling should not run');
                }),
            };
            globalThis.createImageBitmap = createImageBitmapSpy;
            globalThis.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                blob: async () => new Blob([rawBytes], { type: 'image/png' }),
            }));

            const dataUrl = await defaultLoadVisualPreviewDataUrl('/user/images/_references/large.png', {
                getRequestHeaders: () => ({ 'X-Test': '1' }),
            });
            expect(dataUrl).toBe(`data:image/png;base64,${expectedBase64}`);
            expect(createImageBitmapSpy).not.toHaveBeenCalled();
        } finally {
            globalThis.fetch = prevFetch;
            globalThis.createImageBitmap = prevCreateImageBitmap;
            globalThis.document = prevDocument;
        }
    });

    test('runCharacterBuilderTurn injects <backend_capabilities> and resolves character_refs for generate_image', async () => {
        const { runCharacterBuilderTurn } = await import('../public/scripts/extensions/stable-diffusion/exploration/dialog-agent.js');
        const { createCharacterDraft } = await import('../public/scripts/extensions/stable-diffusion/exploration/dialog-draft.js');
        const { createCharacterProfileStore } = await import('../public/scripts/extensions/stable-diffusion/character-archive/store.js');

        const state = new Map();
        const profileStore = createCharacterProfileStore({
            async getGlobalState(ns) {
                return { ok: true, state: state.has(ns) ? structuredClone(state.get(ns)) : {} };
            },
            async updateGlobalState(ns, updater) {
                const prev = state.has(ns) ? structuredClone(state.get(ns)) : {};
                const next = await updater(prev);
                if (next !== null && next !== undefined) state.set(ns, structuredClone(next));
                return { ok: true, state: state.has(ns) ? structuredClone(state.get(ns)) : {} };
            },
        });
        const saved = await profileStore.upsertProfile({
            name: 'Aria',
            description: 'Silver hair, emerald cloak.',
            referenceImages: [{ path: '/user/images/_references/aria_ref.png', label: 'Default' }],
        });
        const draft = createCharacterDraft({ name: 'Aria' });

        const capturedSystems = [];
        const generatedCalls = [];
        let callCount = 0;
        const context = {
            async generateTask(opts) {
                callCount += 1;
                capturedSystems.push(opts.taskMessages[0].content);
                if (callCount === 1) {
                    return {
                        assistantText: '',
                        toolCalls: [{
                            id: 'gen_1',
                            name: 'generate_image',
                            args: {
                                prompt: 'Aria standing in a sunlit courtyard',
                                aspect_ratio: '21:9',
                                character_refs: [{ profile_id: saved.id }],
                            },
                        }],
                    };
                }
                return { assistantText: 'Portrait generated.', toolCalls: [] };
            },
        };

        const media = {
            async getCapabilities() {
                return {
                    source: 'google',
                    model: 'gemini-3-pro-image',
                    characterReferenceEnabled: true,
                    characterReferenceMode: 'text_and_image',
                    supportsCharacterReference: true,
                    maxCharacterReferences: null,
                    supportsDynamicAspectRatio: true,
                    supportsNegativePrompt: true,
                    sizingProfile: {
                        sizingMode: 'resolution_tier',
                        supportedAspectRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'],
                    },
                    availableLoras: { names: [], includeWeight: false },
                };
            },
            async generate(prompt, opts) {
                generatedCalls.push({ prompt, opts });
                return '/user/images/_studio/aria_gen.png';
            },
        };

        const result = await runCharacterBuilderTurn({
            context,
            preset: { explorationPrompt: 'Build character portrait.' },
            messages: [{ role: 'user', content: 'Generate a widescreen portrait of Aria.' }],
            draft,
            sourcePolicy: { kind: 'none' },
            profileStore,
            media,
        });

        expect(result.finalText).toBe('Portrait generated.');
        expect(capturedSystems[0]).toContain('<backend_capabilities>');
        expect(capturedSystems[0]).toContain('supported_aspect_ratios: 1:1, 2:3, 3:2, 3:4, 4:3, 4:5, 5:4, 9:16, 16:9, 21:9');
        expect(generatedCalls).toHaveLength(1);
        expect(generatedCalls[0].opts.aspectRatio).toBe('21:9');
        expect(generatedCalls[0].opts.references).toEqual([
            { imagePath: '/user/images/_references/aria_ref.png', role: 'character', label: 'Aria — Default' },
        ]);
    });
});
