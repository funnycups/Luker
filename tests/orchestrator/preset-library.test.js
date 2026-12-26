import { jest } from '@jest/globals';

// defaults.js (transitively imported by preset-library.js) reads
// `Luker.getContext().constants.{promptRoles,wiPosition}` at module
// load time — added in 571c529c2 after the verbatim mock header in this
// plan was authored. Provide a minimal shim so module evaluation succeeds.
const __defaultStateErrors = globalThis.Luker?.getContext?.()?.stateErrors;

globalThis.Luker = {
    getContext: () => ({
        stateErrors: __defaultStateErrors,
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        },
        lib: {
            yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) },
        },
    }),
};

jest.unstable_mockModule('../../public/lib.js', async () => {
    const { default: lodash } = await import('lodash');
    return { lodash, yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) } };
});
// agenda-profile → editable-spec → agent-resolution → connection-manager →
// openai → group-chats → bookmarks → request-compression → '/lib.js' (note
// leading slash — not the same specifier as the mocked '../../public/lib.js').
// Sever the chain at the connection-manager gate so the real agent-resolution
// runs (it only pulls textgen-models.js transitively through this entry).
jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/profile-resolver.js', () => ({
    getChatCompletionConnectionProfiles: () => [],
}));
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: {},
    getContext: () => ({}),
    writeExtensionField: async () => {},
    UNSET_VALUE: Symbol('unset'),
}));
jest.unstable_mockModule('../../public/script.js', () => ({
    saveSettingsDebounced: () => {},
    saveSettings: async () => {},
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { IN_PROMPT: 0, IN_CHAT: 1 },
    substituteParams: (s) => s,
    chat_metadata: {},
    this_chid: 0,
    characters: [],
    getRequestHeaders: () => ({}),
    saveCharacterDebounced: () => {},
    menu_type: '',
    eventSource: { on: () => {}, off: () => {}, emit: () => {} },
    event_types: {},
    getExtensionPromptByName: () => '',
    saveMetadata: async () => {},
    getCurrentChatId: () => '',
    create_save: {},
    name1: '',
    buildObjectPatchOperations: () => [],
    buildObjectPatchOperationsAsync: async () => [],
    requestAsyncDiffForNextSettingsSave: () => {},
    getOneCharacter: () => null,
    select_selected_character: () => {},
    user_avatar: '',
    processDroppedFiles: () => {},
}));
jest.unstable_mockModule('../../public/scripts/world-info.js', () => ({
    world_info_position: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
    wi_anchor_position: {},
}));
jest.unstable_mockModule('../../public/scripts/utils.js', () => ({}));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    addLocaleData: () => {},
    translate: (s) => String(s ?? ''),
    t: (s) => String(s ?? ''),
}));

let lib;
beforeAll(async () => {
    lib = await import('../../public/scripts/extensions/orchestrator/preset-library.js');
});

const MODES = ['spec', 'agenda', 'loop', 'director'];

function freshSettings() {
    return {
        presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} },
        activePresetIds: { spec: '', agenda: '', loop: '', director: '' },
    };
}

describe('preset-library — CRUD on global scope', () => {
    test.each(MODES)('createPreset seeds an entry and returns its id (%s)', (mode) => {
        const settings = freshSettings();
        const id = lib.createPreset(settings, mode, 'global', { name: 'My Style' });
        expect(typeof id).toBe('string');
        expect(id.length).toBeGreaterThan(0);
        expect(settings.presetLibraries[mode][id]).toMatchObject({ name: 'My Style' });
    });

    test.each(MODES)('listPresets returns insertion order (%s)', (mode) => {
        const settings = freshSettings();
        const a = lib.createPreset(settings, mode, 'global', { name: 'A' });
        const b = lib.createPreset(settings, mode, 'global', { name: 'B' });
        const c = lib.createPreset(settings, mode, 'global', { name: 'C' });
        expect(lib.listPresets(settings, mode, { scope: 'global' }).map(p => p.id)).toEqual([a, b, c]);
    });

    test.each(MODES)('getPreset returns sanitized profile data (%s)', (mode) => {
        const settings = freshSettings();
        const id = lib.createPreset(settings, mode, 'global', { name: 'X' });
        const p = lib.getPreset(settings, mode, 'global', id);
        expect(p).toBeTruthy();
        expect(p.name).toBe('X');
    });
});

