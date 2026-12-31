import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import yaml from 'yaml';
import { installBrowserModuleContext } from '../util/browser-module-context.js';

let browserEnv;
let overrides;
let presetLibrary;
beforeAll(async () => {
    browserEnv = installBrowserModuleContext({
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        },
        extensionSettings: { orchestrator: {} },
        lib: { yaml },
    });
    overrides = await import('../../public/scripts/extensions/orchestrator/character-overrides.js');
    presetLibrary = await import('../../public/scripts/extensions/orchestrator/preset-library.js');
});

afterAll(() => {
    browserEnv?.restore();
});

function makeCtx(avatar, ext) {
    return { characters: [{ avatar, data: { extensions: { orchestrator: ext || {} } } }] };
}

describe('character-overrides — single-scope runtime derivation', () => {
    test('card with populated active slot reads as character runtime scope', () => {
        const ctx = makeCtx('alice.png', {
            presetLibraries: { loop: { id1: { name: 'A' } } },
            activePresetIds: { loop: 'id1' },
        });
        expect(overrides.getRuntimePresetScope(ctx, 'alice.png', 'loop')).toBe('character');
        expect(overrides.getCharacterActivePresetId(ctx, 'alice.png', 'loop')).toBe('id1');
    });

    test('card with empty active slot reads as global even when library is populated', () => {
        // Single-scope model: the user picked a global preset for this
        // card. The library stays on the card, but the empty slot means
        // the global active preset runs.
        const ctx = makeCtx('alice.png', {
            presetLibraries: { loop: { id1: { name: 'A' } } },
            activePresetIds: { loop: '' },
        });
        expect(overrides.getRuntimePresetScope(ctx, 'alice.png', 'loop')).toBe('global');
        expect(overrides.getCharacterActivePresetId(ctx, 'alice.png', 'loop')).toBe('');
    });

    test('missing activePresetIds container reads as global', () => {
        const ctx = makeCtx('alice.png', {
            presetLibraries: { loop: { id1: { name: 'A' } } },
        });
        expect(overrides.getRuntimePresetScope(ctx, 'alice.png', 'loop')).toBe('global');
    });

    test('no avatar always reads as global', () => {
        const ctx = makeCtx('alice.png', {
            presetLibraries: { loop: { id1: { name: 'A' } } },
            activePresetIds: { loop: 'id1' },
        });
        expect(overrides.getRuntimePresetScope(ctx, '', 'loop')).toBe('global');
    });
});

describe('character-overrides — overrideEnabled flag migration', () => {
    test('enabled true keeps/fills card active id, false clears, flag removed', () => {
        const ctx = makeCtx('alice.png', {
            presetLibraries: {
                spec: { p1: { name: 'P1', spec: { stages: [] } } },
                loop: { l1: { name: 'L1' } },
            },
            activePresetIds: { spec: 'p1', loop: '' },
            overrideEnabled: { spec: true, loop: false },
        });
        expect(overrides.migrateCardOverrideEnabledFlags(ctx, 'alice.png')).toBe(true);
        const ext = ctx.characters[0].data.extensions.orchestrator;
        expect(ext.activePresetIds.spec).toBe('p1');
        expect(ext.activePresetIds.loop).toBe('');
        expect(ext.overrideEnabled).toBeUndefined();
    });

    test('enabled true with empty slot fills the first library key', () => {
        const ctx = makeCtx('alice.png', {
            presetLibraries: { agenda: { a1: { name: 'A1' } } },
            activePresetIds: { agenda: '' },
            overrideEnabled: { agenda: true },
        });
        overrides.migrateCardOverrideEnabledFlags(ctx, 'alice.png');
        expect(ctx.characters[0].data.extensions.orchestrator.activePresetIds.agenda).toBe('a1');
    });

    test('no-op when no flag field present', () => {
        const ctx = makeCtx('alice.png', {
            presetLibraries: { spec: { p1: { name: 'P1', spec: { stages: [] } } } },
            activePresetIds: { spec: 'p1' },
        });
        expect(overrides.migrateCardOverrideEnabledFlags(ctx, 'alice.png')).toBe(false);
        expect(ctx.characters[0].data.extensions.orchestrator.activePresetIds.spec).toBe('p1');
    });
});

