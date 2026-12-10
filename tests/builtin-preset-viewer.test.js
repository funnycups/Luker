/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import {
    BUILTIN_PRESET_IDS,
    BUILTIN_PRESET_REFS,
    clearBuiltinPresetCache,
} from '../public/scripts/lib/builtin-presets.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const pluginOnlyDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/presets/plugin-only.json'), 'utf8'));
const agentDirectorDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/presets/agent-director.json'), 'utf8'));

let popupCalls = [];
let nextInputResult = 'plugin-only';
let nextConfirmResult = 1;
let nextMainPopupAction = null;

class FakePopup {
    static show = {
        input: jest.fn(async (header, text, defaultValue, options) => {
            popupCalls.push({ kind: 'input', header, text, defaultValue, options });
            return nextInputResult;
        }),
        confirm: jest.fn(async (header, text, options) => {
            popupCalls.push({ kind: 'confirm', header, text, options });
            return nextConfirmResult;
        }),
    };

    constructor(content, type, inputValue, options = {}) {
        this.content = content;
        this.type = type;
        this.inputValue = inputValue;
        this.options = options;
        this.completed = false;
        this.result = undefined;
        popupCalls.push({ kind: 'text', instance: this, content, type, options });
    }

    async show() {
        this._promise = new Promise((resolve) => {
            this._resolve = resolve;
        });
        if (typeof nextMainPopupAction === 'function') {
            const action = nextMainPopupAction;
            nextMainPopupAction = null;
            queueMicrotask(() => action(this));
        }
        return this._promise;
    }

    async complete(result) {
        this.completed = true;
        this.result = result;
        this._resolve?.(result);
    }
}

let viewer;
let prevLuker;

beforeAll(async () => {
    viewer = await import('../public/scripts/lens-shared/builtin-preset-viewer.js');
});

beforeEach(() => {
    prevLuker = globalThis.Luker;
    globalThis.Luker = {
        getContext: () => ({
            Popup: FakePopup,
            POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3 },
            POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 1001, CUSTOM2: 1002 },
        }),
    };
    clearBuiltinPresetCache();
    popupCalls = [];
    nextInputResult = 'plugin-only';
    nextConfirmResult = 1;
    nextMainPopupAction = null;
    FakePopup.show.input.mockClear();
    FakePopup.show.confirm.mockClear();
    document.head.innerHTML = '';
    document.body.innerHTML = '';
});

afterEach(() => {
    if (prevLuker === undefined) {
        delete globalThis.Luker;
    } else {
        globalThis.Luker = prevLuker;
    }
});