describe('preset-library — active preset resolution', () => {
    test.each(MODES)('setActivePresetId then getActivePresetId roundtrips (%s)', (mode) => {
        const settings = freshSettings();
        const id = lib.createPreset(settings, mode, 'global', { name: 'A' });
        lib.setActivePresetId(settings, mode, 'global', id);
        expect(lib.getActivePresetId(settings, mode, { scope: 'global' })).toBe(id);
    });

    test.each(MODES)('getActivePreset returns sanitized active entry (%s)', (mode) => {
        const settings = freshSettings();
        const id = lib.createPreset(settings, mode, 'global', { name: 'A' });
        lib.setActivePresetId(settings, mode, 'global', id);
        const result = lib.getActivePreset(settings, mode, { scope: 'global' });
        expect(result.ok).toBe(true);
        expect(result.state?.name).toBe('A');
    });

    test.each(MODES.filter(m => m !== 'director'))('getActivePreset on empty library re-seeds Default and returns it (%s)', (mode) => {
        const settings = freshSettings();
        // library starts empty
        const result = lib.getActivePreset(settings, mode, { scope: 'global' });
        expect(result.ok).toBe(true);
        expect(result.state?.name).toBe('Default');
        // The seeded entry should also be in the library now under id 'default'
        expect(settings.presetLibraries[mode].default).toBeTruthy();
        expect(settings.activePresetIds[mode]).toBe('default');
    });

    test('getActivePreset on empty director library re-seeds both factory entries (Full + Minimal)', () => {
        // Director's factory returns an array (B3/B4): Full first, Minimal
        // second. Seeding writes both into separate slots and activates the
        // first (Full). The mode-agnostic test above can't handle this
        // because the name and active id differ from 'Default' / 'default'.
        const settings = freshSettings();
        const result = lib.getActivePreset(settings, 'director', { scope: 'global' });
        expect(result.ok).toBe(true);
        expect(result.state?.name).toBe('Default (记忆图 + 搜索)');
        expect(settings.presetLibraries.director['default-full']).toBeTruthy();
        expect(settings.presetLibraries.director['default']).toBeTruthy();
        expect(settings.activePresetIds.director).toBe('default-full');
    });
});

