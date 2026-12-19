/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { readFileSync } from 'node:fs';

jest.unstable_mockModule('../../public/lib.js', () => ({
    default: {},
    lodash: {},
    Fuse: class {},
    DOMPurify: { sanitize: (value) => String(value ?? '') },
    hljs: { highlightElement: () => {}, highlightAuto: () => ({ language: 'plaintext', value: '' }) },
    localforage: {},
    Handlebars: {},
    css: {},
    Bowser: { parse: () => ({}) },
    DiffMatchPatch: class {},
    SVGInject: () => {},
    showdown: {},
    moment: () => ({ format: () => '2026-12-10' }),
    seedrandom: () => () => 0,
    Popper: {},
    droll: {},
    morphdom: () => {},
    slideToggle: () => {},
    chalk: {},
    yaml: {},
    chevrotain: {},
    gzipSync: (x) => x,
    gzip: (x, cb) => cb?.(null, x),
    sha256: () => '00',
}));

jest.unstable_mockModule('../../public/script.js', () => ({
    event_types: {
        SECRET_WRITTEN: 'secret_written',
        SECRET_DELETED: 'secret_deleted',
        SECRET_ROTATED: 'secret_rotated',
        SECRET_EDITED: 'secret_edited',
    },
    eventSource: {
        on: jest.fn(),
        emit: jest.fn(async () => {}),
    },
    getRequestHeaders: jest.fn(() => ({ 'X-CSRF-Token': 'test' })),
    isRunningInLukerAndroidApp: () => false,
    isRunningInLukerHarmonyApp: () => false,
    saveSettings: jest.fn(async () => ({ ok: true })),
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => String.raw({ raw: strings }, ...values),
}));

jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    chat_completion_sources: { OPENROUTER: 'openrouter' },
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    callGenericPopup: jest.fn(),
    Popup: { show: { confirm: jest.fn(), input: jest.fn() } },
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    POPUP_TYPE: { TEXT: 1, INPUT: 2 },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: { fromProps: (props) => props },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: { STRING: 'string' },
    SlashCommandArgument: { fromProps: (props) => props },
    SlashCommandNamedArgument: { fromProps: (props) => props },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    enumIcons: {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    enumTypes: {},
    SlashCommandEnumValue: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandExecutor.js', () => ({
    SlashCommandExecutor: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: { addCommandObject: jest.fn() },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandScope.js', () => ({
    SlashCommandScope: class {},
}));

jest.unstable_mockModule('../../public/scripts/templates.js', () => ({
    renderTemplateAsync: jest.fn(async () => '<div></div>'),
}));

jest.unstable_mockModule('../../public/scripts/textgen-settings.js', () => ({
    textgen_types: { OPENROUTER: 'openrouter' },
}));

jest.unstable_mockModule('../../public/scripts/user.js', () => ({
    getCurrentUserHandle: () => 'default-user',
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    copyText: jest.fn(),
    isTrueBoolean: (val) => val === 'true',
    uuidv4: () => 'uuid-test',
}));

jest.unstable_mockModule('../../public/scripts/util/AccountStorage.js', () => ({
    accountStorage: {
        getItem: jest.fn(() => null),
        setItem: jest.fn(),
        removeItem: jest.fn(),
    },
}));

const jQueryStub = () => {
    const api = {
        val: () => api,
        attr: () => api,
        toggleClass: () => api,
        addClass: () => api,
        removeClass: () => api,
        prop: () => api,
        empty: () => api,
        append: () => api,
        trigger: () => api,
        on: () => api,
        show: () => api,
        hide: () => api,
        text: () => api,
        data: () => undefined,
        each: () => api,
        filter: () => api,
        find: () => api,
        length: 0,
    };
    return api;
};
globalThis.$ = jQueryStub;
globalThis.jQuery = jQueryStub;

const secretsMod = await import('../../public/scripts/secrets.js');