describe('builtin-preset-viewer pure model and copy name helpers', () => {
    test('extractPresetViewerModel preserves active character_id 100001 order and untruncated contents on plugin-only.json', () => {
        const model = viewer.extractPresetViewerModel(pluginOnlyDoc);

        expect(model.enabledEntries.map(e => e.identifier)).toEqual([
            'main',
            '67a96ff2-84da-4b67-aacf-f95c61dd8f00',
            'worldInfoBefore',
            'personaDescription',
            'charDescription',
            'charPersonality',
            'scenario',
            'nsfw',
            'worldInfoAfter',
            'dialogueExamples',
            '0db2e2df-d0f2-4603-aec3-6f5c5f4dafc8',
            '7cb25d31-4677-438e-bd27-ba727a171eac',
            'chatHistory',
            '24f37e60-fa84-464b-8883-ce9d2a64b68a',
            'jailbreak',
            '22b0836d-8c7c-4703-936e-70b0b6c3abaf',
        ]);

        const byId = Object.fromEntries(model.enabledEntries.map(e => [e.identifier, e]));
        expect(byId.main.content).toBe(pluginOnlyDoc.prompts.find(p => p.identifier === 'main').content);
        expect(byId['67a96ff2-84da-4b67-aacf-f95c61dd8f00'].content).toBe('<story_context>');
        expect(byId['7cb25d31-4677-438e-bd27-ba727a171eac'].content).toBe('<user request>');
        expect(byId['22b0836d-8c7c-4703-936e-70b0b6c3abaf']).toEqual({
            identifier: '22b0836d-8c7c-4703-936e-70b0b6c3abaf',
            name: 'Start',
            role: 'user',
            marker: false,
            content: 'Now please begin.',
        });
        expect(byId.chatHistory.marker).toBe(true);
        expect(byId.jailbreak.name).toBe('Post-History Instructions');

        expect(model.disabledEntries).toHaveLength(1);
        expect(model.disabledEntries[0]).toEqual({
            identifier: 'enhanceDefinitions',
            name: 'Enhance Definitions',
            role: 'system',
            marker: false,
            content: pluginOnlyDoc.prompts.find(p => p.identifier === 'enhanceDefinitions').content,
        });

        expect(model.samplingSummary).toEqual([
            ['temperature', '1'],
            ['top_p', '1'],
            ['openai_max_tokens', '20000'],
            ['stream_openai', 'false'],
            ['function_calling', 'false'],
        ]);
        const samplingMap = Object.fromEntries(model.samplingAll);
        expect(samplingMap.openai_max_context).toBe('2000000');
        expect(samplingMap.impersonation_prompt).toBe(pluginOnlyDoc.impersonation_prompt);
        expect(samplingMap.prompts).toBeUndefined();
        expect(samplingMap.prompt_order).toBeUndefined();
    });

    test('extractPresetViewerModel preserves active order and disabled slots on agent-director.json', () => {
        const model = viewer.extractPresetViewerModel(agentDirectorDoc);

        expect(model.enabledEntries.map(e => e.identifier)).toEqual([
            'main',
            'chatHistory',
            'jailbreak',
        ]);
        expect(model.enabledEntries[0].content).toContain('<content_permission>');
        expect(model.enabledEntries[2].content).toContain('<statement>');
        expect(model.enabledEntries[2].content).toBe(agentDirectorDoc.prompts.find(p => p.identifier === 'jailbreak').content);

        expect(model.disabledEntries.map(e => e.identifier)).toEqual([
            'worldInfoBefore',
            'personaDescription',
            'charDescription',
            'charPersonality',
            'scenario',
            'nsfw',
            'worldInfoAfter',
            'dialogueExamples',
        ]);

        const samplingMap = Object.fromEntries(model.samplingAll);
        expect(samplingMap.function_calling).toBe('true');
        expect(samplingMap.tool_call_recurse_limit).toBe('30');
    });

    test('suggestCopyName returns defaultCopyName if free, else custom / numbered variant', () => {
        expect(viewer.suggestCopyName('plugin-only', ['Default'])).toBe('plugin-only');
        expect(viewer.suggestCopyName('plugin-only', ['plugin-only'])).toBe('plugin-only (custom)');
        expect(viewer.suggestCopyName('plugin-only', ['Plugin-Only'])).toBe('plugin-only (custom)');
        expect(viewer.suggestCopyName('plugin-only', ['plugin-only', 'plugin-only (custom)']))
            .toBe('plugin-only (custom 2)');
        expect(viewer.suggestCopyName('agent-director', ['agent-director'], (k) => k === '${0} (custom)' ? '${0}（自定义）' : k))
            .toBe('agent-director（自定义）');
    });
});

