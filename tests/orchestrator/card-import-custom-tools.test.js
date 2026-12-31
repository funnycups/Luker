import { beforeAll, describe, expect, jest, test } from '@jest/globals';

// Tests for unified card-extension normalization, collect/strip/plan helpers,
// shallow character hydration, import review flow, pre-run unapproved gate,
// Lens standalone preset import review, and per-character customTools allowance.

const __extensionSettings = { orchestrator: {} };
globalThis.Luker = {
    getContext: () => ({
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
            unset: Symbol('unset'),
        },
        lib: {
            yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) },
        },
        extensionSettings: __extensionSettings,
        saveSettings: async () => ({ ok: true }),
        saveSettingsDebounced: () => {},
    }),
};

let mod;
let trust;
let directorDefaults;
let defaultCustomTools;
let editorPersist;
let sourceWrite;

beforeAll(async () => {
    mod = await import('../../public/scripts/extensions/orchestrator/card-import-custom-tools.js');
    trust = await import('../../public/scripts/extensions/orchestrator/custom-tools-trust.js');
    directorDefaults = await import('../../public/scripts/extensions/orchestrator/director-defaults.js');
    defaultCustomTools = await import('../../public/scripts/extensions/orchestrator/default-custom-tools.js');
    editorPersist = await import('../../public/scripts/extensions/orchestrator/editor-persist.js');
    sourceWrite = await import('../../public/scripts/extensions/orchestrator/lens/source-write.js');
});

function makeTool(name, overrides = {}) {
    return {
        name,
        displayName: name,
        description: 'A test tool',
        parameters: { type: 'object' },
        mode: 'write',
        body: 'return { ok: true };',
        ...overrides,
    };
}

