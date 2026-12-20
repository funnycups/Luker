import { describe, test, expect, beforeEach, afterAll, jest } from '@jest/globals';
import { createTargetRegistry } from '/scripts/iteration-library/storage/target-registry.js';
import { ensureSkillRegistryTarget } from '/scripts/iteration-library/tools/skill-iter-studio.js';

const previousLuker = globalThis.Luker;
globalThis.Luker = { getContext: () => ({ lib: {} }) };

afterAll(() => { globalThis.Luker = previousLuker; });

let registry;

beforeEach(() => {
    registry = createTargetRegistry();
});

describe('ensureSkillRegistryTarget', () => {
    test('registers the skill-registry target once', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            ensureSkillRegistryTarget(registry);
            const first = registry.resolveTarget({ type: 'skill-registry' });
            ensureSkillRegistryTarget(registry);
            expect(registry.hasTarget('skill-registry')).toBe(true);
            expect(registry.resolveTarget({ type: 'skill-registry' })).toBe(first);
            expect(warn).not.toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });

    test('read returns the addressable shape and describe names the skill', async () => {
        ensureSkillRegistryTarget(registry);
        const handler = registry.resolveTarget({ type: 'skill-registry' });
        expect(await handler.read({ type: 'skill-registry', name: 'tide-ledger', path: 'SKILL.md' }))
            .toEqual({ skill: 'tide-ledger', path: 'SKILL.md' });
        expect(handler.describe({ type: 'skill-registry', name: 'tide-ledger' })).toBe('tide-ledger');
        expect(handler.describe({ type: 'skill-registry' })).toBe('skill');
    });
});
