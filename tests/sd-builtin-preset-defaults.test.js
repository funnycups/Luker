// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, jest, test } from '@jest/globals';
import {
    BUILTIN_PRESET_REFS,
    CURRENT_PRESET_SENTINEL,
} from '../public/scripts/lib/builtin-presets.js';
import { attachWorkbench } from './_wb-ctx.js';
import {
    buildIllustrationMainSummary,
    buildIllustrationProfileAgentSummary,
} from '../public/scripts/extensions/stable-diffusion/behavior-summary-models.js';
import { requestIllustrationPrompts } from '../public/scripts/extensions/stable-diffusion/illustration/task.js';
import { captureIllustrationInput } from '../public/scripts/extensions/stable-diffusion/illustration/execution-context.js';
import { runExplorationAgent } from '../public/scripts/extensions/stable-diffusion/exploration/agent.js';
import { runCharacterBuilderTurn } from '../public/scripts/extensions/stable-diffusion/exploration/dialog-agent.js';
import { createCharacterDraft } from '../public/scripts/extensions/stable-diffusion/exploration/dialog-draft.js';
import { createCharacterProfileStore } from '../public/scripts/extensions/stable-diffusion/character-archive/store.js';

function makeMemoryProfileStore() {
    const state = new Map();
    return createCharacterProfileStore({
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
}

function makeUiContext(overrides = {}) {
    return attachWorkbench({
        translate: (s) => String(s ?? ''),
        connectionProfiles: { list: () => [] },
        getPresetManager: () => null,
        saveSettings: jest.fn(async (_delay, opts) => { opts?.onSaved?.(); }),
        extensionSettings: { sd: {} },
        presets: {
            builtins: {
                resolvePluginPreset: (rawValue) => {
                    const trimmed = String(rawValue ?? '').trim();
                    if (!trimmed) return BUILTIN_PRESET_REFS.pluginOnly;
                    if (trimmed === CURRENT_PRESET_SENTINEL) return '';
                    return trimmed;
                },
            },
        },
        ...overrides,
    });
}

describe('SD built-in plugin-only preset defaults', () => {
    test('behavior-summary-models: illustration main summary renders built-in default, sentinel, and missing preset states', () => {
        const emptyModel = buildIllustrationMainSummary({
            enabled: true,
            autoGenerate: true,
            hasPreset: true,
            presetName: 'Default Tag',
            apiPresetName: '',
            llmPresetName: '',
            presets: ['ExistingPreset'],
        });
        expect(emptyModel.rows[0].tokens.apiPresetName.text).toBe('Follow Background Helper API');
        expect(emptyModel.rows[0].tokens.llmPresetName.text).toBe('Default (Built-in plugin-only)');
        expect(emptyModel.rows[0].tokens.llmPresetName.tone).toBe('active');

        const currentModel = buildIllustrationMainSummary({
            enabled: true,
            autoGenerate: true,
            hasPreset: true,
            presetName: 'Default Tag',
            apiPresetName: '',
            llmPresetName: CURRENT_PRESET_SENTINEL,
            presets: ['ExistingPreset'],
        });
        expect(currentModel.rows[0].tokens.llmPresetName.text).toBe('Follow active main preset');
        expect(currentModel.rows[0].tokens.llmPresetName.tone).toBe('active');

        const builtinModel = buildIllustrationMainSummary({
            enabled: true,
            autoGenerate: true,
            hasPreset: true,
            presetName: 'Default Tag',
            apiPresetName: '',
            llmPresetName: BUILTIN_PRESET_REFS.pluginOnly,
            presets: ['ExistingPreset'],
        });
        expect(builtinModel.rows[0].tokens.llmPresetName.text).toBe('Built-in · plugin-only');
        expect(builtinModel.rows[0].tokens.llmPresetName.tone).toBe('active');

        const missingModel = buildIllustrationMainSummary({
            enabled: true,
            autoGenerate: true,
            hasPreset: true,
            presetName: 'Default Tag',
            apiPresetName: '',
            llmPresetName: 'DeletedPreset',
            presets: ['ExistingPreset'],
        });
        expect(missingModel.rows[0].tokens.llmPresetName.text).toBe('DeletedPreset (missing)');
        expect(missingModel.rows[0].tokens.llmPresetName.tone).toBe('warn');
    });

    test('behavior-summary-models: profile agent summary handles built-in default, sentinel, api-only override, and missing preset', () => {
        const inheritedEmpty = buildIllustrationProfileAgentSummary({
            characterReferenceEnabled: true,
            explorationApiPreset: '',
            explorationLlmPreset: '',
            illustrationApiPreset: '',
            illustrationLlmPreset: '',
            presets: ['ExistingPreset'],
        });
        expect(inheritedEmpty.rows[1].tokens.explorationApiPreset.text).toBe('Follow Background Helper API');
        expect(inheritedEmpty.rows[1].tokens.explorationLlmPreset.text).toBe('Default (Built-in plugin-only)');
        expect(inheritedEmpty.rows[1].tokens.explorationLlmPreset.tone).toBe('active');

        const apiOnly = buildIllustrationProfileAgentSummary({
            characterReferenceEnabled: true,
            explorationApiPreset: 'ExpConn',
            explorationLlmPreset: '',
            illustrationApiPreset: 'IllConn',
            illustrationLlmPreset: 'IllPreset',
            presets: ['ExistingPreset', 'IllPreset'],
        });
        expect(apiOnly.tone).toBe('warn');
        expect(apiOnly.rows[1].tokens.explorationLlmPreset.text).toBe('Built-in · plugin-only');
        expect(apiOnly.warnings).toHaveLength(1);

        const llmOnlyCurrent = buildIllustrationProfileAgentSummary({
            characterReferenceEnabled: true,
            explorationApiPreset: '',
            explorationLlmPreset: CURRENT_PRESET_SENTINEL,
            illustrationApiPreset: 'IllConn',
            illustrationLlmPreset: 'IllPreset',
            presets: ['ExistingPreset'],
        });
        expect(llmOnlyCurrent.rows[1].tokens.explorationLlmPreset.text).toBe('Follow active main preset');
        expect(llmOnlyCurrent.rows[1].tokens.explorationLlmPreset.tone).toBe('active');

        const missingExp = buildIllustrationProfileAgentSummary({
            characterReferenceEnabled: true,
            explorationApiPreset: 'ExpConn',
            explorationLlmPreset: 'DeletedExpPreset',
            presets: ['ExistingPreset'],
        });
        expect(missingExp.rows[1].tokens.explorationLlmPreset.text).toBe('DeletedExpPreset (missing)');
        expect(missingExp.rows[1].tokens.explorationLlmPreset.tone).toBe('warn');
    });

    test('requestIllustrationPrompts resolves empty llmPresetName to luker:builtin:plugin-only and sentinel to empty string', async () => {
        const seen = [];
        const context = makeUiContext({
            async generateTask(opts) {
                seen.push(opts.llmPresetName);
                return { toolCalls: [], assistantText: '' };
            },
        });

        await requestIllustrationPrompts({
            context,
            preset: { llm: { apiPresetName: '', llmPresetName: '' } },
            taskMessages: [{ role: 'system', content: 'Illustrate' }],
        });
        await requestIllustrationPrompts({
            context,
            preset: { llm: { apiPresetName: '', llmPresetName: CURRENT_PRESET_SENTINEL } },
            taskMessages: [{ role: 'system', content: 'Illustrate' }],
        });

        expect(seen).toEqual([BUILTIN_PRESET_REFS.pluginOnly, '']);
    });

    test('captureIllustrationInput resolves illustration and exploration presets through built-in resolver', async () => {
        const captured = [];
        const context = makeUiContext({
            imageGeneration: {
                async getAvailableLoras() { return { names: [], includeWeight: false }; },
                async getCapabilities() { return { source: 'comfy', supportsCharacterReference: false }; },
            },
            async captureTaskPromptContext(opts) {
                captured.push({ scope: opts.scope, apiPresetName: opts.apiPresetName, llmPresetName: opts.llmPresetName });
                return { scope: opts.scope };
            },
        });

        await captureIllustrationInput({
            context,
            preset: {
                id: 'p1',
                illustrationPrompt: 'Illustrate.',
                llm: { apiPresetName: 'MainApi', llmPresetName: '' },
                explorationLlm: { apiPresetName: '', llmPresetName: '' },
            },
            sampleMessage: 'A lantern glows.',
        });

        await captureIllustrationInput({
            context,
            preset: {
                id: 'p2',
                illustrationPrompt: 'Illustrate.',
                llm: { apiPresetName: 'MainApi', llmPresetName: CURRENT_PRESET_SENTINEL },
                explorationLlm: { apiPresetName: 'ExpApi', llmPresetName: '' },
            },
            sampleMessage: 'A lantern glows.',
        });

        expect(captured).toEqual([
            { scope: 'preset', apiPresetName: 'MainApi', llmPresetName: BUILTIN_PRESET_REFS.pluginOnly },
            { scope: 'preset', apiPresetName: 'MainApi', llmPresetName: BUILTIN_PRESET_REFS.pluginOnly },
            { scope: 'preset', apiPresetName: 'MainApi', llmPresetName: '' },
            { scope: 'preset', apiPresetName: 'ExpApi', llmPresetName: BUILTIN_PRESET_REFS.pluginOnly },
        ]);
    });

    test('exploration agent and dialog agent resolve empty preset to luker:builtin:plugin-only and sentinel to empty string', async () => {
        const agentSeen = [];
        const dialogSeen = [];

        const context = makeUiContext({
            async generateTask(opts) {
                if (opts.taskMessages?.[0]?.content?.includes('Inspect')) {
                    agentSeen.push(opts.llmPresetName);
                } else {
                    dialogSeen.push(opts.llmPresetName);
                }
                return { toolCalls: [], assistantText: 'Done.' };
            },
        });

        await runExplorationAgent({
            context,
            profileStore: makeMemoryProfileStore(),
            targets: [{ name: 'Iris' }],
            sourcePolicy: { kind: 'none' },
            preset: {
                explorationPrompt: 'Inspect profiles.',
                llm: { apiPresetName: '', llmPresetName: '' },
                explorationLlm: { apiPresetName: '', llmPresetName: '' },
            },
        });

        await runCharacterBuilderTurn({
            context,
            preset: {
                explorationPrompt: 'Build character.',
                llm: { apiPresetName: '', llmPresetName: '' },
                explorationLlm: { apiPresetName: '', llmPresetName: CURRENT_PRESET_SENTINEL },
            },
            messages: [{ role: 'user', content: 'Hello' }],
            draft: createCharacterDraft(),
            sourcePolicy: { kind: 'none' },
            profileStore: makeMemoryProfileStore(),
            media: {
                sessionId: 'sess_1',
                getCapabilities: async () => ({ availableLoras: { names: [], includeWeight: false } }),
            },
        });

        expect(agentSeen).toEqual([BUILTIN_PRESET_REFS.pluginOnly]);
        expect(dialogSeen).toEqual(['']);
    });
});