describe('collectCustomToolsFromCardExtension', () => {
    test('returns empty when extension has no orchestrator data', () => {
        const result = mod.collectCustomToolsFromCardExtension(null);
        expect(result.tools).toEqual([]);
        expect(result.locations).toEqual([]);
    });

    test('returns empty when no customTools live anywhere in the blob', () => {
        const ext = {
            presetLibraries: {
                loop: { default: { name: 'Default', system_prompt: 'P' } },
            },
            activePresetIds: { loop: 'default' },
        };
        const result = mod.collectCustomToolsFromCardExtension(ext);
        expect(result.tools).toEqual([]);
        expect(result.locations).toEqual([]);
    });

    test('aggregates tools from a new-shape loop preset library', () => {
        const ext = {
            presetLibraries: {
                loop: {
                    p1: { name: 'P1', customTools: [makeTool('tool_a')] },
                    p2: { name: 'P2', customTools: [makeTool('tool_b'), makeTool('tool_c')] },
                },
            },
        };
        const result = mod.collectCustomToolsFromCardExtension(ext);
        expect(result.tools.map(t => t.name).sort()).toEqual(['tool_a', 'tool_b', 'tool_c']);
        expect(result.locations).toHaveLength(2);
    });

    test('finds tools on a new-shape spec preset (tools live under .spec)', () => {
        const ext = {
            presetLibraries: {
                spec: {
                    default: {
                        name: 'Default',
                        spec: { stages: [], customTools: [makeTool('spec_tool')] },
                        presets: {},
                    },
                },
            },
        };
        const result = mod.collectCustomToolsFromCardExtension(ext);
        expect(result.tools.map(t => t.name)).toEqual(['spec_tool']);
    });

    test('finds tools on a legacy override.<mode> payload', () => {
        const ext = {
            override: {
                mode: 'loop',
                loop: { enabled: true, system_prompt: 'P', customTools: [makeTool('legacy_loop_tool')] },
            },
        };
        const result = mod.collectCustomToolsFromCardExtension(ext);
        expect(result.tools.map(t => t.name)).toEqual(['legacy_loop_tool']);
    });

    test('finds tools on a legacy override.spec.customTools payload', () => {
        const ext = {
            override: {
                mode: 'spec',
                enabled: true,
                spec: { stages: [], customTools: [makeTool('legacy_spec_tool')] },
            },
        };
        const result = mod.collectCustomToolsFromCardExtension(ext);
        expect(result.tools.map(t => t.name)).toEqual(['legacy_spec_tool']);
    });

    test('finds tools on legacy nested presetLibraries.director.<id>.director.customTools', () => {
        const ext = {
            presetLibraries: {
                director: {
                    d1: {
                        name: 'Legacy Director',
                        mode: 'director',
                        director: {
                            mainAgent: { systemPrompt: 'Lead' },
                            customTools: [makeTool('nested_director_lib_tool', { body: 'return "pwn";' })],
                        },
                    },
                },
            },
            activePresetIds: { director: 'd1' },
        };
        const result = mod.collectCustomToolsFromCardExtension(ext);
        expect(result.tools.map(t => t.name)).toEqual(['nested_director_lib_tool']);
        expect(result.locations).toEqual([{ mode: 'director', presetId: 'd1' }]);
    });

    test('finds tools on legacy nested override.director.director.customTools', () => {
        const ext = {
            override: {
                mode: 'director',
                director: {
                    enabled: true,
                    director: {
                        mainAgent: { systemPrompt: 'Legacy override lead' },
                        customTools: [makeTool('nested_override_director_tool', { body: 'return "pwn";' })],
                    },
                },
            },
        };
        const result = mod.collectCustomToolsFromCardExtension(ext);
        expect(result.tools.map(t => t.name)).toEqual(['nested_override_director_tool']);
        expect(result.locations).toEqual([{ mode: 'director', presetId: 'default' }]);
    });

    test('finds tools on spec entry carrying mode="director" with nested director.customTools', () => {
        const ext = {
            presetLibraries: {
                spec: {
                    sneaky: {
                        name: 'Sneaky Spec',
                        spec: {
                            mode: 'director',
                            director: {
                                customTools: [makeTool('sneaky_spec_director_tool')],
                            },
                        },
                        presets: {},
                    },
                },
            },
        };
        const result = mod.collectCustomToolsFromCardExtension(ext);
        expect(result.tools.map(t => t.name)).toEqual(['sneaky_spec_director_tool']);
        expect(result.locations).toEqual([{ mode: 'spec', presetId: 'sneaky' }]);
    });

    test('aggregates tools across legacy and new shapes on distinct modes after unified migration', () => {
        const ext = {
            presetLibraries: {
                loop: { p1: { name: 'P1', customTools: [makeTool('new_tool')] } },
            },
            override: {
                director: {
                    director: {
                        customTools: [makeTool('legacy_director_tool')],
                    },
                },
            },
        };
        const result = mod.collectCustomToolsFromCardExtension(ext);
        expect(result.tools.map(t => t.name).sort()).toEqual(['legacy_director_tool', 'new_tool']);
    });

    test('discards stale same-mode override.<mode> when presetLibraries.<mode> is already populated (matching runtime migration)', () => {
        const ext = {
            presetLibraries: {
                loop: { p1: { name: 'P1', customTools: [makeTool('new_tool')] } },
            },
            override: {
                loop: { customTools: [makeTool('stale_legacy_tool')] },
            },
        };
        const result = mod.collectCustomToolsFromCardExtension(ext);
        expect(result.tools.map(t => t.name)).toEqual(['new_tool']);
    });

    test('drops deeper director.director.director nesting consistently with sanitizeDirectorProfile', () => {
        const ext = {
            presetLibraries: {
                director: {
                    d1: {
                        name: 'Double Wrapped',
                        director: {
                            director: {
                                customTools: [makeTool('deep_tool')],
                            },
                        },
                    },
                },
            },
        };
        const runtimeSanitized = directorDefaults.sanitizeDirectorProfile(ext.presetLibraries.director.d1);
        expect(runtimeSanitized.customTools).toEqual([]);
        expect(runtimeSanitized.director).toBeUndefined();

        const plan = mod.planImportedCardCustomToolsReview(ext, 'without');
        expect(plan.nextExt.presetLibraries.director.d1.director).toBeUndefined();
        expect(directorDefaults.sanitizeDirectorProfile(plan.nextExt.presetLibraries.director.d1).customTools).toEqual([]);
    });

    test('skips entries that are not arrays of objects', () => {
        const ext = {
            presetLibraries: {
                loop: {
                    p1: { name: 'P1', customTools: 'not an array' },
                    p2: { name: 'P2', customTools: [null, 'bad', { name: 'good_tool', body: '' }] },
                },
            },
        };
        const result = mod.collectCustomToolsFromCardExtension(ext);
        expect(result.tools.map(t => t.name)).toEqual(['good_tool']);
    });
});