describe('preset-library — delete / rename / duplicate', () => {
    test('deletePreset removes entry; deleting active falls back to first remaining', () => {
        const settings = freshSettings();
        const a = lib.createPreset(settings, 'loop', 'global', { name: 'A' });
        const b = lib.createPreset(settings, 'loop', 'global', { name: 'B' });
        const c = lib.createPreset(settings, 'loop', 'global', { name: 'C' });
        lib.setActivePresetId(settings, 'loop', 'global', b);
        expect(lib.deletePreset(settings, 'loop', 'global', b)).toBe(true);
        expect(settings.presetLibraries.loop[b]).toBeUndefined();
        expect(settings.activePresetIds.loop).toBe(a);
        // Still includes c
        expect(lib.listPresets(settings, 'loop', { scope: 'global' }).map(p => p.id)).toEqual([a, c]);
    });

    test('deleting the last preset re-seeds Default and makes it active', () => {
        // Uses 'loop' mode (a single-entry factory) rather than 'director'.
        // Director's factory now returns two entries (Full + Minimal) on
        // re-seed; the "delete both → both come back" case is covered
        // explicitly in preset-library-seed.test.js. This test guards the
        // simpler invariant: deleting the only entry of a single-entry mode
        // re-seeds Default and reactivates it.
        const settings = freshSettings();
        const id = lib.createPreset(settings, 'loop', 'global', { name: 'Only' });
        lib.setActivePresetId(settings, 'loop', 'global', id);
        lib.deletePreset(settings, 'loop', 'global', id);
        const list = lib.listPresets(settings, 'loop', { scope: 'global' });
        expect(list).toHaveLength(1);
        expect(list[0].id).toBe('default');
        expect(settings.activePresetIds.loop).toBe('default');
    });

    test('deleting the last character-scope preset leaves the library empty', () => {
        // Regression: previously, deleting the last character-scope preset
        // would re-seed a factory Default into the card, creating a
        // phantom override that `hasCharacter*Override` reads as true.
        // The user-visible bug: "Clear Character Override" appeared to do
        // nothing because the next render would immediately re-seed.
        // Now the library stays empty and activeId is '' so callers fall
        // back to the global active preset.
        const settings = { presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} }, activePresetIds: {} };
        const ctx = { characters: [{ avatar: 'alice.png', data: { extensions: { orchestrator: {} } } }] };
        const id = lib.createPreset(settings, 'director', 'character',
            { name: 'OnlyOne' }, { context: ctx, avatar: 'alice.png' });
        lib.setActivePresetId(settings, 'director', 'character', id,
            { context: ctx, avatar: 'alice.png' });
        lib.deletePreset(settings, 'director', 'character', id, { context: ctx, avatar: 'alice.png' });
        const cardExt = ctx.characters[0].data.extensions.orchestrator;
        expect(Object.keys(cardExt.presetLibraries.director)).toHaveLength(0);
        expect(cardExt.activePresetIds.director).toBe('');
    });

    test('renamePreset updates name without changing id', () => {
        const settings = freshSettings();
        const id = lib.createPreset(settings, 'spec', 'global', { name: 'Old' });
        expect(lib.renamePreset(settings, 'spec', 'global', id, { name: 'New' })).toBe(true);
        expect(settings.presetLibraries.spec[id].name).toBe('New');
    });

    test('duplicatePreset deep-clones source under a fresh id', () => {
        const settings = freshSettings();
        const a = lib.createPreset(settings, 'agenda', 'global', { name: 'Source' });
        settings.presetLibraries.agenda[a].planner.systemPrompt = 'SOURCE-MARKER';
        const dup = lib.duplicatePreset(settings, 'agenda', 'global', a, { name: 'Copy' });
        expect(dup).not.toBe(a);
        expect(settings.presetLibraries.agenda[dup].name).toBe('Copy');
        expect(settings.presetLibraries.agenda[dup].planner.systemPrompt).toBe('SOURCE-MARKER');
        // Mutating duplicate must not bleed back to source
        settings.presetLibraries.agenda[dup].planner.systemPrompt = 'CHANGED';
        expect(settings.presetLibraries.agenda[a].planner.systemPrompt).toBe('SOURCE-MARKER');
    });
});

describe('preset-library — writeActivePreset + character scope', () => {
    function makeCardContext(avatar, extPayload) {
        return {
            characters: [{
                avatar,
                data: { extensions: { orchestrator: extPayload || {} } },
            }],
        };
    }

    test('writeActivePreset replaces active entry payload in-place', () => {
        const settings = freshSettings();
        const id = lib.createPreset(settings, 'loop', 'global', { name: 'X' });
        lib.setActivePresetId(settings, 'loop', 'global', id);
        lib.writeActivePreset(settings, 'loop', 'global', { system_prompt: 'NEW-PROMPT' });
        expect(settings.presetLibraries.loop[id].system_prompt).toBe('NEW-PROMPT');
        // Name is preserved across the rewrite
        expect(settings.presetLibraries.loop[id].name).toBe('X');
    });

    test('character-scope createPreset writes into the card data', () => {
        const settings = freshSettings();
        const ctx = makeCardContext('alice.png');
        const id = lib.createPreset(settings, 'director', 'character',
            { name: 'CardOnly' }, { context: ctx, avatar: 'alice.png' });
        const ext = ctx.characters[0].data.extensions.orchestrator;
        expect(ext.presetLibraries.director[id].name).toBe('CardOnly');
    });

    test('writeActivePreset on character scope rewrites the card entry', () => {
        const settings = freshSettings();
        const ctx = makeCardContext('alice.png');
        const id = lib.createPreset(settings, 'director', 'character',
            { name: 'CardOnly' }, { context: ctx, avatar: 'alice.png' });
        lib.setActivePresetId(settings, 'director', 'character', id,
            { context: ctx, avatar: 'alice.png' });
        lib.writeActivePreset(settings, 'director', 'character',
            { mainAgent: { systemPrompt: 'CARD-PROMPT' } },
            { context: ctx, avatar: 'alice.png' });
        const entry = ctx.characters[0].data.extensions.orchestrator.presetLibraries.director[id];
        expect(entry.mainAgent.systemPrompt).toBe('CARD-PROMPT');
    });
});

