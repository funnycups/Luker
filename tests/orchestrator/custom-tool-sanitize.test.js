import { describe, test, expect, jest, beforeAll } from '@jest/globals';
import { sanitizeCustomTools } from '../../public/scripts/extensions/orchestrator/custom-tools-sanitize.js';

// defaults.js (transitively imported by the sanitizers) reads
// `Luker.getContext().constants.{promptRoles,wiPosition}` at module
// load time after upstream commit 571c529c2. Provide a minimal shim so
// module evaluation succeeds.
globalThis.Luker = {
    getContext: () => ({
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        },
        lib: {
            yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) },
        },
    }),
};

// Sibling sanitizers (sanitizeSpec / sanitizeAgendaWorkingProfile /
// sanitizeDirectorProfile) transitively import `public/lib.js` —
// a build-time bundle that doesn't exist under jest. Mock the bundle
// (and the thin `extensions.js` / `script.js` shims that pull it in)
// so the sanitizers can load.

jest.unstable_mockModule('../../public/lib.js', () => ({
    Popper: {},
    lodash: {},
    yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) },
    default: {},
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: { orchestrator: {} },
    getContext: () => ({}),
    writeExtensionField: () => {},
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
}));

jest.unstable_mockModule('../../public/scripts/world-info.js', () => ({
    world_info_position: { before: 0, after: 1 },
    wi_anchor_position: {},
}));

// Stub the connection-manager gate so the real agent-resolution.js can load
// without pulling textgen-models.js → document.addEventListener under Node.
jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/profile-resolver.js', () => ({
    getChatCompletionConnectionProfiles: () => [],
}));

let sanitizeLoopProfile;
let sanitizeSpec;
let sanitizeAgendaWorkingProfile;
let sanitizeDirectorProfile;
beforeAll(async () => {
    ({ sanitizeLoopProfile } = await import('../../public/scripts/extensions/orchestrator/persistence.js'));
    ({ sanitizeSpec } = await import('../../public/scripts/extensions/orchestrator/spec-schema.js'));
    ({ sanitizeAgendaWorkingProfile } = await import('../../public/scripts/extensions/orchestrator/agenda-profile.js'));
    ({ sanitizeDirectorProfile } = await import('../../public/scripts/extensions/orchestrator/director-defaults.js'));
});