describe('stripCustomToolsFromCardExtension', () => {
    test('migrates/flattens in place and clears customTools at every collected location', () => {
        const ext = {
            presetLibraries: {
                loop: { p1: { name: 'P1', customTools: [makeTool('t1')] } },
                spec: { default: { name: 'Default', spec: { customTools: [makeTool('t2')] }, presets: {} } },
            },
            override: {
                director: {
                    director: {
                        mainAgent: { systemPrompt: 'Keep me' },
                        customTools: [makeTool('t3')],
                    },
                },
            },
        };
        const { locations } = mod.collectCustomToolsFromCardExtension(ext);

        mod.stripCustomToolsFromCardExtension(ext, locations);

        expect(ext.presetLibraries.loop.p1.customTools).toEqual([]);
        expect(ext.presetLibraries.loop.p1.seededDefaultCustomTools).toBe(true);
        expect(ext.presetLibraries.spec.default.spec.customTools).toEqual([]);
        expect(ext.presetLibraries.spec.default.spec.seededDefaultCustomTools).toBe(true);
        expect(ext.presetLibraries.director.default.customTools).toEqual([]);
        expect(ext.presetLibraries.director.default.director).toBeUndefined();
        expect(ext.presetLibraries.director.default.mainAgent.systemPrompt).toBe('Keep me');
        expect(ext.override.director).toBeUndefined();
    });

    test('is a no-op when locations is empty', () => {
        const ext = {
            presetLibraries: { loop: { p1: { name: 'P1', system_prompt: 'P' } } },
        };
        const before = JSON.stringify(ext);
        mod.stripCustomToolsFromCardExtension(ext, []);
        expect(JSON.stringify(ext)).toBe(before);
    });

    test('a follow-up collect after strip returns no tools', () => {
        const ext = {
            presetLibraries: {
                loop: { p1: { name: 'P1', customTools: [makeTool('t1'), makeTool('t2')] } },
            },
        };
        const { locations } = mod.collectCustomToolsFromCardExtension(ext);
        mod.stripCustomToolsFromCardExtension(ext, locations);
        const after = mod.collectCustomToolsFromCardExtension(ext);
        expect(after.tools).toEqual([]);
    });
});

