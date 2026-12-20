import { describe, test, expect } from '@jest/globals';
import { buildDirectorDefaultSystemPrompt } from '../../public/scripts/extensions/orchestrator/director-default-prompt.js';
import {
    createFullDirectorProfile,
    createMinimalDirectorProfile,
} from '../../public/scripts/extensions/orchestrator/director-defaults.js';

describe('buildDirectorDefaultSystemPrompt: preset variants', () => {
    test('full variant references every configured Full-preset sub-agent id', () => {
        const prompt = buildDirectorDefaultSystemPrompt({ presetVariant: 'full' });
        const fullIds = createFullDirectorProfile().subAgents.map(a => a.id);
        expect(typeof prompt).toBe('string');
        expect(prompt.length).toBeGreaterThan(0);
        for (const id of fullIds) {
            expect(prompt).toContain(id);
        }
    });

    test('minimal variant references every configured Minimal-preset sub-agent id and differs from full', () => {
        const fullPrompt = buildDirectorDefaultSystemPrompt({ presetVariant: 'full' });
        const minimalPrompt = buildDirectorDefaultSystemPrompt({ presetVariant: 'minimal' });
        const minimalIds = createMinimalDirectorProfile().subAgents.map(a => a.id);
        expect(typeof minimalPrompt).toBe('string');
        expect(minimalPrompt.length).toBeGreaterThan(0);
        expect(minimalPrompt).not.toBe(fullPrompt);
        for (const id of minimalIds) {
            expect(minimalPrompt).toContain(id);
        }
    });

    test('default call with no arguments returns the full variant and never leaks caller-supplied private systemPrompts', () => {
        const defaultPrompt = buildDirectorDefaultSystemPrompt();
        const fullPrompt = buildDirectorDefaultSystemPrompt({ presetVariant: 'full' });
        expect(defaultPrompt).toBe(fullPrompt);

        const withCallerAgents = buildDirectorDefaultSystemPrompt({
            subAgents: [
                { id: 'voice_critic', description: 'x', systemPrompt: 'PRIVATE_SUBAGENT_PROMPT_MARKER_991' },
            ],
        });
        expect(withCallerAgents).toBe(fullPrompt);
        expect(withCallerAgents).not.toContain('PRIVATE_SUBAGENT_PROMPT_MARKER_991');
    });
});
