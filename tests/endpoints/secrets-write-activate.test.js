// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

import { SECRET_KEYS, SecretManager, SECRETS_FILE, router as secretsRouter } from '../../src/endpoints/secrets.js';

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
    moment: () => ({ format: () => '2026-12-11' }),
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

const clientEventEmit = jest.fn(async () => {});
jest.unstable_mockModule('../../public/script.js', () => ({
    event_types: {
        SECRET_WRITTEN: 'secret_written',
        SECRET_DELETED: 'secret_deleted',
        SECRET_ROTATED: 'secret_rotated',
        SECRET_EDITED: 'secret_edited',
    },
    eventSource: {
        on: jest.fn(),
        emit: clientEventEmit,
    },
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'test' })),
    isRunningInLukerAndroidApp: () => false,
    isRunningInLukerHarmonyApp: () => false,
    saveSettings: jest.fn(async () => ({ ok: true })),
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => String.raw({ raw: strings }, ...values),
}));

jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    bindCustomCredential: jest.fn(),
    chat_completion_sources: { OPENROUTER: 'openrouter' },
    oai_settings: {},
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

const renderTemplateMock = jest.fn(async () => '<div></div>');
jest.unstable_mockModule('../../public/scripts/templates.js', () => ({
    renderTemplateAsync: renderTemplateMock,
}));

jest.unstable_mockModule('../../public/scripts/textgen-settings.js', () => ({
    textgen_types: { OPENROUTER: 'openrouter' },
}));

jest.unstable_mockModule('../../public/scripts/user.js', () => ({
    getCurrentUserHandle: () => 'default-user',
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    copyText: jest.fn(),
    escapeHtml: (s) => String(s ?? ''),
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

const clientSecretsMod = await import('../../public/scripts/secrets.js');

function buildSecretsApp(directories) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { directories };
        next();
    });
    app.use('/api/secrets', secretsRouter);
    return app;
}

describe('SecretManager and POST /api/secrets/write activate option', () => {
    let tmpDir;
    let directories;
    let app;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-secrets-activate-'));
        directories = /** @type {import('../../src/users.js').UserDirectoryList} */ ({ root: tmpDir });
        app = buildSecretsApp(directories);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function readDiskSecrets() {
        return JSON.parse(fs.readFileSync(path.join(tmpDir, SECRETS_FILE), 'utf8'));
    }

    test('default writeSecret activates the new secret and deactivates the previous active secret', () => {
        const manager = new SecretManager(directories);
        const firstId = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-first', 'First');
        const secondId = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-second', 'Second');

        const entries = readDiskSecrets()[SECRET_KEYS.OPENAI];
        expect(entries).toHaveLength(2);
        expect(entries.find(e => e.id === firstId)).toMatchObject({
            id: firstId,
            value: 'sk-first',
            label: 'First',
            active: false,
        });
        expect(entries.find(e => e.id === secondId)).toMatchObject({
            id: secondId,
            value: 'sk-second',
            label: 'Second',
            active: true,
        });
    });

    test('writeSecret with activate: false preserves existing active secret and appends inactive secret', () => {
        const manager = new SecretManager(directories);
        const mainId = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-main', 'Main');
        const auxId = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-aux', 'Aux', { activate: false });

        const entries = readDiskSecrets()[SECRET_KEYS.OPENAI];
        expect(entries).toHaveLength(2);
        expect(entries.find(e => e.id === mainId)).toMatchObject({
            id: mainId,
            value: 'sk-main',
            label: 'Main',
            active: true,
        });
        expect(entries.find(e => e.id === auxId)).toMatchObject({
            id: auxId,
            value: 'sk-aux',
            label: 'Aux',
            active: false,
        });
        expect(manager.readSecret(SECRET_KEYS.OPENAI)).toBe('sk-main');
        expect(manager.readSecret(SECRET_KEYS.OPENAI, auxId)).toBe('sk-aux');
    });

    test('writeSecret with activate: false when no secret exists yet stores new secret with active: false', () => {
        const manager = new SecretManager(directories);
        const auxId = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-aux-only', 'Aux Only', { activate: false });

        const entries = readDiskSecrets()[SECRET_KEYS.OPENAI];
        expect(entries).toEqual([
            {
                id: auxId,
                value: 'sk-aux-only',
                label: 'Aux Only',
                active: false,
            },
        ]);
        expect(manager.readSecret(SECRET_KEYS.OPENAI)).toBe('');
        expect(manager.readSecret(SECRET_KEYS.OPENAI, auxId)).toBe('sk-aux-only');
    });

    test('POST /api/secrets/write with activate: false returns 200 { id } and keeps previous secret active', async () => {
        const manager = new SecretManager(directories);
        const mainId = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-main', 'Main');

        const res = await request(app)
            .post('/api/secrets/write')
            .send({ key: SECRET_KEYS.OPENAI, value: 'sk-aux', label: 'Aux', activate: false });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ id: expect.any(String) });

        const entries = readDiskSecrets()[SECRET_KEYS.OPENAI];
        expect(entries).toHaveLength(2);
        expect(entries.find(e => e.id === mainId)?.active).toBe(true);
        expect(entries.find(e => e.id === res.body.id)).toMatchObject({
            id: res.body.id,
            value: 'sk-aux',
            label: 'Aux',
            active: false,
        });
    });
});

