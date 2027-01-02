import { describe, test, expect, jest, beforeAll, afterEach } from '@jest/globals';

const mockLogGeneral = jest.fn();
const mockLogInternal = jest.fn();
const mockLogRuntime = jest.fn();
const mockLogSyntax = jest.fn();

await jest.unstable_mockModule('../../public/scripts/macros/engine/MacroDiagnostics.js', () => ({
    logMacroGeneralError: mockLogGeneral,
    logMacroInternalError: mockLogInternal,
    logMacroRuntimeWarning: mockLogRuntime,
    logMacroSyntaxWarning: mockLogSyntax,
    logMacroRegisterError: jest.fn(),
    logMacroRegisterWarning: jest.fn(),
    createMacroRuntimeError: (msg) => Object.assign(new Error(msg), { name: 'MacroRuntimeError', isMacroRuntimeError: true }),
}));

const ELSE_MARKER = '\u0000\u001FELSE\u001F\u0000';
await jest.unstable_mockModule('../../public/scripts/macros/definitions/core-macros.js', () => ({
    ELSE_MARKER,
}));
await jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    isTrueBoolean: (arg) => ['on', 'true', '1'].includes(arg?.trim()?.toLowerCase()),
    isFalseBoolean: (arg) => ['off', 'false', '0'].includes(arg?.trim()?.toLowerCase()),
}));

const { MacroEngine, createIsolatedMacroEngine } = await import('../../public/scripts/macros/engine/MacroEngine.js');
const { MacroParser } = await import('../../public/scripts/macros/engine/MacroParser.js');
const { MacroRegistry } = await import('../../public/scripts/macros/engine/MacroRegistry.js');

function makeEnv(overrides = {}) {
    return {
        names: {
            user: 'Alice',
            char: 'Bob',
            group: 'Bob',
            groupNotMuted: 'Bob',
            notChar: 'Alice',
            ...(overrides.names ?? {}),
        },
        dynamicMacros: overrides.dynamicMacros ?? {},
        functions: {
            postProcess: overrides.postProcess ?? ((x) => x),
        },
        ...overrides,
    };
}