describe('sanitizeCustomTools', () => {
    test('returns [] for non-array input', () => {
        expect(sanitizeCustomTools(null)).toEqual([]);
        expect(sanitizeCustomTools(undefined)).toEqual([]);
        expect(sanitizeCustomTools({})).toEqual([]);
        expect(sanitizeCustomTools('nope')).toEqual([]);
    });

    test('drops entries with invalid name', () => {
        const out = sanitizeCustomTools([
            { name: '', description: 'd', parameters: {}, mode: 'read', body: '' },
            { name: '0bad_start', description: 'd', parameters: {}, mode: 'read', body: '' },
            { name: 'has space', description: 'd', parameters: {}, mode: 'read', body: '' },
            { name: 'too_long_'.repeat(20), description: 'd', parameters: {}, mode: 'read', body: '' },
            { name: 'good_name', description: 'd', parameters: {}, mode: 'read', body: '' },
        ]);
        expect(out).toHaveLength(1);
        expect(out[0].name).toBe('good_name');
    });

    test('dedupes by name (later wins, console.warn)', () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const out = sanitizeCustomTools([
            { name: 'a', description: 'first', parameters: {}, mode: 'read', body: '' },
            { name: 'a', description: 'second', parameters: {}, mode: 'write', body: '' },
        ]);
        expect(out).toHaveLength(1);
        expect(out[0].description).toBe('second');
        expect(out[0].mode).toBe('write');
        warnSpy.mockRestore();
    });

    test('mode defaults to write when missing/invalid', () => {
        const out = sanitizeCustomTools([
            { name: 'a', description: 'd', parameters: {}, body: '' },
            { name: 'b', description: 'd', parameters: {}, mode: 'invalid', body: '' },
            { name: 'c', description: 'd', parameters: {}, mode: 'read', body: '' },
        ]);
        expect(out.map(e => `${e.name}:${e.mode}`)).toEqual(['a:write', 'b:write', 'c:read']);
    });

    test('preserves body, simulateBody, description, and displayName verbatim without silent truncation', () => {
        const hugeBody = `const payload = "${'x'.repeat(70_000)}"; return payload;`;
        const longDesc = 'd'.repeat(10_000);
        const longDisplay = 'n'.repeat(500);
        const out = sanitizeCustomTools([
            {
                name: 'big',
                displayName: longDisplay,
                description: longDesc,
                parameters: {},
                mode: 'read',
                body: hugeBody,
                simulateBody: hugeBody,
            },
        ]);
        expect(out[0].body).toBe(hugeBody);
        expect(out[0].simulateBody).toBe(hugeBody);
        expect(out[0].description).toBe(longDesc);
        expect(out[0].displayName).toBe(longDisplay);
    });

    test('non-string body coerces to empty string', () => {
        const out = sanitizeCustomTools([
            { name: 'a', description: 'd', parameters: {}, mode: 'read', body: 123 },
        ]);
        expect(out[0].body).toBe('');
    });

    test('non-object parameters defaults to { type: "object" }', () => {
        const out = sanitizeCustomTools([
            { name: 'a', description: 'd', parameters: 'nope', mode: 'read', body: '' },
            { name: 'b', description: 'd', parameters: null, mode: 'read', body: '' },
            { name: 'c', description: 'd', mode: 'read', body: '' },
        ]);
        expect(out[0].parameters).toEqual({ type: 'object' });
        expect(out[1].parameters).toEqual({ type: 'object' });
        expect(out[2].parameters).toEqual({ type: 'object' });
    });

    test('preserves displayName when provided', () => {
        const out = sanitizeCustomTools([
            { name: 'a', description: 'd', parameters: {}, mode: 'read', body: '', displayName: 'My Tool' },
        ]);
        expect(out[0].displayName).toBe('My Tool');
    });
});

describe('sanitizeLoopProfile customTools field', () => {
    test('round-trips a valid customTools array', () => {
        const out = sanitizeLoopProfile({
            customTools: [
                { name: 'weather', description: 'd', parameters: {}, mode: 'read', body: 'return 1;' },
            ],
        });
        expect(Array.isArray(out.customTools)).toBe(true);
        expect(out.customTools[0].name).toBe('weather');
    });

    test('missing customTools + already-seeded flag defaults to empty array', () => {
        // Without the seeded flag, sanitizeLoopProfile auto-injects
        // DEFAULT_CUSTOM_TOOLS. Pass seededDefaultCustomTools: true to
        // simulate a previously-seeded profile where the user deleted
        // every entry — that state should round-trip as empty.
        const out = sanitizeLoopProfile({ seededDefaultCustomTools: true });
        expect(out.customTools).toEqual([]);
    });
});

describe('sanitizeSpec customTools field', () => {
    test('preserves customTools on the root profile', () => {
        const out = sanitizeSpec({
            spec: { stages: [] },
            presets: {},
            customTools: [
                { name: 'foo', description: 'd', parameters: {}, mode: 'read', body: '' },
            ],
        });
        expect(out.customTools).toHaveLength(1);
        expect(out.customTools[0].name).toBe('foo');
    });

    test('defaults to empty when missing + already-seeded flag set', () => {
        const out = sanitizeSpec({ spec: { stages: [] }, presets: {}, seededDefaultCustomTools: true });
        expect(out.customTools).toEqual([]);
    });
});

describe('sanitizeAgendaWorkingProfile customTools field', () => {
    test('preserves customTools', () => {
        const out = sanitizeAgendaWorkingProfile({
            customTools: [
                { name: 'foo', description: 'd', parameters: {}, mode: 'write', body: '' },
            ],
        });
        expect(out.customTools).toHaveLength(1);
    });

    test('defaults to empty + already-seeded flag set', () => {
        const out = sanitizeAgendaWorkingProfile({ seededDefaultCustomTools: true });
        expect(out.customTools).toEqual([]);
    });
});