describe('preset-library — character-scope absence behavior', () => {
    test('card with no card-scope library returns null — does NOT auto-seed', () => {
        // Regression: previously, character-scope getActivePreset would
        // synthesize a factory Default into the card on first touch
        // whenever the card had no preset library. That silently made
        // `hasCharacter*Override` flip to true and made "Clear Character
        // Override" a no-op (the next render would re-seed immediately).
        // Now the call returns null and the card data is untouched;
        // callers fall back to the global active preset.
        const settings = { presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} }, activePresetIds: {} };
        const ctx = { characters: [{ avatar: 'bob.png', data: { extensions: { orchestrator: {} } } }] };
        const result = lib.getActivePreset(settings, 'director', { scope: 'character', context: ctx, avatar: 'bob.png' });
        // Envelope is `{ok: true, state: null}` — character scope with no
        // card-scope library legitimately resolves to "no preset" (caller
        // is expected to fall back to global active).
        expect(result.ok).toBe(true);
        expect(result.state).toBeNull();
        // Card data must not be mutated by a phantom seed.
        const cardLib = ctx.characters[0].data.extensions.orchestrator.presetLibraries?.director || {};
        expect(Object.keys(cardLib)).toHaveLength(0);
    });
});

describe('preset-library — legacy override migration', () => {
    test('legacy override.loop on a card is migrated to presetLibraries.loop.default on first read', () => {
        const settings = { presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} }, activePresetIds: {} };
        const character = { avatar: 'alice.png', data: { extensions: { orchestrator: {
            override: { mode: 'loop', loop: { enabled: true, system_prompt: 'MY-CUSTOM', updatedAt: 42 } },
        } } } };
        const ctx = { characters: [character] };

        const result = lib.getActivePreset(settings, 'loop', { scope: 'character', context: ctx, avatar: 'alice.png' });
        expect(result.ok).toBe(true);
        expect(result.state?.system_prompt).toBe('MY-CUSTOM');

        const cardExt = character.data.extensions.orchestrator;
        expect(cardExt.presetLibraries.loop.default.system_prompt).toBe('MY-CUSTOM');
        expect(cardExt.activePresetIds.loop).toBe('default');
        // Legacy enabled flag is translated into the new flat container.
        expect(cardExt.overrideEnabled.loop).toBe(true);
        // Legacy payload is stripped so subsequent renders do not re-migrate.
        expect(cardExt.override.loop).toBeUndefined();
        // The override envelope is preserved as the mode pin.
        expect(cardExt.override.mode).toBe('loop');
    });

    test('legacy spec override migrates spec+presets and translates the top-level enabled flag', () => {
        const settings = { presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} }, activePresetIds: {} };
        const character = { avatar: 'alice.png', data: { extensions: { orchestrator: {
            override: {
                mode: 'spec',
                enabled: false,
                spec: { stages: [{ id: 's1', mode: 'serial', nodes: [{ id: 'n1', preset: 'p1' }] }] },
                presets: { p1: { systemPrompt: 'KEEP' } },
                updatedAt: 99,
            },
        } } } };
        const ctx = { characters: [character] };

        lib.getActivePreset(settings, 'spec', { scope: 'character', context: ctx, avatar: 'alice.png' });

        const cardExt = character.data.extensions.orchestrator;
        expect(cardExt.presetLibraries.spec.default.spec.stages).toHaveLength(1);
        expect(cardExt.presetLibraries.spec.default.presets.p1.systemPrompt).toBe('KEEP');
        expect(cardExt.overrideEnabled.spec).toBe(false);
        expect(cardExt.override.spec).toBeUndefined();
        expect(cardExt.override.presets).toBeUndefined();
        expect(cardExt.override.enabled).toBeUndefined();
    });

    test('second read is a no-op when the library already exists', () => {
        const settings = { presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} }, activePresetIds: {} };
        const character = { avatar: 'alice.png', data: { extensions: { orchestrator: {
            presetLibraries: { loop: { existing: { name: 'Existing', system_prompt: 'ALREADY' } } },
            activePresetIds: { loop: 'existing' },
            override: { mode: 'loop' },
        } } } };
        const ctx = { characters: [character] };

        const result = lib.getActivePreset(settings, 'loop', { scope: 'character', context: ctx, avatar: 'alice.png' });
        expect(result.ok).toBe(true);
        expect(result.state?.system_prompt).toBe('ALREADY');
        // No `default` slot synthesized on top of the existing library.
        expect(character.data.extensions.orchestrator.presetLibraries.loop.default).toBeUndefined();
    });

    test('migration does not clobber a pre-existing overrideEnabled flag', () => {
        const settings = { presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} }, activePresetIds: {} };
        const character = { avatar: 'alice.png', data: { extensions: { orchestrator: {
            override: { mode: 'loop', loop: { enabled: true, system_prompt: 'MIGRATE' } },
            overrideEnabled: { loop: false },
        } } } };
        const ctx = { characters: [character] };

        lib.getActivePreset(settings, 'loop', { scope: 'character', context: ctx, avatar: 'alice.png' });

        // The user's explicit `false` from the new shape wins over the
        // legacy `true` — the migration must not flip it back on.
        expect(character.data.extensions.orchestrator.overrideEnabled.loop).toBe(false);
    });
});