describe('MacroEngine plain-text fast path', () => {
    beforeAll(() => {
        if (!MacroRegistry.hasMacro('user')) {
            MacroRegistry.registerMacro('user', {
                category: 'env',
                description: 'User name',
                handler: ({ env }) => env.names.user,
            });
        }
        if (!MacroRegistry.hasMacro('char')) {
            MacroRegistry.registerMacro('char', {
                category: 'env',
                description: 'Char name',
                handler: ({ env }) => env.names.char,
            });
        }
        if (!MacroRegistry.hasMacro('if')) {
            MacroRegistry.registerMacro('if', {
                category: 'core',
                description: 'Conditional block',
                unnamedArgs: [{ name: 'condition' }, { name: 'body' }],
                handler: ({ unnamedArgs: [cond, body] }) => (cond ? body : ''),
            });
        }
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('canSkipEvaluation returns true for plain text, single braces, and non-legacy HTML tags', () => {
        expect(MacroEngine.canSkipEvaluation('')).toBe(true);
        expect(MacroEngine.canSkipEvaluation('ordinary keyword')).toBe(true);
        expect(MacroEngine.canSkipEvaluation('single {brace} text')).toBe(true);
        expect(MacroEngine.canSkipEvaluation('<details><summary>Status</summary><div>ok</div></details>')).toBe(true);
    });

    test('canSkipEvaluation returns false for macro openers, legacy markers, and ELSE_MARKER', () => {
        expect(MacroEngine.canSkipEvaluation('Hello {{user}}')).toBe(false);
        expect(MacroEngine.canSkipEvaluation('Literal \\{{setvar::x::1}}')).toBe(false);
        expect(MacroEngine.canSkipEvaluation('Hi <USER>')).toBe(false);
        expect(MacroEngine.canSkipEvaluation('Hi <bot>')).toBe(false);
        expect(MacroEngine.canSkipEvaluation('Hi <CHAR>')).toBe(false);
        expect(MacroEngine.canSkipEvaluation('Hi <GROUP>')).toBe(false);
        expect(MacroEngine.canSkipEvaluation('Hi <charifnotgroup>')).toBe(false);
        expect(MacroEngine.canSkipEvaluation(`before${ELSE_MARKER}after`)).toBe(false);
    });

    test('evaluate skips MacroParser for plain text and non-legacy HTML tags', () => {
        const parseSpy = jest.spyOn(MacroParser.instance, 'parseDocument');
        const env = makeEnv();

        expect(MacroEngine.evaluate('plain keyword', env)).toBe('plain keyword');
        expect(MacroEngine.evaluate('<div class="status">HP: 100</div>', env)).toBe('<div class="status">HP: 100</div>');
        expect(parseSpy).not.toHaveBeenCalled();
    });

    test('evaluate still resolves macros, legacy markers, escaped openers, and leftover ELSE_MARKER', () => {
        const env = makeEnv();

        expect(MacroEngine.evaluate('Hello {{user}}', env)).toBe('Hello Alice');
        expect(MacroEngine.evaluate('Hi <USER> and <bot>', env)).toBe('Hi Alice and Bob');
        expect(MacroEngine.evaluate('Show \\{{user}} literally', env)).toBe('Show {{user}} literally');
        expect(MacroEngine.evaluate(`a${ELSE_MARKER}b`, env)).toBe('ab');
    });

    test('macro opener backslash escaping follows pair self-escaping without mutating non-macro braces or dynamic values', () => {
        const env = makeEnv({
            dynamicMacros: {
                rawtemplate: () => 'literal \\{{user}} and {"re":"\\\\{\\\\{"}',
            },
        });

        // n = 1, 2, 3, 4 consecutive backslashes immediately before {{
        expect(MacroEngine.evaluate('\\{{setvar::a::1}}', env)).toBe('{{setvar::a::1}}');
        expect(MacroEngine.evaluate('\\\\{{user}}', env)).toBe('\\Alice');
        expect(MacroEngine.evaluate('\\\\\\{{setvar::a::1}}', env)).toBe('\\{{setvar::a::1}}');
        expect(MacroEngine.evaluate('\\\\\\\\{{user}}', env)).toBe('\\\\Alice');

        // Backslashes and single braces not immediately before {{ stay intact
        expect(MacroEngine.evaluate('regex \\d\\{3\\} and {"re":"\\\\{\\\\{"} and C:\\\\path', env))
            .toBe('regex \\d\\{3\\} and {"re":"\\\\{\\\\{"} and C:\\\\path');

        // Dynamic macro return values are never unescaped
        expect(MacroEngine.evaluate('val={{rawTemplate}}', env))
            .toBe('val=literal \\{{user}} and {"re":"\\\\{\\\\{"}');

        // Escaped openers inside scoped bodies and inline arguments decode once
        expect(MacroEngine.evaluate('{{if yes}}emit \\{{setvar::hp::10}} and \\\\{{user}}{{/if}}', env))
            .toBe('emit {{setvar::hp::10}} and \\Alice');
        expect(MacroEngine.evaluate('{{if::yes::open=\\{{ and \\\\{{user}}}}', env))
            .toBe('open={{ and \\Alice');
    });

    test('custom pre-processors disable fast-path skip and re-enable it after removal', () => {
        const parseSpy = jest.spyOn(MacroParser.instance, 'parseDocument');
        const env = makeEnv();
        const handler = (text) => text.replace(/\[\[USER\]\]/g, '{{user}}');

        MacroEngine.addPreProcessor(handler, { priority: 100, source: 'test:custom' });
        try {
            expect(MacroEngine.canSkipEvaluation('Hello [[USER]]')).toBe(false);
            expect(MacroEngine.evaluate('Hello [[USER]]', env)).toBe('Hello Alice');
            expect(parseSpy).toHaveBeenCalledTimes(1);

            // When custom pre-processor leaves no {{ in output, parser is still skipped
            parseSpy.mockClear();
            expect(MacroEngine.evaluate('no marker here', env)).toBe('no marker here');
            expect(parseSpy).not.toHaveBeenCalled();
        } finally {
            MacroEngine.removePreProcessor(handler);
        }

        expect(MacroEngine.canSkipEvaluation('plain again')).toBe(true);
    });

    test('custom post-processors disable fast-path skip and skip parser when no {{ present', () => {
        const parseSpy = jest.spyOn(MacroParser.instance, 'parseDocument');
        const env = makeEnv();
        const handler = (text) => `[${text}]`;

        MacroEngine.addPostProcessor(handler, { priority: 100, source: 'test:wrap' });
        try {
            expect(MacroEngine.canSkipEvaluation('plain')).toBe(false);
            expect(MacroEngine.evaluate('plain', env)).toBe('[plain]');
            expect(parseSpy).not.toHaveBeenCalled();
        } finally {
            MacroEngine.removePostProcessor(handler);
        }

        expect(MacroEngine.canSkipEvaluation('plain')).toBe(true);
    });

    test('isolated engine tracks custom processors independently', () => {
        const isolated = createIsolatedMacroEngine(MacroRegistry);
        const handler = (text) => `(${text})`;

        isolated.addPostProcessor(handler, { priority: 100, source: 'test:isolated' });
        try {
            expect(isolated.canSkipEvaluation('abc')).toBe(false);
            expect(MacroEngine.canSkipEvaluation('abc')).toBe(true);
            expect(isolated.evaluate('abc', makeEnv())).toBe('(abc)');
        } finally {
            isolated.removePostProcessor(handler);
        }
        expect(isolated.canSkipEvaluation('abc')).toBe(true);
    });
});