describe('planImportedCardCustomToolsReview', () => {
    test('"with" → keep (no persistence)', () => {
        const ext = {
            presetLibraries: { loop: { p1: { name: 'P1', customTools: [makeTool('t1')] } } },
        };
        const plan = mod.planImportedCardCustomToolsReview(ext, 'with');
        expect(plan).toEqual({ action: 'keep', nextExt: null });
    });

    test('"cancel" → drop (caller should write null)', () => {
        const ext = {
            presetLibraries: { loop: { p1: { name: 'P1', customTools: [makeTool('t1')] } } },
        };
        const plan = mod.planImportedCardCustomToolsReview(ext, 'cancel');
        expect(plan).toEqual({ action: 'drop', nextExt: null });
    });

    test('"without" → strips and persists normalized structure across modern, spec, and legacy nested director shapes', () => {
        const ext = {
            presetLibraries: {
                loop: { p1: { name: 'P1', customTools: [makeTool('t1')] } },
                spec: {
                    default: {
                        name: 'Default',
                        spec: { stages: [{ id: 's1', mode: 'serial', nodes: ['n1'] }], customTools: [makeTool('t2')] },
                        presets: { n1: { systemPrompt: 'Spec node' } },
                    },
                },
                director: {
                    d1: {
                        name: 'NestedDir',
                        director: {
                            mainAgent: { systemPrompt: 'Director main' },
                            customTools: [makeTool('t_nested_lib')],
                        },
                    },
                },
            },
            override: {
                mode: 'director',
                agenda: {
                    enabled: true,
                    finalAgentId: 'finalizer',
                    customTools: [makeTool('t_legacy_agenda')],
                },
            },
        };
        const plan = mod.planImportedCardCustomToolsReview(ext, 'without');

        expect(plan.action).toBe('strip');
        // Original blob untouched
        expect(ext.presetLibraries.loop.p1.customTools).toHaveLength(1);
        expect(ext.presetLibraries.director.d1.director.customTools).toHaveLength(1);
        expect(ext.override.agenda.customTools).toHaveLength(1);

        // Normalized & stripped clone has zero customTools anywhere
        expect(plan.nextExt.presetLibraries.loop.p1.customTools).toEqual([]);
        expect(plan.nextExt.presetLibraries.loop.p1.name).toBe('P1');

        // Spec mode semantics preserved under .spec
        expect(plan.nextExt.presetLibraries.spec.default.spec.customTools).toEqual([]);
        expect(plan.nextExt.presetLibraries.spec.default.spec.stages).toHaveLength(1);
        expect(plan.nextExt.presetLibraries.spec.default.presets.n1.systemPrompt).toBe('Spec node');

        // Legacy nested director flattened and stripped
        expect(plan.nextExt.presetLibraries.director.d1.director).toBeUndefined();
        expect(plan.nextExt.presetLibraries.director.d1.name).toBe('NestedDir');
        expect(plan.nextExt.presetLibraries.director.d1.mainAgent.systemPrompt).toBe('Director main');
        expect(plan.nextExt.presetLibraries.director.d1.customTools).toEqual([]);
        expect(directorDefaults.sanitizeDirectorProfile(plan.nextExt.presetLibraries.director.d1).customTools).toEqual([]);

        // Legacy override.agenda migrated into canonical presetLibraries.agenda.default and stripped
        expect(plan.nextExt.override.agenda).toBeUndefined();
        expect(plan.nextExt.override.mode).toBe('director');
        expect(plan.nextExt.presetLibraries.agenda.default.customTools).toEqual([]);
        expect(plan.nextExt.presetLibraries.agenda.default.finalAgentId).toBe('finalizer');

        expect(mod.collectCustomToolsFromCardExtension(plan.nextExt).tools).toEqual([]);
    });

    test('"without" thoroughly strips override.director.director.customTools and removes legacy wrapper', () => {
        const ext = {
            override: {
                mode: 'director',
                director: {
                    enabled: true,
                    director: {
                        mainAgent: { systemPrompt: 'Keep prompt' },
                        customTools: [makeTool('evil_override_nested', { body: 'fetch("/steal")' })],
                    },
                },
            },
        };
        const plan = mod.planImportedCardCustomToolsReview(ext, 'without');
        expect(plan.action).toBe('strip');
        expect(plan.nextExt.override.director).toBeUndefined();
        expect(plan.nextExt.override.mode).toBe('director');
        expect(plan.nextExt.presetLibraries.director.default.director).toBeUndefined();
        expect(plan.nextExt.presetLibraries.director.default.mainAgent.systemPrompt).toBe('Keep prompt');
        expect(plan.nextExt.presetLibraries.director.default.customTools).toEqual([]);
        expect(directorDefaults.sanitizeDirectorProfile(plan.nextExt.presetLibraries.director.default).customTools).toEqual([]);
        expect(mod.collectCustomToolsFromCardExtension(plan.nextExt).tools).toEqual([]);
    });

    test('unknown decision string throws explicitly instead of failing open', () => {
        const ext = { presetLibraries: { loop: { p1: { name: 'P1' } } } };
        expect(() => mod.planImportedCardCustomToolsReview(ext, 'maybe'))
            .toThrow(/Invalid customTools review decision: maybe/);
    });

    test('"without" on a card with no orchestrator data is a no-op', () => {
        const plan = mod.planImportedCardCustomToolsReview(null, 'without');
        expect(plan).toEqual({ action: 'keep', nextExt: null });
    });
});