describe('readSecretState return-status contract', () => {
    let consoleErrorSpy;

    beforeEach(() => {
        consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        secretsMod.primeSecretStateSnapshot(null);
    });

    test('returns true and applies state when /api/secrets/read succeeds', async () => {
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                api_key_openai: [{ id: 'sec-1', label: 'Key 1', active: true }],
            }),
        }));

        const ok = await secretsMod.readSecretState();

        expect(ok).toBe(true);
        expect(secretsMod.secret_state.api_key_openai).toEqual([
            { id: 'sec-1', label: 'Key 1', active: true },
        ]);
        consoleErrorSpy.mockRestore();
    });

    test('returns false and preserves previous secret_state on non-2xx HTTP status', async () => {
        secretsMod.primeSecretStateSnapshot({
            api_key_openai: [{ id: 'sec-prev', label: 'Prev', active: true }],
        });
        expect(await secretsMod.readSecretState()).toBe(true);

        globalThis.fetch = jest.fn(async () => ({
            ok: false,
            status: 500,
            json: async () => ({ error: 'boom' }),
        }));

        const ok = await secretsMod.readSecretState();

        expect(ok).toBe(false);
        expect(secretsMod.secret_state.api_key_openai).toEqual([
            { id: 'sec-prev', label: 'Prev', active: true },
        ]);
        expect(consoleErrorSpy).toHaveBeenCalled();
        consoleErrorSpy.mockRestore();
    });

    test('returns false when fetch throws a network error', async () => {
        globalThis.fetch = jest.fn(async () => {
            throw new Error('network down');
        });

        const ok = await secretsMod.readSecretState();

        expect(ok).toBe(false);
        expect(consoleErrorSpy).toHaveBeenCalled();
        consoleErrorSpy.mockRestore();
    });

    test('returns false and preserves secret_state when 200 response payload is null or array', async () => {
        secretsMod.primeSecretStateSnapshot({
            api_key_openai: [{ id: 'sec-keep', label: 'Keep', active: true }],
        });
        expect(await secretsMod.readSecretState()).toBe(true);

        for (const invalidPayload of [null, ['unexpected-array'], 'string-payload']) {
            globalThis.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => invalidPayload,
            }));

            expect(await secretsMod.readSecretState()).toBe(false);
            expect(secretsMod.secret_state.api_key_openai).toEqual([
                { id: 'sec-keep', label: 'Keep', active: true },
            ]);
        }
        consoleErrorSpy.mockRestore();
    });

    test('getSecretLabelById masks raw single-line keys and hides JSON credential payloads', async () => {
        secretsMod.primeSecretStateSnapshot({
            api_key_openai: [
                { id: 'sec-masked', label: 'Masked Key', value: '*******xyz', active: true },
                { id: 'sec-raw', label: 'Exposed Key', value: 'sk-live-secret-token-987', active: false },
            ],
            vertexai_service_account_json: [
                {
                    id: 'sec-sa',
                    label: 'Vertex SA',
                    value: '{\n  "type": "service_account",\n  "private_key": "-----BEGIN PRIVATE KEY-----"\n}',
                    active: true,
                },
            ],
        });
        await secretsMod.readSecretState();

        expect(secretsMod.getSecretLabelById('sec-masked')).toBe('Masked Key (*******xyz)');
        expect(secretsMod.getSecretLabelById('sec-raw')).toBe('Exposed Key (*******987)');
        expect(secretsMod.getSecretLabelById('sec-sa')).toBe('Vertex SA');
        consoleErrorSpy.mockRestore();
    });
});

describe('run-panel three-layer export parity', () => {
    test('does not leak internal syncRunPanelMenuItem helper on run-panel/index.js', () => {
        const runPanelIndexSrc = readFileSync(
            new URL('../../public/scripts/run-panel/index.js', import.meta.url),
            'utf8',
        );
        const stContextSrc = readFileSync(
            new URL('../../public/scripts/st-context.js', import.meta.url),
            'utf8',
        );
        expect(runPanelIndexSrc).not.toContain('syncRunPanelMenuItem');
        expect(stContextSrc).not.toContain('syncRunPanelMenuItem');
    });
});