describe('character-overrides — preset library reads', () => {
    test('presetLibraries.loop is exposed as-is', () => {
        const ctx = makeCtx('alice.png', {
            presetLibraries: { loop: { foo: { name: 'Foo', system_prompt: 'NEW' } } },
            activePresetIds: { loop: 'foo' },
        });
        const lib = overrides.getCharacterPresetLibrary(ctx, 'alice.png', 'loop');
        expect(Object.keys(lib)).toEqual(['foo']);
        expect(overrides.getCharacterActivePresetId(ctx, 'alice.png', 'loop')).toBe('foo');
    });

    test('empty library returns {} (no synthetic fallback)', () => {
        const ctx = makeCtx('alice.png', {});
        expect(overrides.getCharacterPresetLibrary(ctx, 'alice.png', 'loop')).toEqual({});
        expect(overrides.getCharacterActivePresetId(ctx, 'alice.png', 'loop')).toBe('');
    });

    test('overrideEnabled.loop=true migrates to a filled slot (card runs)', () => {
        // Superseded by the single-scope model: the runtime decision is
        // now `getRuntimePresetScope` (active slot non-empty). The legacy
        // flag is consumed once by `migrateCardOverrideEnabledFlags`.
        const ctx = makeCtx('alice.png', {
            presetLibraries: { loop: { id1: { name: 'A' } } },
            activePresetIds: { loop: 'id1' },
            overrideEnabled: { loop: true },
        });
        overrides.migrateCardOverrideEnabledFlags(ctx, 'alice.png');
        expect(overrides.getRuntimePresetScope(ctx, 'alice.png', 'loop')).toBe('character');
    });

    test('overrideEnabled.loop=false migrates to an empty slot (global runs)', () => {
        const ctx = makeCtx('alice.png', {
            presetLibraries: { loop: { id1: { name: 'A' } } },
            activePresetIds: { loop: 'id1' },
            overrideEnabled: { loop: false },
        });
        overrides.migrateCardOverrideEnabledFlags(ctx, 'alice.png');
        expect(overrides.getRuntimePresetScope(ctx, 'alice.png', 'loop')).toBe('global');
    });

    test('missing overrideEnabled container reads as disabled', () => {
        const ctx = makeCtx('alice.png', {
            presetLibraries: { loop: { id1: { name: 'A' } } },
            activePresetIds: { loop: 'id1' },
        });
        expect(overrides.getRuntimePresetScope(ctx, 'alice.png', 'loop')).toBe('character');
    });

    test('freshly imported legacy card with only override.<mode>.enabled migrates to a filled slot', () => {
        // Regression: imports through /api/characters/import write the
        // card's `data.extensions.orchestrator` blob verbatim, no
        // migration. A legacy card whose loop override was authored under
        // the pre-preset-library shape has the on/off flag at
        // `override.loop.enabled`. The legacy payload migration seeds the
        // library + active id; after the flag migration the slot is
        // filled, so the runtime scope is character.
        const ctx = makeCtx('alice.png', {
            override: { mode: 'loop', loop: { enabled: true, system_prompt: 'LEGACY' } },
        });
        // Legacy payload migration (existing) seeds library + active id.
        presetLibrary.migrateAndPersistLegacyCardOverrideForMode(ctx, 'alice.png', 'loop');
        // Flag migration consumes overrideEnabled (seeded by the legacy
        // migration) and settles the slot.
        overrides.migrateCardOverrideEnabledFlags(ctx, 'alice.png');
        expect(overrides.getRuntimePresetScope(ctx, 'alice.png', 'loop')).toBe('character');
        expect(overrides.getCharacterActivePresetId(ctx, 'alice.png', 'loop')).not.toBe('');
    });

    test('legacy spec card with top-level override.enabled=true migrates to a filled slot', () => {
        const ctx = makeCtx('alice.png', {
            override: {
                mode: 'spec',
                enabled: true,
                spec: { stages: [{ id: 's1', mode: 'serial', nodes: [{ id: 'n1', preset: 'p1' }] }] },
                presets: { p1: { systemPrompt: 'KEEP' } },
            },
        });
        presetLibrary.migrateAndPersistLegacyCardOverrideForMode(ctx, 'alice.png', 'spec');
        overrides.migrateCardOverrideEnabledFlags(ctx, 'alice.png');
        expect(overrides.getRuntimePresetScope(ctx, 'alice.png', 'spec')).toBe('character');
    });

    test('legacy override.<mode>.enabled=false on import migrates to an empty slot', () => {
        // The legacy flag must be read literally — a card whose creator
        // turned the override off must NOT flip on after migration.
        const ctx = makeCtx('alice.png', {
            override: { mode: 'loop', loop: { enabled: false, system_prompt: 'LEGACY' } },
        });
        presetLibrary.migrateAndPersistLegacyCardOverrideForMode(ctx, 'alice.png', 'loop');
        overrides.migrateCardOverrideEnabledFlags(ctx, 'alice.png');
        expect(overrides.getRuntimePresetScope(ctx, 'alice.png', 'loop')).toBe('global');
    });

    test('new-shape overrideEnabled.<mode> wins over the legacy flag during migration', () => {
        // If both the new flag and a stale legacy flag are present
        // (mid-migration card), the explicit new value wins. Otherwise
        // the user's flick-the-toggle-off action from after the migration
        // would be silently overridden by the pre-migration default.
        const ctx = makeCtx('alice.png', {
            override: { mode: 'loop', loop: { enabled: true } },
            overrideEnabled: { loop: false },
            presetLibraries: { loop: { id1: { name: 'A' } } },
            activePresetIds: { loop: 'id1' },
        });
        overrides.migrateCardOverrideEnabledFlags(ctx, 'alice.png');
        expect(overrides.getRuntimePresetScope(ctx, 'alice.png', 'loop')).toBe('global');
    });
});