describe('sanitizeDirectorProfile customTools field', () => {
    test('preserves customTools', () => {
        const out = sanitizeDirectorProfile({
            customTools: [
                { name: 'foo', description: 'd', parameters: {}, mode: 'read', body: '' },
            ],
        });
        expect(out.customTools).toHaveLength(1);
    });

    test('defaults to empty', () => {
        const out = sanitizeDirectorProfile({});
        expect(out.customTools).toEqual([]);
    });
});

describe('customTools portable round-trip and sanitize exports', () => {
    test('customTools survive sanitize -> JSON -> sanitize across all 4 modes', () => {
        const sampleTool = {
            name: 'demo',
            displayName: 'Demo',
            description: 'A demo tool',
            parameters: { type: 'object', properties: { x: { type: 'integer' } } },
            mode: 'read',
            body: 'return { x: args.x };',
            simulateBody: '',
        };
        const cases = [
            [sanitizeLoopProfile, { customTools: [sampleTool] }],
            [sanitizeSpec, { spec: { stages: [] }, presets: {}, customTools: [sampleTool] }],
            [sanitizeAgendaWorkingProfile, { customTools: [sampleTool] }],
            [sanitizeDirectorProfile, { customTools: [sampleTool] }],
        ];
        for (const [sanitize, input] of cases) {
            const second = sanitize(JSON.parse(JSON.stringify(sanitize(input))));
            expect(second.customTools).toHaveLength(1);
            expect(second.customTools[0]).toMatchObject({ name: 'demo', body: 'return { x: args.x };' });
            expect(second.customTools[0].parameters.properties.x.type).toBe('integer');
        }
    });

    test('CUSTOM_TOOL_NAME_PATTERN, isValidCustomToolName, compileCustomToolBody, and builtin collision guard', async () => {
        const {
            CUSTOM_TOOL_NAME_PATTERN,
            isValidCustomToolName,
            compileCustomToolBody,
        } = await import('../../public/scripts/extensions/orchestrator/custom-tools-sanitize.js');
        const { sanitizeAgentToolFlags } = await import('../../public/scripts/extensions/orchestrator/persistence.js');
        const { isBuiltinToolName } = await import('../../public/scripts/extensions/orchestrator/loop-tools.js');
        const { registerOrchestrationTool } = await import('../../public/scripts/extensions/orchestrator/register-custom-tool.js');

        const flags = sanitizeAgentToolFlags({ custom: { demo: false, other: true } });
        expect(sanitizeAgentToolFlags(JSON.parse(JSON.stringify(flags))).custom).toMatchObject({ demo: false, other: true });

        expect(CUSTOM_TOOL_NAME_PATTERN.test('tide_lookup')).toBe(true);
        expect(CUSTOM_TOOL_NAME_PATTERN.test('a'.repeat(64))).toBe(true);
        expect(CUSTOM_TOOL_NAME_PATTERN.test('a'.repeat(65))).toBe(false);
        expect(CUSTOM_TOOL_NAME_PATTERN.test('9lives')).toBe(false);
        expect(CUSTOM_TOOL_NAME_PATTERN.test('tide-lookup')).toBe(false);
        expect(isValidCustomToolName(undefined)).toBe(false);
        expect(isValidCustomToolName(null)).toBe(false);
        expect(isValidCustomToolName('reef_chart')).toBe(true);

        const fn = compileCustomToolBody('return args.reef + ":" + ctx.tide;');
        await expect(fn({ reef: 'west' }, { tide: 'slack' })).resolves.toBe('west:slack');
        await expect(compileCustomToolBody('')({}, {})).resolves.toBeUndefined();
        await expect(compileCustomToolBody(undefined)({}, {})).resolves.toBeUndefined();
        expect(() => compileCustomToolBody('return (;')).toThrow(SyntaxError);

        expect(isBuiltinToolName('chat_search')).toBe(true);
        expect(isBuiltinToolName('reef_chart_lookup')).toBe(false);
        expect(() => registerOrchestrationTool({ name: 'chat_search', mode: 'read', exec: async () => null }))
            .toThrow(/conflicts with a builtin tool/);
    });
});