describe('client writeSecret activate option forwarding', () => {
    let prevDollar;
    let prevJQuery;
    let prevFetch;
    let prevDocument;
    let prevLocation;
    let valCalls;
    let triggerCalls;
    let fetchCalls;

    beforeEach(() => {
        prevDollar = globalThis.$;
        prevJQuery = globalThis.jQuery;
        prevFetch = globalThis.fetch;
        prevDocument = globalThis.document;
        prevLocation = globalThis.location;

        valCalls = [];
        triggerCalls = [];
        fetchCalls = [];
        clientEventEmit.mockClear();

        const jQueryStub = (selector) => {
            const api = {
                val: (...args) => {
                    valCalls.push({ selector, args });
                    return api;
                },
                trigger: (...args) => {
                    triggerCalls.push({ selector, args });
                    return api;
                },
                attr: () => api,
                toggleClass: () => api,
                addClass: () => api,
                removeClass: () => api,
                prop: () => api,
                empty: () => api,
                append: () => api,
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
        globalThis.location = /** @type {Location} */ ({ search: '' });
        globalThis.document = /** @type {Document} */ ({
            getElementById: () => ({ innerHTML: '' }),
            createElement: () => ({ style: {}, appendChild: () => {}, setAttribute: () => {} }),
            body: { appendChild: () => {} },
            querySelectorAll: () => [],
        });

        globalThis.fetch = jest.fn(async (url, init) => {
            fetchCalls.push({ url, init });
            if (url === '/api/secrets/write') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ id: 'sec-written-1' }),
                };
            }
            if (url === '/api/secrets/read') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({}),
                };
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });
    });

    afterEach(() => {
        globalThis.$ = prevDollar;
        globalThis.jQuery = prevJQuery;
        globalThis.fetch = prevFetch;
        globalThis.document = prevDocument;
        globalThis.location = prevLocation;
        jest.restoreAllMocks();
    });

    test('forwards activate: false in POST body and does not clear INPUT_MAP[key]', async () => {
        const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const id = await clientSecretsMod.writeSecret(
            clientSecretsMod.SECRET_KEYS.OPENAI,
            'sk-aux',
            'Aux',
            { activate: false },
        );

        expect(id).toBe('sec-written-1');
        const writeCall = fetchCalls.find(c => c.url === '/api/secrets/write');
        expect(writeCall).toBeDefined();
        expect(JSON.parse(writeCall.init.body)).toEqual({
            key: 'api_key_openai',
            value: 'sk-aux',
            label: 'Aux',
            activate: false,
        });
        expect(valCalls).toEqual([]);
        expect(triggerCalls).toEqual([]);
        expect(clientEventEmit).toHaveBeenCalledWith('secret_written', 'api_key_openai');
        consoleWarnSpy.mockRestore();
    });

    test('defaults activate: true in POST body and clears INPUT_MAP[key]', async () => {
        const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const id = await clientSecretsMod.writeSecret(
            clientSecretsMod.SECRET_KEYS.OPENAI,
            'sk-main',
            'Main',
        );

        expect(id).toBe('sec-written-1');
        const writeCall = fetchCalls.find(c => c.url === '/api/secrets/write');
        expect(writeCall).toBeDefined();
        expect(JSON.parse(writeCall.init.body)).toEqual({
            key: 'api_key_openai',
            value: 'sk-main',
            label: 'Main',
            activate: true,
        });
        expect(valCalls).toEqual([{ selector: '#api_key_openai', args: [''] }]);
        expect(triggerCalls).toEqual([{ selector: '#api_key_openai', args: ['input'] }]);
        expect(clientEventEmit).toHaveBeenCalledWith('secret_written', 'api_key_openai');
        consoleWarnSpy.mockRestore();
    });

    test('.manage-api-keys click handler opens key manager for custom extension keys and rejects unsafe keys', async () => {
        const onHandlers = [];
        const prevDollarLocal = globalThis.$;
        const jQueryCapture = (target) => {
            const stub = prevDollarLocal(target);
            const wrapped = {
                ...stub,
                on: (evt, selectorOrCb, maybeCb) => {
                    onHandlers.push({ target, evt, selectorOrCb, maybeCb });
                    return wrapped;
                },
                attr: (name) => (name === 'data-key' ? target?.datasetKey : undefined),
                data: (name) => (name === 'key' ? target?.datasetKey : undefined),
                find: () => wrapped,
                scrollTop: () => wrapped,
                toggle: () => wrapped,
                empty: () => wrapped,
                append: () => wrapped,
            };
            return wrapped;
        };
        globalThis.$ = jQueryCapture;
        globalThis.jQuery = jQueryCapture;
        renderTemplateMock.mockClear();
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        try {
            await clientSecretsMod.initSecrets();
            const manageEntry = onHandlers.find(h => h.evt === 'click' && h.selectorOrCb === '.manage-api-keys');
            expect(manageEntry).toBeDefined();

            for (const badKey of ['', '_migrated', '__proto__', 'constructor', 'prototype', '../evil', 'api_key_host_']) {
                await manageEntry.maybeCb.call({ datasetKey: badKey });
            }
            expect(renderTemplateMock).not.toHaveBeenCalled();

            await manageEntry.maybeCb.call({ datasetKey: 'ext_custom_api_key' });
            expect(renderTemplateMock).toHaveBeenCalledWith('secretKeyManager', {
                name: 'ext_custom_api_key',
                key: 'ext_custom_api_key',
            });
        } finally {
            errSpy.mockRestore();
        }
    });
});