describe('preset-library — migration persistence hook', () => {
    afterEach(() => {
        // Reset to default no-op so cross-test pollution doesn't survive.
        lib.setMigrationPersistHook(null);
    });

    test('hook fires once per migration with (context, avatar, mode)', () => {
        // Gap 2: migrateLegacyCardOverrideForMode mutates the in-memory
        // card blob into the new shape, but until something writes the
        // card back to disk the legacy fields keep getting re-migrated
        // on every reload. The hook is how main.js wires a debounced
        // persistOrchestratorCharacterExtension into the migration so
        // the new shape actually settles.
        const calls = [];
        lib.setMigrationPersistHook((context, avatar, mode) => {
            calls.push({ avatar, mode });
        });
        const settings = { presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} }, activePresetIds: {} };
        const character = { avatar: 'alice.png', data: { extensions: { orchestrator: {
            override: { mode: 'loop', loop: { enabled: true, system_prompt: 'NEEDS-PERSIST' } },
        } } } };
        const ctx = { characters: [character] };

        lib.getActivePreset(settings, 'loop', { scope: 'character', context: ctx, avatar: 'alice.png' });

        expect(calls).toEqual([{ avatar: 'alice.png', mode: 'loop' }]);
    });

    test('hook is NOT fired on a second read (migration was already done)', () => {
        const calls = [];
        lib.setMigrationPersistHook((context, avatar, mode) => {
            calls.push({ avatar, mode });
        });
        const settings = { presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} }, activePresetIds: {} };
        const character = { avatar: 'alice.png', data: { extensions: { orchestrator: {
            override: { mode: 'loop', loop: { enabled: true, system_prompt: 'P' } },
        } } } };
        const ctx = { characters: [character] };

        lib.getActivePreset(settings, 'loop', { scope: 'character', context: ctx, avatar: 'alice.png' });
        lib.getActivePreset(settings, 'loop', { scope: 'character', context: ctx, avatar: 'alice.png' });

        // First read migrates and fires the hook. Second read sees the
        // already-populated library and is a no-op.
        expect(calls).toHaveLength(1);
    });

    test('hook is NOT fired when there is no legacy payload to migrate', () => {
        const calls = [];
        lib.setMigrationPersistHook((context, avatar, mode) => {
            calls.push({ avatar, mode });
        });
        const settings = { presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} }, activePresetIds: {} };
        const character = { avatar: 'alice.png', data: { extensions: { orchestrator: {
            presetLibraries: { loop: { existing: { name: 'Existing', system_prompt: 'ALREADY' } } },
            activePresetIds: { loop: 'existing' },
        } } } };
        const ctx = { characters: [character] };

        lib.getActivePreset(settings, 'loop', { scope: 'character', context: ctx, avatar: 'alice.png' });

        expect(calls).toEqual([]);
    });

    test('hook is tolerant of being unregistered (null clears it)', () => {
        const calls = [];
        lib.setMigrationPersistHook((context, avatar, mode) => {
            calls.push({ avatar, mode });
        });
        lib.setMigrationPersistHook(null);

        const settings = { presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} }, activePresetIds: {} };
        const character = { avatar: 'alice.png', data: { extensions: { orchestrator: {
            override: { mode: 'loop', loop: { enabled: true, system_prompt: 'P' } },
        } } } };
        const ctx = { characters: [character] };

        // Must not throw; just no callback fired.
        lib.getActivePreset(settings, 'loop', { scope: 'character', context: ctx, avatar: 'alice.png' });
        expect(calls).toEqual([]);
    });
});