describe('openBuiltinPresetViewer modal flow', () => {
    test('injects stylesheet links once, renders full untruncated entries, and routes Derive button to Workbench', async () => {
        const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => pluginOnlyDoc }));
        const workbenchOpen = jest.fn(async () => ({ id: 'wb-handle' }));

        nextMainPopupAction = (instance) => {
            expect(document.head.querySelectorAll('link[href*="lens-shared/tokens.css"]')).toHaveLength(1);
            expect(document.head.querySelectorAll('link[href*="lens-shared/builtin-preset-viewer.css"]')).toHaveLength(1);
            const contentEl = instance.content;
            expect(contentEl.textContent).toContain('Built-in preset: plugin-only (read-only)');
            expect(contentEl.textContent).toContain('<story_context>');
            expect(contentEl.textContent).toContain('<user request>');
            expect(contentEl.textContent).toContain('Now please begin.');
            expect(contentEl.textContent).toContain('Enhance Definitions');

            const deriveBtn = instance.options.customButtons.find(b => b.text === 'Open as reference in Preset Workbench');
            expect(deriveBtn).toBeDefined();
            instance.complete(deriveBtn.result);
        };

        await viewer.openBuiltinPresetViewer(BUILTIN_PRESET_REFS.pluginOnly, {
            deriveMode: 'jailbreak-only',
            fetchImpl,
            workbench: { open: workbenchOpen },
            context: { getPresetManager: () => ({ getAllPresets: () => [] }) },
        });

        expect(workbenchOpen).toHaveBeenCalledWith({
            page: 'ai',
            ws: 'preset',
            launch: {
                presetMode: 'jailbreak-only',
                referencePreset: BUILTIN_PRESET_REFS.pluginOnly,
            },
        });
    });

    test('Copy to my presets (editable) prompts with suggestCopyName, confirms overwrite only when existing, saves with select: false, and invokes onCopied', async () => {
        const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => agentDirectorDoc }));
        const manager = {
            getAllPresets: jest.fn(() => ['agent-director']),
            savePreset: jest.fn(async () => {}),
        };
        const onCopied = jest.fn(async () => {});

        nextInputResult = 'agent-director';
        nextConfirmResult = 1;
        nextMainPopupAction = async (instance) => {
            const copyBtn = instance.options.customButtons.find(b => b.text === 'Copy to my presets (editable)');
            expect(copyBtn).toBeDefined();
            await copyBtn.action();
        };

        await viewer.openBuiltinPresetViewer(BUILTIN_PRESET_IDS.agentDirector, {
            fetchImpl,
            context: { getPresetManager: () => manager },
            onCopied,
        });

        expect(FakePopup.show.input).toHaveBeenCalledWith(
            expect.any(String),
            expect.any(String),
            'agent-director (custom)',
            expect.any(Object),
        );
        expect(FakePopup.show.confirm).toHaveBeenCalledTimes(1);
        expect(manager.savePreset).toHaveBeenCalledWith(
            'agent-director',
            expect.objectContaining({ name: 'agent-director' }),
            { select: false },
        );
        expect(onCopied).toHaveBeenCalledWith('agent-director');
    });

    test('Copy to my presets keeps viewer open and skips save when input is cancelled or overwrite declined', async () => {
        const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => pluginOnlyDoc }));
        const manager = {
            getAllPresets: jest.fn(() => ['plugin-only']),
            savePreset: jest.fn(async () => {}),
        };
        const onCopied = jest.fn(async () => {});

        nextInputResult = 'plugin-only';
        nextConfirmResult = 0; // Decline overwrite
        let capturedPopup;
        nextMainPopupAction = async (instance) => {
            capturedPopup = instance;
            const copyBtn = instance.options.customButtons.find(b => b.text === 'Copy to my presets (editable)');
            await copyBtn.action();
            expect(instance.completed).toBe(false);
            nextInputResult = null; // Cancel input on second try
            await copyBtn.action();
            expect(instance.completed).toBe(false);
            await instance.complete(1);
        };

        await viewer.openBuiltinPresetViewer(BUILTIN_PRESET_REFS.pluginOnly, {
            fetchImpl,
            context: { getPresetManager: () => manager },
            onCopied,
        });

        expect(capturedPopup.completed).toBe(true);
        expect(FakePopup.show.confirm).toHaveBeenCalledTimes(1);
        expect(manager.savePreset).not.toHaveBeenCalled();
        expect(onCopied).not.toHaveBeenCalled();
    });

    test('fails loudly when built-in preset fails to load', async () => {
        const fetchImpl = jest.fn(async () => ({ ok: false, status: 500, statusText: 'Error' }));
        await expect(viewer.openBuiltinPresetViewer(BUILTIN_PRESET_REFS.pluginOnly, { fetchImpl }))
            .rejects.toThrow(/plugin-only.*500/i);
        expect(popupCalls).toHaveLength(0);
    });
});
