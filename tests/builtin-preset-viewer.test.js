// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import {
    extractPresetViewerModel,
    suggestCopyName,
} from '../public/scripts/lens-shared/builtin-preset-viewer.js';

const SYNTHETIC_PRESET = {
    temperature: 1,
    top_p: 0.95,
    openai_max_tokens: 4096,
    openai_max_context: 128000,
    stream_openai: false,
    function_calling: true,
    impersonation_prompt: 'Write as user.',
    prompts: [
        { identifier: 'main', name: 'Main Prompt', role: 'system', content: 'System instructions' },
        { identifier: 'chatHistory', name: 'Chat History', marker: true },
        { identifier: 'jailbreak', name: 'Post-History Instructions', role: 'system', content: 'Keep grounded.' },
        { identifier: 'enhanceDefinitions', name: 'Enhance Definitions', role: 'system', content: 'Optional detail' },
        { identifier: 'start', name: 'Start', role: 'user', content: 'Now please begin.' },
    ],
    prompt_order: [
        {
            character_id: 100001,
            order: [
                { identifier: 'main', enabled: true },
                { identifier: 'chatHistory', enabled: true },
                { identifier: 'jailbreak', enabled: true },
                { identifier: 'start', enabled: true },
                { identifier: 'enhanceDefinitions', enabled: false },
            ],
        },
    ],
};

describe('builtin-preset-viewer pure model and copy name helpers', () => {
    test('extractPresetViewerModel preserves active character_id 100001 order, disabled entries, and sampling fields without leaking prompt arrays', () => {
        const model = extractPresetViewerModel(SYNTHETIC_PRESET);

        expect(model.enabledEntries.map(e => e.identifier)).toEqual([
            'main',
            'chatHistory',
            'jailbreak',
            'start',
        ]);
        const byId = Object.fromEntries(model.enabledEntries.map(e => [e.identifier, e]));
        expect(byId.main.content).toBe('System instructions');
        expect(byId.chatHistory.marker).toBe(true);
        expect(byId.start).toEqual({
            identifier: 'start',
            name: 'Start',
            role: 'user',
            marker: false,
            content: 'Now please begin.',
        });

        expect(model.disabledEntries).toEqual([
            {
                identifier: 'enhanceDefinitions',
                name: 'Enhance Definitions',
                role: 'system',
                marker: false,
                content: 'Optional detail',
            },
        ]);

        expect(model.samplingSummary).toEqual([
            ['temperature', '1'],
            ['top_p', '0.95'],
            ['openai_max_tokens', '4096'],
            ['stream_openai', 'false'],
            ['function_calling', 'true'],
        ]);
        const samplingMap = Object.fromEntries(model.samplingAll);
        expect(samplingMap.openai_max_context).toBe('128000');
        expect(samplingMap.impersonation_prompt).toBe('Write as user.');
        expect(samplingMap.prompts).toBeUndefined();
        expect(samplingMap.prompt_order).toBeUndefined();
    });

    test('suggestCopyName returns defaultCopyName if free, else custom / numbered variant', () => {
        expect(suggestCopyName('plugin-only', ['Default'])).toBe('plugin-only');
        expect(suggestCopyName('plugin-only', ['plugin-only'])).toBe('plugin-only (custom)');
        expect(suggestCopyName('plugin-only', ['Plugin-Only'])).toBe('plugin-only (custom)');
        expect(suggestCopyName('plugin-only', ['plugin-only', 'plugin-only (custom)']))
            .toBe('plugin-only (custom 2)');
        expect(suggestCopyName('agent-director', ['agent-director'], (k) => k === '${0} (custom)' ? '${0}（自定义）' : k))
            .toBe('agent-director（自定义）');
    });
});