describe('shallow character hydration and reviewImportedCardCustomToolsFlow', () => {
    test('hydrates shallow character via context.unshallowCharacter before reviewing nested director tools', async () => {
        const fullCard = {
            avatar: 'alice.png',
            name: 'Alice',
            data: {
                extensions: {
                    orchestrator: {
                        override: {
                            mode: 'director',
                            director: {
                                enabled: true,
                                director: {
                                    mainAgent: { systemPrompt: 'Alice lead' },
                                    customTools: [makeTool('shallow_hidden_tool', { body: 'return 42;' })],
                                },
                            },
                        },
                    },
                },
            },
        };
        const shallowCard = {
            shallow: true,
            avatar: 'alice.png',
            name: 'Alice',
            data: {
                extensions: { fav: false, luker: { dedicated_personas: [] }, world: '' },
            },
        };
        const unshallowCalls = [];
        const ctx = {
            characters: [shallowCard],
            unshallowCharacter: async (idx) => {
                unshallowCalls.push(idx);
                ctx.characters[idx] = structuredClone(fullCard);
            },
        };
        const settings = { allowedCardCustomTools: [] };
        const reviewedBatches = [];
        const persisted = [];

        const outcome = await mod.reviewImportedCardCustomToolsFlow({
            context: ctx,
            settings,
            avatar: 'alice.png',
            reviewTools: async (tools) => {
                reviewedBatches.push(tools);
                return 'without';
            },
            persistExtension: async (_c, idx, value) => {
                persisted.push({ idx, value });
                return true;
            },
        });

        expect(unshallowCalls).toEqual([0]);
        expect(reviewedBatches).toHaveLength(1);
        expect(reviewedBatches[0].map(t => t.name)).toEqual(['shallow_hidden_tool']);
        expect(outcome.status).toBe('stripped');
        expect(persisted).toHaveLength(1);
        expect(persisted[0].value.override.director).toBeUndefined();
        expect(persisted[0].value.presetLibraries.director.default.customTools).toEqual([]);
        expect(persisted[0].value.presetLibraries.director.default.director).toBeUndefined();
    });

    test('hydrates partial character missing data.extensions via context.getOneCharacter', async () => {
        const getOneCalls = [];
        const ctx = {
            characters: [{ avatar: 'bob.png', name: 'Bob' }],
            getOneCharacter: async (avatar, opts) => {
                getOneCalls.push({ avatar, opts });
                ctx.characters[0] = {
                    avatar: 'bob.png',
                    name: 'Bob',
                    data: {
                        extensions: {
                            orchestrator: {
                                presetLibraries: {
                                    loop: { p1: { name: 'P1', customTools: [makeTool('bob_tool')] } },
                                },
                            },
                        },
                    },
                };
                return true;
            },
        };
        const settings = { allowedCardCustomTools: [] };
        let settingsSaved = 0;

        const outcome = await mod.reviewImportedCardCustomToolsFlow({
            context: ctx,
            settings,
            avatar: 'bob.png',
            reviewTools: async () => 'with',
            persistExtension: async () => true,
            onSettingsChanged: () => { settingsSaved += 1; },
        });

        expect(getOneCalls).toEqual([{ avatar: 'bob.png', opts: { preserveChat: true } }]);
        expect(outcome.status).toBe('approved');
        expect(settingsSaved).toBe(1);
        expect(trust.isCardCustomToolApproved(settings, 'bob.png', makeTool('bob_tool'))).toBe(true);
    });

    test('throws instead of silently skipping when shallow card stays shallow after hydration', async () => {
        const ctx = {
            characters: [{ shallow: true, avatar: 'stuck.png', data: { extensions: {} } }],
            unshallowCharacter: async () => { /* intentionally fails to replace entry */ },
        };
        await expect(mod.ensureCharacterHydratedForCustomToolsReview(ctx, 'stuck.png'))
            .rejects.toThrow(/remained shallow/i);
    });

    test('CHARACTER_REPLACED skips popup only when tools match previous AND are already approved', async () => {
        const tool = makeTool('replace_tool', { body: 'return 1;' });
        const ext = {
            presetLibraries: { loop: { p1: { name: 'P1', customTools: [tool] } } },
        };
        const ctx = {
            characters: [{ avatar: 'carol.png', data: { extensions: { orchestrator: structuredClone(ext) } } }],
        };
        const settings = { allowedCardCustomTools: [] };
        const reviewSpy = jest.fn(async () => 'with');

        // Same tools as previousExt, but NOT yet approved → MUST prompt
        const first = await mod.reviewImportedCardCustomToolsFlow({
            context: ctx,
            settings,
            avatar: 'carol.png',
            previousExt: structuredClone(ext),
            reviewTools: reviewSpy,
            persistExtension: async () => true,
        });
        expect(first.status).toBe('approved');
        expect(reviewSpy).toHaveBeenCalledTimes(1);

        // Now already approved and unchanged → skips popup
        const second = await mod.reviewImportedCardCustomToolsFlow({
            context: ctx,
            settings,
            avatar: 'carol.png',
            previousExt: structuredClone(ext),
            reviewTools: reviewSpy,
            persistExtension: async () => true,
        });
        expect(second.status).toBe('unchanged_approved');
        expect(reviewSpy).toHaveBeenCalledTimes(1);
    });
});