describe('preset-library — single-scope model (slot empty = global)', () => {
    function makeCardContext(avatar, extPayload) {
        return {
            characters: [{
                avatar,
                data: { extensions: { orchestrator: extPayload || {} } },
            }],
        };
    }

    test('setActivePresetId character empty string clears the slot and keeps the library', () => {
        const settings = freshSettings();
        const ctx = makeCardContext('alice.png', {
            presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} },
            activePresetIds: { spec: '', agenda: '', loop: '', director: '' },
        });
        const id = lib.createPreset(settings, 'spec', 'character',
            { name: 'CardPreset' }, { context: ctx, avatar: 'alice.png' });
        lib.setActivePresetId(settings, 'spec', 'character', id, { context: ctx, avatar: 'alice.png' });
        expect(lib.setActivePresetId(settings, 'spec', 'character', '', { context: ctx, avatar: 'alice.png' })).toBe(true);
        const ext = ctx.characters[0].data.extensions.orchestrator;
        expect(ext.activePresetIds.spec).toBe('');
        // Library preserved so the user can switch back without rebuilding.
        expect(Object.keys(ext.presetLibraries.spec)).toContain(id);
        // Global scope empty-string is still rejected (never a valid write).
        expect(lib.setActivePresetId(settings, 'spec', 'global', '')).toBe(false);
    });
});