describe('clearCharacterExtensionForMode — drops per-mode preset library', () => {
    test('drops only target mode across loop/director/agenda/spec and re-pins or clears override.mode', () => {
        const before = {
            override: { mode: 'loop' },
            presetLibraries: {
                spec: { default: { name: 'Default', spec: {}, presets: {} } },
                loop: { id1: { name: 'A', system_prompt: 'X' } },
            },
            activePresetIds: { spec: 'default', loop: 'id1' },
            overrideEnabled: { spec: true, loop: true },
        };
        const afterLoop = overrides.clearCharacterExtensionForMode(before, 'loop');
        expect(afterLoop.presetLibraries?.loop).toBeUndefined();
        expect(afterLoop.activePresetIds?.loop).toBeUndefined();
        expect(afterLoop.overrideEnabled?.loop).toBeUndefined();
        expect(afterLoop.presetLibraries?.spec).toEqual({ default: { name: 'Default', spec: {}, presets: {} } });
        expect(afterLoop.activePresetIds?.spec).toBe('default');
        expect(afterLoop.overrideEnabled?.spec).toBe(true);
        expect(afterLoop.override?.mode).toBe('spec');

        const ctxLoop = { characters: [{ avatar: 'a.png', data: { extensions: { orchestrator: afterLoop } } }] };
        expect(overrides.getRuntimePresetScope(ctxLoop, 'a.png', 'loop')).toBe('global');

        const afterSpec = overrides.clearCharacterExtensionForMode(afterLoop, 'spec');
        expect(afterSpec.override).toBeUndefined();
        expect(afterSpec.overrideEnabled).toBeUndefined();

        for (const mode of ['director', 'agenda']) {
            const cleared = overrides.clearCharacterExtensionForMode({
                presetLibraries: { [mode]: { id1: { name: 'A' } } },
                activePresetIds: { [mode]: 'id1' },
            }, mode);
            expect(cleared.presetLibraries?.[mode]).toBeUndefined();
            const ctx = { characters: [{ avatar: 'a.png', data: { extensions: { orchestrator: cleared } } }] };
            expect(overrides.getRuntimePresetScope(ctx, 'a.png', mode)).toBe('global');
        }

        expect(overrides.clearCharacterExtensionForMode(null, 'loop')).toEqual({});
        expect(overrides.clearCharacterExtensionForMode({}, 'loop')).toEqual({});

        const unknown = overrides.clearCharacterExtensionForMode({
            presetLibraries: { spec: { s1: { name: 'S' } }, loop: { l1: { name: 'L' } } },
            activePresetIds: { spec: 's1', loop: 'l1' },
        }, 'garbage');
        expect(unknown.presetLibraries?.spec).toBeUndefined();
        expect(unknown.presetLibraries?.loop).toEqual({ l1: { name: 'L' } });
    });
});