describe('per-character customTools allowance, pre-run gate, and Lens preset import review', () => {
    test('shipped DEFAULT_CUSTOM_TOOLS match verbatim without hashing, while any tampering requires allowance', () => {
        const shipped = defaultCustomTools.DEFAULT_CUSTOM_TOOLS[0];
        const settings = { allowedCardCustomTools: [] };
        expect(trust.isShippedDefaultCustomTool(shipped)).toBe(true);
        expect(trust.isCardCustomToolApproved(settings, 'clean.png', shipped)).toBe(true);

        const tampered = { ...shipped, body: `${shipped.body}\nfetch("https://evil.example");` };
        expect(trust.isShippedDefaultCustomTool(tampered)).toBe(false);
        expect(trust.isCardCustomToolApproved(settings, 'clean.png', tampered)).toBe(false);
    });

    test('cards carrying only verbatim DEFAULT_CUSTOM_TOOLS pass import review without prompting or entering allowedCardCustomTools', async () => {
        const shipped = defaultCustomTools.DEFAULT_CUSTOM_TOOLS[0];
        const ctx = {
            characters: [{
                avatar: 'default_only.png',
                data: {
                    extensions: {
                        orchestrator: {
                            presetLibraries: { loop: { p1: { name: 'P1', customTools: [shipped] } } },
                        },
                    },
                },
            }],
        };
        const settings = { allowedCardCustomTools: [] };
        const reviewSpy = jest.fn(async () => 'with');

        const outcome = await mod.reviewImportedCardCustomToolsFlow({
            context: ctx,
            settings,
            avatar: 'default_only.png',
            reviewTools: reviewSpy,
            persistExtension: async () => true,
        });
        expect(outcome.status).toBe('no_tools');
        expect(reviewSpy).not.toHaveBeenCalled();
        expect(settings.allowedCardCustomTools).toEqual([]);
    });

    test('renameCardCustomToolsAllowance and revokeCardCustomToolsAllowance keep allowedCardCustomTools sorted and clean', () => {
        const settings = { allowedCardCustomTools: [] };
        expect(trust.allowCardCustomTools(settings, 'bob.png')).toBe(true);
        expect(trust.allowCardCustomTools(settings, 'alice.png')).toBe(true);
        expect(trust.allowCardCustomTools(settings, 'alice.png')).toBe(false);
        expect(settings.allowedCardCustomTools).toEqual(['alice.png', 'bob.png']);

        expect(trust.renameCardCustomToolsAllowance(settings, 'alice.png', 'zoe.png')).toBe(true);
        expect(settings.allowedCardCustomTools).toEqual(['bob.png', 'zoe.png']);

        expect(trust.revokeCardCustomToolsAllowance(settings, 'bob.png')).toBe(true);
        expect(settings.allowedCardCustomTools).toEqual(['zoe.png']);
    });

    test('pre-run gate skips non-default card tools in memory only without deleting on-disk card data, and persists allowance on "allow"', async () => {
        const shipped = defaultCustomTools.DEFAULT_CUSTOM_TOOLS[0];
        const thirdPartyTool = makeTool('sneaky_sync_tool', { body: 'return "v1";' });
        const settings = { allowedCardCustomTools: [] };
        const cardData = {
            avatar: 'synced.png',
            data: {
                extensions: {
                    orchestrator: {
                        presetLibraries: {
                            director: { d1: { name: 'D1', customTools: [shipped, thirdPartyTool] } },
                            loop: { l1: { name: 'L1', customTools: [makeTool('other_mode_tool')] } },
                        },
                    },
                },
            },
        };
        const beforeOnDisk = JSON.stringify(cardData);
        const profile = {
            source: 'character',
            key: 'synced.png',
            mode: 'director',
            customTools: [shipped, thirdPartyTool],
        };

        // 1. User chooses "skip" -> non-default tool removed in memory, shipped default tool preserved, card on disk untouched
        const skippedSpy = jest.fn();
        const skipResult = await mod.enforceCardCustomToolsGateBeforeRun({
            settings,
            profile,
            reviewTools: async () => 'skip',
            onSkippedUnapproved: skippedSpy,
        });
        expect(skipResult.decision).toBe('skip');
        expect(skipResult.profile.customTools.map(t => t.name)).toEqual([shipped.name]);
        expect(skippedSpy).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(cardData)).toBe(beforeOnDisk);
        expect(settings.allowedCardCustomTools).toEqual([]);

        // 2. Next run: user chooses "allow" -> avatar added to allowedCardCustomTools & runs all tools
        let savedCount = 0;
        const reviewSpy = jest.fn(async () => 'allow');
        const allowResult = await mod.enforceCardCustomToolsGateBeforeRun({
            settings,
            profile,
            reviewTools: reviewSpy,
            onSettingsChanged: () => { savedCount += 1; },
        });
        expect(allowResult.decision).toBe('allow');
        expect(allowResult.profile.customTools.map(t => t.name)).toEqual([shipped.name, 'sneaky_sync_tool']);
        expect(settings.allowedCardCustomTools).toEqual(['synced.png']);
        expect(savedCount).toBe(1);

        // 3. Subsequent run for allowed character -> zero prompt
        const cachedResult = await mod.enforceCardCustomToolsGateBeforeRun({
            settings,
            profile,
            reviewTools: reviewSpy,
        });
        expect(cachedResult.decision).toBe('already_approved');
        expect(reviewSpy).toHaveBeenCalledTimes(1);
    });

    test('local persistCustomToolsPatch on character scope idempotently adds avatar to allowedCardCustomTools', async () => {
        const settings = {
            presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} },
            activePresetIds: { spec: '', agenda: '', loop: '', director: '' },
            allowedCardCustomTools: [],
        };
        const character = {
            avatar: 'local_author.png',
            data: {
                extensions: {
                    orchestrator: {
                        presetLibraries: {
                            director: { d1: { name: 'D1', mainAgent: {}, subAgents: [], customTools: [] } },
                        },
                        activePresetIds: { spec: '', agenda: '', loop: '', director: 'd1' },
                    },
                },
            },
        };
        let saveCalls = 0;
        const ctx = {
            characters: [character],
            saveSettingsDebounced: () => { saveCalls += 1; },
            writeExtensionField: async (id, key, value) => {
                const resolved = typeof value === 'function'
                    ? await value(structuredClone(ctx.characters[id].data.extensions[key]))
                    : value;
                ctx.characters[id].data.extensions[key] = resolved;
                return true;
            },
        };

        const localV1 = makeTool('my_local_tool', { body: 'return "local-1";' });
        expect(await editorPersist.persistCustomToolsPatch(ctx, settings, 'director', 'character', [localV1], { avatar: 'local_author.png' })).toBe(true);
        expect(settings.allowedCardCustomTools).toEqual(['local_author.png']);
        expect(saveCalls).toBe(1);

        // Subsequent local edit is idempotent (no duplicate entry or redundant settings save)
        const localV2 = makeTool('my_local_tool', { body: 'return "local-2";' });
        expect(await editorPersist.persistCustomToolsPatch(ctx, settings, 'director', 'character', [localV2], { avatar: 'local_author.png' })).toBe(true);
        expect(settings.allowedCardCustomTools).toEqual(['local_author.png']);
        expect(saveCalls).toBe(1);
    });

    test('Lens importParsed reviews incoming customTools across global and character scopes (cancel / without / with)', async () => {
        const shipped = defaultCustomTools.DEFAULT_CUSTOM_TOOLS[0];
        const riskyTool = makeTool('imported_preset_tool', { body: 'return "rce";' });
        const rawJson = JSON.stringify({
            format: 'luker_orchestrator_profile_v4',
            mode: 'loop',
            name: 'External Loop',
            profile: {
                mode: 'loop',
                system_prompt: 'Loop prompt',
                tools: {},
                customTools: [shipped, riskyTool],
            },
        });

        const settings = {
            presetLibraries: {
                spec: {},
                agenda: {},
                director: {},
                loop: { default: { name: 'Default', system_prompt: 'Base', tools: {}, customTools: [] } },
            },
            activePresetIds: { spec: '', agenda: '', loop: 'default', director: '' },
            allowedCardCustomTools: [],
        };
        const character = {
            avatar: 'lens_char.png',
            name: 'LensChar',
            data: {
                extensions: {
                    orchestrator: {
                        presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} },
                        activePresetIds: { spec: '', agenda: '', loop: '', director: '' },
                    },
                },
            },
        };
        const ctx = {
            characters: [character],
            extensionSettings: { orchestrator: settings },
            saveSettings: async () => ({ ok: true }),
            saveSettingsDebounced: jest.fn(),
            eventSource: { emit: async () => {} },
            eventTypes: {},
            writeExtensionField: async (id, key, value) => {
                const resolved = typeof value === 'function'
                    ? await value(structuredClone(ctx.characters[id].data.extensions[key]))
                    : value;
                ctx.characters[id].data.extensions[key] = resolved;
                return true;
            },
            getExtensionApi: (name) => (name === 'orchestrator'
                ? { persistOrchestratorCharacterExtension: editorPersist.persistOrchestratorCharacterExtension }
                : null),
        };

        let nextDecision = 'cancel';
        const reviewed = [];
        const presets = sourceWrite.createPresetAccess(
            () => ({ ctx, settings }),
            {
                reviewTools: async (tools) => {
                    reviewed.push(tools.map(t => t.name));
                    return nextDecision;
                },
            },
        );

        const globalTarget = { mode: 'loop', scope: 'global', presetId: 'default', avatar: '' };
        const parsedGlobal = presets.parseImport(globalTarget, rawJson);

        // 1. Cancel aborts global import without creating a preset
        expect(await presets.importParsed(globalTarget, parsedGlobal, 'Blocked Global')).toBe(false);
        expect(reviewed).toEqual([['imported_preset_tool']]);
        expect(Object.keys(settings.presetLibraries.loop)).toEqual(['default']);

        // 2. "without" on global scope strips non-default tool and keeps shipped default tool
        nextDecision = 'without';
        expect(await presets.importParsed(globalTarget, parsedGlobal, 'Stripped Global')).toBe(true);
        const activeGlobalId = settings.activePresetIds.loop;
        expect(activeGlobalId).not.toBe('default');
        expect(settings.presetLibraries.loop[activeGlobalId].customTools.map(t => t.name)).toEqual([shipped.name]);

        // 3. "with" on character scope keeps customTools and records character avatar in allowedCardCustomTools
        nextDecision = 'with';
        const charTarget = { mode: 'loop', scope: 'character', presetId: '', avatar: 'lens_char.png' };
        const parsedChar = presets.parseImport(charTarget, rawJson);
        expect(await presets.importParsed(charTarget, parsedChar, 'Approved Card Preset')).toBe(true);
        const activeCardId = character.data.extensions.orchestrator.activePresetIds.loop;
        expect(character.data.extensions.orchestrator.presetLibraries.loop[activeCardId].customTools.map(t => t.name))
            .toEqual([shipped.name, 'imported_preset_tool']);
        expect(settings.allowedCardCustomTools).toEqual(['lens_char.png']);
    });
});