describe('preset-library — mode list, seeding, and legacy migration', () => {
    test('allModes follows ORCH_PRESET_MODES and makeModeMap creates fresh per-mode containers', async () => {
        const { ORCH_PRESET_MODES, makeModeMap } = await import('../../public/scripts/extensions/orchestrator/preset-modes.js');
        const { ORCH_EXECUTION_MODES } = await import('../../public/scripts/extensions/orchestrator/defaults.js');
        expect([...ORCH_PRESET_MODES]).toEqual(['spec', 'agenda', 'loop', 'director']);
        expect(Object.isFrozen(ORCH_PRESET_MODES)).toBe(true);
        expect(lib.allModes()).toEqual([...ORCH_PRESET_MODES]);
        expect(lib.allModes()).not.toBe(lib.allModes());
        expect(ORCH_EXECUTION_MODES.filter((mode) => mode !== 'single')).toEqual([...ORCH_PRESET_MODES]);

        const a = makeModeMap(() => ({}));
        const b = makeModeMap(() => ({}));
        expect(a).toEqual({ spec: {}, agenda: {}, loop: {}, director: {} });
        expect(a).not.toBe(b);
        expect(a.spec).not.toBe(a.agenda);
    });

    test('migrateGlobalLegacyToLibraries migrates all 4 modes idempotently and seeds fresh installs', () => {
        const settings = {
            loopProfile: { system_prompt: 'LOOP-LEGACY', max_rounds: 10 },
            directorProfile: { mainAgent: { systemPrompt: 'DIR-LEGACY' } },
            orchestrationSpec: { stages: [{ id: 'only', mode: 'serial', nodes: ['x'] }] },
            presets: { x: { systemPrompt: 'P', userPromptTemplate: 'U' } },
            agendaPlanner: { systemPrompt: 'AP', userPromptTemplate: 'AT' },
            agendaAgents: { z: { systemPrompt: 'AG', userPromptTemplate: 'UG' } },
            agendaFinalAgentId: 'z',
            agendaPlannerMaxRounds: 7,
            agendaMaxConcurrentAgents: 2,
            agendaMaxTotalRuns: 30,
        };
        lib.migrateGlobalLegacyToLibraries(settings);
        expect(settings.presetLibraries.loop.default.system_prompt).toBe('LOOP-LEGACY');
        expect(settings.presetLibraries.director.default.mainAgent.systemPrompt).toBe('DIR-LEGACY');
        expect(settings.presetLibraries.spec.default.spec.stages.length).toBeGreaterThan(0);
        expect(settings.presetLibraries.agenda.default.planner.systemPrompt).toBe('AP');
        expect(settings.activePresetIds).toEqual({ spec: 'default', agenda: 'default', loop: 'default', director: 'default' });
        expect(settings.loopProfile).toBeUndefined();
        expect(settings.directorProfile).toBeUndefined();
        const snapshot = JSON.stringify(settings.presetLibraries);
        lib.migrateGlobalLegacyToLibraries(settings);
        expect(JSON.stringify(settings.presetLibraries)).toBe(snapshot);

        const fresh = {};
        lib.migrateGlobalLegacyToLibraries(fresh);
        expect(Object.keys(fresh.presetLibraries.director).sort()).toEqual(['default', 'default-full']);
        expect(fresh.activePresetIds.director).toBe('default-full');
        expect(fresh.presetLibraries.director['default-full'].subAgents.map(a => a.id)).toContain('memory_curator');
    });

    test('director factory seeds Full and Minimal entries, re-seeds on full deletion, while other modes seed one entry', () => {
        const settings = {
            presetLibraries: { spec: {}, agenda: {}, loop: {}, director: {} },
            activePresetIds: { spec: '', agenda: '', loop: '', director: '' },
        };
        lib.getActivePreset(settings, 'director', { scope: 'global' });
        expect(Object.keys(settings.presetLibraries.director).sort()).toEqual(['default', 'default-full']);
        expect(settings.activePresetIds.director).toBe('default-full');
        expect(settings.presetLibraries.director['default-full'].subAgents.map(a => a.id)).toContain('memory_curator');
        expect(settings.presetLibraries.director.default.subAgents.map(a => a.id)).not.toContain('memory_curator');

        lib.deletePreset(settings, 'director', 'global', 'default');
        lib.deletePreset(settings, 'director', 'global', 'default-full');
        expect(Object.keys(settings.presetLibraries.director).sort()).toEqual(['default', 'default-full']);

        lib.getActivePreset(settings, 'loop', { scope: 'global' });
        expect(Object.keys(settings.presetLibraries.loop)).toEqual(['default']);
    });
});
