import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
    ChatIntegrityConflictError,
    ChatPatchConflictError,
    ChatPatchValidationError,
    ChatValidationError,
    classifyChatPatchError,
} from '../src/chats/errors.js';
import {
    CHAT_BACKUPS_PREFIX,
    isChatIntegrityCheckEnabled,
    getBackupKey,
    scheduleChatBackup,
    flushChatBackups,
} from '../src/chats/backups.js';
import {
    parseCharacterJsonImport,
    parseCharacterJsonlImport,
    parseGroupJsonlImport,
    formatChatExport,
} from '../src/chats/importers.js';
import {
    createChatHeader,
    applyIntegrityToMetadata,
    withEmbeddedIntegrity,
    normalizeJsonlFileName,
    resolveAvatarDirectoryName,
    getPreviewMessage,
    normalizeRecentChatSortTime,
    getRecentChatSortTime,
    isChatMessageLike,
    stripLukerGenerationIdFromMessage,
    sanitizeOperationsAgainstLukerGenerationId,
    buildIdempotentMessagePatchOperations,
    normalizeChatStateNamespace,
    applyChatStatePatch,
    buildMergedBodyAndHeader,
    buildSplitSegments,
    resolveAvailableTargetName,
} from '../src/chats/transforms.js';
import { ConflictError } from '../src/storage/errors.js';
import { applyPatch as applyJsonPatch } from '../public/scripts/util/fast-json-patch.js';

describe('src/chats/errors.js', () => {
    test('constructs typed chat domain errors with expected status and code', () => {
        const integrityErr = new ChatIntegrityConflictError({
            currentIntegrity: 'cur-1',
            expectedIntegrity: 'exp-1',
        });
        expect(integrityErr).toBeInstanceOf(Error);
        expect(integrityErr.code).toBe('integrity');
        expect(integrityErr.status).toBe(409);
        expect(integrityErr.currentIntegrity).toBe('cur-1');
        expect(integrityErr.expectedIntegrity).toBe('exp-1');

        const patchValidationErr = new ChatPatchValidationError('bad patch');
        expect(patchValidationErr).toBeInstanceOf(Error);
        expect(patchValidationErr.status).toBe(400);
        expect(patchValidationErr.message).toBe('bad patch');

        const patchConflictErr = new ChatPatchConflictError('test failed');
        expect(patchConflictErr).toBeInstanceOf(Error);
        expect(patchConflictErr.status).toBe(409);
        expect(patchConflictErr.message).toBe('test failed');

        const validationErr = new ChatValidationError('segments_required', 400);
        expect(validationErr).toBeInstanceOf(Error);
        expect(validationErr.status).toBe(400);
        expect(validationErr.code).toBe('segments_required');
        expect(validationErr.message).toBe('segments_required');
    });

    test('classifyChatPatchError classifies conflict, validation, and unknown errors', () => {
        const testFailed = classifyChatPatchError(new Error('JSON Patch test failed at path /0'));
        expect(testFailed).toBeInstanceOf(ChatPatchConflictError);
        expect(testFailed.status).toBe(409);

        const oob = classifyChatPatchError(new Error('Array index out of bounds: 9'));
        expect(oob).toBeInstanceOf(ChatPatchConflictError);

        const replaceMissing = classifyChatPatchError(new Error('Invalid JSON Patch replace path.'));
        expect(replaceMissing).toBeInstanceOf(ChatPatchConflictError);

        const addMissing = classifyChatPatchError(new Error('Invalid JSON Patch add path.'));
        expect(addMissing).toBeInstanceOf(ChatPatchConflictError);
        expect(addMissing.status).toBe(409);

        const removeMissing = classifyChatPatchError(new Error('Invalid JSON Patch remove path.'));
        expect(removeMissing).toBeInstanceOf(ChatPatchConflictError);

        const unsupportedOp = classifyChatPatchError(new Error('Unsupported JSON Patch operation: move'));
        expect(unsupportedOp).toBeInstanceOf(ChatPatchValidationError);
        expect(unsupportedOp.status).toBe(400);

        const missingOp = classifyChatPatchError(new Error('JSON Patch operation is missing op.'));
        expect(missingOp).toBeInstanceOf(ChatPatchValidationError);

        // Real fast-json-patch errors classify cleanly too.
        const realTestErr = captureThrownError(
            () => applyJsonPatch([{ mes: 'a' }], [{ op: 'test', path: '/0/mes', value: 'b' }], true, false),
        );
        expect(classifyChatPatchError(realTestErr)).toBeInstanceOf(ChatPatchConflictError);

        const realAddMissingParentErr = captureThrownError(
            () => applyJsonPatch({}, [{ op: 'add', path: '/missing/child', value: 1 }], true, false),
        );
        expect(classifyChatPatchError(realAddMissingParentErr)).toBeInstanceOf(ChatPatchConflictError);

        const realInvalidPathErr = captureThrownError(
            () => applyJsonPatch({ a: 1 }, [{ op: 'add', path: 'no-slash', value: 2 }], true, false),
        );
        expect(classifyChatPatchError(realInvalidPathErr)).toBeInstanceOf(ChatPatchValidationError);

        expect(classifyChatPatchError(new Error('Unexpected database timeout'))).toBeNull();
        expect(classifyChatPatchError(null)).toBeNull();
    });
});

function captureThrownError(fn) {
    try {
        fn();
        return null;
    } catch (err) {
        return err;
    }
}

describe('src/chats/transforms.js', () => {
    describe('resolveAvailableTargetName', () => {
        test('passes per-candidate { isGroup: true, groupId: candidate } when isGroup is true', async () => {
            const calls = [];
            const occupied = new Set(['My Group Chat', 'My Group Chat (2)']);
            const fakeRepo = {
                async exists(handle, charDir, candidate, options) {
                    calls.push({ handle, charDir, candidate, options });
                    return occupied.has(candidate);
                },
                async listStateNamespaces() {
                    return [];
                },
            };

            const resolved = await resolveAvailableTargetName(
                fakeRepo,
                'default-user',
                '',
                'My Group Chat',
                { isGroup: true },
            );

            expect(resolved).toBe('My Group Chat (3)');
            expect(calls).toEqual([
                {
                    handle: 'default-user',
                    charDir: '',
                    candidate: 'My Group Chat',
                    options: { isGroup: true, groupId: 'My Group Chat' },
                },
                {
                    handle: 'default-user',
                    charDir: '',
                    candidate: 'My Group Chat (2)',
                    options: { isGroup: true, groupId: 'My Group Chat (2)' },
                },
                {
                    handle: 'default-user',
                    charDir: '',
                    candidate: 'My Group Chat (3)',
                    options: { isGroup: true, groupId: 'My Group Chat (3)' },
                },
            ]);
        });

        test('probes character chats with empty options when isGroup is false', async () => {
            const calls = [];
            const fakeRepo = {
                async exists(handle, charDir, candidate, options) {
                    calls.push({ handle, charDir, candidate, options });
                    return candidate === 'base';
                },
                async listStateNamespaces() {
                    return [];
                },
            };

            const resolved = await resolveAvailableTargetName(fakeRepo, 'u1', 'Alice', 'base');
            expect(resolved).toBe('base (2)');
            expect(calls).toEqual([
                { handle: 'u1', charDir: 'Alice', candidate: 'base', options: {} },
                { handle: 'u1', charDir: 'Alice', candidate: 'base (2)', options: {} },
            ]);
        });

        test('throws ConflictError("target_name_exhausted") when candidates exceed the byte budget and does not cap at 99', async () => {
            const occupied100 = new Set(Array.from({ length: 100 }, (_, i) => (i === 0 ? 'many' : `many (${i + 1})`)));
            const fakeManyRepo = {
                async exists(_h, _c, candidate) {
                    return occupied100.has(candidate);
                },
                async listStateNamespaces() {
                    return [];
                },
            };
            expect(await resolveAvailableTargetName(fakeManyRepo, 'u1', '', 'many', { isGroup: true })).toBe('many (101)');

            const fakeFullRepo = {
                async exists() {
                    return true;
                },
                async listStateNamespaces() {
                    return [];
                },
            };
            const nearLimitBase = 'x'.repeat(235);
            await expect(
                resolveAvailableTargetName(fakeFullRepo, 'u1', '', nearLimitBase, { isGroup: true }),
            ).rejects.toMatchObject({
                name: 'ConflictError',
                code: 'target_name_exhausted',
            });
            await expect(
                resolveAvailableTargetName(fakeFullRepo, 'u1', '', nearLimitBase, { isGroup: true }),
            ).rejects.toBeInstanceOf(ConflictError);
        });
    });

    describe('luker_generation_id stripping and idempotent patching', () => {
        test('sanitizeOperationsAgainstLukerGenerationId drops /extra/luker_generation_id ops and strips payload fields', () => {
            const msgOp = {
                op: 'add',
                path: '/1',
                value: {
                    name: 'Bot',
                    is_user: false,
                    is_system: false,
                    mes: 'hello',
                    extra: { model: 'x', luker_generation_id: 'gen-1' },
                },
            };
            const extraOp = {
                op: 'replace',
                path: '/0/extra',
                value: { swipes_meta: 1, luker_generation_id: 'gen-2' },
            };
            const ops = [
                { op: 'add', path: '/0/extra/luker_generation_id', value: 'gen-0' },
                { op: 'replace', path: '/body/1/extra/luker_generation_id', value: 'gen-body' },
                msgOp,
                extraOp,
                { op: 'replace', path: '/0/mes', value: 'edited' },
            ];

            const sanitized = sanitizeOperationsAgainstLukerGenerationId(ops);

            expect(sanitized).toHaveLength(3);
            expect(sanitized[0].value.extra).toEqual({ model: 'x' });
            expect(sanitized[1].value).toEqual({ swipes_meta: 1 });
            expect(sanitized[2]).toEqual({ op: 'replace', path: '/0/mes', value: 'edited' });
            // Original op objects must not be mutated.
            expect(msgOp.value.extra.luker_generation_id).toBe('gen-1');
            expect(extraOp.value.luker_generation_id).toBe('gen-2');
        });

        test('stripLukerGenerationIdFromMessage removes extra.luker_generation_id', () => {
            const msg = { name: 'Bot', is_user: false, is_system: false, mes: 'hi', extra: { a: 1, luker_generation_id: 'g1' } };
            const stripped = stripLukerGenerationIdFromMessage(msg);
            expect(stripped.extra).toEqual({ a: 1 });
            expect('luker_generation_id' in stripped.extra).toBe(false);
        });

        test('isChatMessageLike checks required message shape', () => {
            expect(isChatMessageLike({ mes: 'hi', is_user: true, is_system: false })).toBe(true);
            expect(isChatMessageLike({ mes: 'hi', is_user: true })).toBe(false);
            expect(isChatMessageLike(null)).toBe(false);
        });

        test('buildIdempotentMessagePatchOperations converts duplicate add to test', () => {
            const existingMsg = { mes: 'hello', is_user: false, is_system: false, name: 'Bot' };
            const ops = [
                { op: 'add', path: '/0', value: { ...existingMsg } },
                { op: 'add', path: '/1', value: { mes: 'next', is_user: true, is_system: false, name: 'User' } },
            ];
            const rewritten = buildIdempotentMessagePatchOperations([existingMsg], ops);
            expect(rewritten[0]).toEqual({ op: 'test', path: '/0', value: existingMsg });
            expect(rewritten[1].op).toBe('add');
        });

        test('buildIdempotentMessagePatchOperations preserves non-object patch elements for downstream validation', () => {
            const existingMsg = { mes: 'hello', is_user: false, is_system: false, name: 'Bot' };
            expect(buildIdempotentMessagePatchOperations([existingMsg], [null])).toEqual([null]);
            expect(
                buildIdempotentMessagePatchOperations(
                    [existingMsg],
                    ['bad', { op: 'replace', path: '/0/mes', value: 'x' }],
                ),
            ).toEqual(['bad', { op: 'replace', path: '/0/mes', value: 'x' }]);
            expect(
                buildIdempotentMessagePatchOperations(
                    [existingMsg],
                    [{ op: 'add', path: '/0', value: { ...existingMsg } }, 'bad'],
                ),
            ).toEqual([{ op: 'test', path: '/0', value: existingMsg }, 'bad']);
        });
    });

    describe('header, integrity, sort time, state, merge and split transforms', () => {
        test('header and integrity helpers preserve metadata without mutating input', () => {
            const header = createChatHeader({ note: 'n' });
            expect(header).toEqual({
                chat_metadata: { note: 'n' },
                user_name: 'unused',
                character_name: 'unused',
            });

            const origMeta = { note: 'n' };
            const withMeta = applyIntegrityToMetadata(origMeta, 'slug-1');
            expect(withMeta).toEqual({ note: 'n', integrity: 'slug-1' });
            expect(origMeta).toEqual({ note: 'n' });

            const chatDoc = { header: { user_name: 'U', chat_metadata: { a: 1 } }, body: [{ mes: 'm1' }], integrity: 'slug-2' };
            const wire = withEmbeddedIntegrity(chatDoc);
            expect(wire).toEqual([
                { user_name: 'U', chat_metadata: { a: 1, integrity: 'slug-2' } },
                { mes: 'm1' },
            ]);
            expect(chatDoc.header.chat_metadata).toEqual({ a: 1 });
        });

        test('filename, avatar, preview, and sort time normalization work as expected', () => {
            expect(normalizeJsonlFileName('  my chat  ')).toBe('my chat.jsonl');
            expect(normalizeJsonlFileName('my chat.jsonl')).toBe('my chat.jsonl');
            expect(normalizeJsonlFileName('')).toBe('');
            expect(resolveAvatarDirectoryName('Alice.png')).toBe('Alice');
            expect(resolveAvatarDirectoryName('Alice.PNG')).toBe('Alice');
            expect(resolveAvatarDirectoryName('Alice.Png')).toBe('Alice');
            expect(resolveAvatarDirectoryName('nested/Alice.PNG')).toBe('Alice');
            expect(resolveAvatarDirectoryName('my.png.card.PNG')).toBe('my.png.card');

            const longMsg = 'x'.repeat(450);
            expect(getPreviewMessage('')).toBe('');
            expect(getPreviewMessage('short')).toBe('short');
            expect(getPreviewMessage(longMsg)).toBe('...' + 'x'.repeat(400));

            expect(normalizeRecentChatSortTime('2026-01-02T00:00:00.000Z')).toBe(Date.parse('2026-01-02T00:00:00.000Z'));
            expect(normalizeRecentChatSortTime('2026-01-02@03h04m05s006ms')).toBe(Date.parse('2026-01-02T03:04:05.006Z'));
            expect(normalizeRecentChatSortTime('January 2, 2026 3:05pm')).toBe(new Date('2026-01-02T15:05:00').getTime());
            expect(normalizeRecentChatSortTime(null, 42)).toBe(42);
            expect(getRecentChatSortTime({ last_mes: '2026-01-02T00:00:00.000Z' })).toBe(Date.parse('2026-01-02T00:00:00.000Z'));
        });

        test('state namespace normalization and patch application', () => {
            expect(normalizeChatStateNamespace('  My/State:NS  ')).toBe('my_state_ns');
            expect(normalizeChatStateNamespace('')).toBe('');
            const patched = applyChatStatePatch({ count: 1 }, [{ op: 'replace', path: '/count', value: 2 }]);
            expect(patched).toEqual({ applied: 1, state: { count: 2 } });
        });

        test('buildMergedBodyAndHeader and buildSplitSegments produce valid structures and throw ChatValidationError', () => {
            const sources = new Map([
                ['a', { header: { user_name: 'U', chat_metadata: { main_chat: 'x', branches: ['b'], keep: 1 } }, body: [{ mes: 'a0' }, { mes: 'a1' }] }],
                ['b', { header: { user_name: 'U', chat_metadata: {} }, body: [{ mes: 'b0' }] }],
            ]);

            const merged = buildMergedBodyAndHeader(sources, [{ source: 'a', range: [1, 2] }, { source: 'b' }], '2026-11-28T00:00:00.000Z');
            expect(merged.body).toEqual([{ mes: 'a1' }, { mes: 'b0' }]);
            expect(merged.header.create_date).toBe('2026-11-28T00:00:00.000Z');
            expect(merged.header.chat_metadata).toEqual({ branches: [], keep: 1 });

            expect(() => buildMergedBodyAndHeader(sources, [], 'now')).toThrow(ChatValidationError);
            const missingSourceErr = captureThrownError(
                () => buildMergedBodyAndHeader(sources, [{ source: 'missing' }], 'now'),
            );
            expect(missingSourceErr).toBeInstanceOf(ChatValidationError);
            expect(missingSourceErr.status).toBe(404);
            expect(missingSourceErr.code).toBe('source_not_found:missing');

            const plans = buildSplitSegments(sources.get('a'), [1], ['p1', 'p2'], '2026-11-28T00:00:00.000Z', 'a');
            expect(plans).toHaveLength(2);
            expect(plans[0].requestedName).toBe('p1');
            expect(plans[0].body).toEqual([{ mes: 'a0' }]);
            expect(plans[1].requestedName).toBe('p2');
            expect(plans[1].body).toEqual([{ mes: 'a1' }]);
            expect(plans[0].header.chat_metadata.main_chat).toBeUndefined();

            const splitOrderErr = captureThrownError(
                () => buildSplitSegments(sources.get('a'), [1, 1], null, 'now', 'a'),
            );
            expect(splitOrderErr).toBeInstanceOf(ChatValidationError);
            expect(splitOrderErr.status).toBe(400);
            expect(splitOrderErr.code).toBe('split_points_not_ascending');
        });
    });
});

describe('src/chats/importers.js', () => {
    test('parseCharacterJsonImport handles Ooba, Agnai, CAI, KoboldLite, and Risu formats', () => {
        const ooba = parseCharacterJsonImport('User', 'Alice', {
            data_visible: [['hi user', 'hi char'], ['', 'follow up']],
        });
        expect(ooba).toHaveLength(1);
        expect(ooba[0].body.map(m => ({ name: m.name, is_user: m.is_user, mes: m.mes }))).toEqual([
            { name: 'User', is_user: true, mes: 'hi user' },
            { name: 'Alice', is_user: false, mes: 'hi char' },
            { name: 'Alice', is_user: false, mes: 'follow up' },
        ]);

        const agnai = parseCharacterJsonImport('User', 'Alice', {
            messages: [{ userId: 'u-1', msg: 'agnai user' }, { msg: 'agnai bot' }],
        });
        expect(agnai).toHaveLength(1);
        expect(agnai[0].body.map(m => ({ name: m.name, is_user: m.is_user, mes: m.mes }))).toEqual([
            { name: 'User', is_user: true, mes: 'agnai user' },
            { name: 'Alice', is_user: false, mes: 'agnai bot' },
        ]);

        const cai = parseCharacterJsonImport('User', 'Alice', {
            histories: {
                histories: [
                    { msgs: [{ src: { is_human: true }, text: 'c1' }, { src: { is_human: false }, text: 'c2' }] },
                    { msgs: [{ src: { is_human: false }, text: 'c3' }] },
                ],
            },
        });
        expect(cai).toHaveLength(2);
        expect(cai[0].body.map(m => ({ is_user: m.is_user, mes: m.mes }))).toEqual([
            { is_user: true, mes: 'c1' },
            { is_user: false, mes: 'c2' },
        ]);
        expect(cai[1].body[0].name).toBe('Alice');

        const kobold = parseCharacterJsonImport('User', 'Alice', {
            savedsettings: { chatname: 'Hero', chatopponent: 'Guide||$||meta' },
            prompt: '{{[INPUT]}} opening',
            actions: ['{{[OUTPUT]}} response'],
        });
        expect(kobold).toHaveLength(1);
        expect(kobold[0].body.map(m => ({ name: m.name, is_user: m.is_user, mes: m.mes }))).toEqual([
            { name: 'Hero', is_user: true, mes: 'opening' },
            { name: 'Guide', is_user: false, mes: 'response' },
        ]);
        for (const [savedsettings, expected] of [
            [{ chatname: 'Hero' }, ['Hero', 'Alice']],
            [{ chatname: null, chatopponent: 'Guide||$||meta' }, ['User', 'Guide']],
            [{ chatname: '  ', chatopponent: '||$||meta' }, ['User', 'Alice']],
        ]) {
            const [fallbackChat] = parseCharacterJsonImport('User', 'Alice', {
                savedsettings,
                prompt: '{{[INPUT]}} opening',
                actions: ['{{[OUTPUT]}} response'],
            });
            expect(fallbackChat.body.map(m => m.name)).toEqual(expected);
        }

        const risu = parseCharacterJsonImport('User', 'Alice', {
            type: 'risuChat',
            data: {
                message: [
                    { role: 'user', data: 'risu q', time: 1700000000000 },
                    { role: 'char', name: 'Bot', data: 'risu a', time: 1700000005000 },
                ],
            },
        });
        expect(risu).toHaveLength(1);
        expect(risu[0].body).toEqual([
            { name: 'User', is_user: true, send_date: '2023-11-14T22:13:20.000Z', mes: 'risu q', extra: {} },
            { name: 'Bot', is_user: false, send_date: '2023-11-14T22:13:25.000Z', mes: 'risu a', extra: {} },
        ]);

        const unsupportedErr = captureThrownError(
            () => parseCharacterJsonImport('User', 'Alice', { unknown: true }),
        );
        expect(unsupportedErr).toBeInstanceOf(ChatValidationError);
        expect(unsupportedErr.code).toBe('unsupported_json_format');
        expect(unsupportedErr.status).toBe(400);
    });

    test('parseCharacterJsonlImport flattens Chub chats, keeps headerless messages and rejects invalid JSONL', () => {
        const chubRaw = [
            JSON.stringify({ user_name: 'User', character_name: 'Alice', chat_metadata: {} }),
            JSON.stringify({
                name: 'Alice',
                is_user: false,
                mes: { message: 'flattened hello' },
                swipes: [{ message: 'swipe 1' }, 'swipe 2'],
            }),
        ].join('\n');

        const parsed = parseCharacterJsonlImport('User', 'Alice', chubRaw);
        expect(parsed.header.character_name).toBe('Alice');
        expect(parsed.body).toHaveLength(1);
        expect(parsed.body[0].mes).toBe('flattened hello');
        expect(parsed.body[0].swipes).toEqual(['swipe 1', 'swipe 2']);

        const reply = { name: 'User', is_user: true, mes: 'Hi' };
        for (const [mes, text] of [['Welcome!', 'Welcome!'], ['', ''], [{ message: 'Hello' }, 'Hello'], [{ message: '' }, '']]) {
            const first = { name: 'Alice', is_user: false, mes, swipes: [mes, { message: '' }] };
            const headerless = parseCharacterJsonlImport('User', 'Alice', [first, reply].map(line => JSON.stringify(line)).join('\r\n'));
            expect(headerless).toEqual({ header: createChatHeader({}), body: [{ ...first, mes: text, swipes: [text, ''] }, reply] });
        }

        const headerKeys = [{ chat_metadata: {} }, { user_name: 'User' }, { character_name: 'Alice' }];
        for (const header of [{ name: 'Legacy' }, ...headerKeys, ...headerKeys.map(key => ({ ...key, name: 'Alice', mes: 'kept' }))]) {
            const headered = parseCharacterJsonlImport('User', 'Alice', [header, reply].map(line => JSON.stringify(line)).join('\n'));
            expect(headered).toEqual({ header, body: [reply] });
        }

        for (const bad of ['', 'not-json', JSON.stringify({ unrelated: 1 })]) {
            const caught = captureThrownError(() => parseCharacterJsonlImport('User', 'Alice', bad));
            expect(caught).toBeInstanceOf(ChatValidationError);
            expect(caught.code).toBe('invalid_jsonl_format');
            expect(caught.status).toBe(400);
        }
    });

    test('parseGroupJsonlImport handles headered and headerless JSONL', () => {
        const withHeader = [
            JSON.stringify({ user_name: 'U', character_name: '', chat_metadata: { note: 'ok' } }),
            JSON.stringify({ name: 'Bot', is_user: false, mes: 'hi' }),
        ].join('\n');
        const parsedWithHeader = parseGroupJsonlImport(withHeader);
        expect(parsedWithHeader.header.chat_metadata).toEqual({ note: 'ok' });
        expect(parsedWithHeader.body).toHaveLength(1);

        const headerless = [
            JSON.stringify({ name: 'U', is_user: true, mes: 'm1' }),
            JSON.stringify({ name: 'Bot', is_user: false, mes: 'm2' }),
        ].join('\n');
        const parsedHeaderless = parseGroupJsonlImport(headerless);
        expect(parsedHeaderless.header).toEqual({ chat_metadata: {}, user_name: 'unused', character_name: 'unused' });
        expect(parsedHeaderless.body).toHaveLength(2);

        const caught = captureThrownError(() => parseGroupJsonlImport('{bad'));
        expect(caught).toBeInstanceOf(ChatValidationError);
        expect(caught.code).toBe('invalid_jsonl_format');
        expect(caught.status).toBe(400);
    });

    test('formatChatExport formats jsonl and txt outputs', () => {
        const chat = {
            header: { user_name: 'U', character_name: 'Alice', chat_metadata: { note: 'n' } },
            body: [
                { name: 'System', is_system: true, mes: 'skip me' },
                { name: 'User', is_user: true, mes: 'raw', extra: { display_text: 'display' } },
                { name: 'Alice', is_user: false, mes: '' },
                { name: 'Alice', is_user: false, mes: 'reply' },
            ],
            integrity: 'int-123',
        };

        const jsonlExport = formatChatExport(chat, 'jsonl');
        expect(jsonlExport.contentType).toBe('application/x-ndjson; charset=utf-8');
        const lines = jsonlExport.content.trimEnd().split('\n').map(l => JSON.parse(l));
        expect(lines).toHaveLength(5);
        expect(lines[0].chat_metadata).toEqual({ note: 'n', integrity: 'int-123' });
        expect(lines[4].mes).toBe('reply');

        const txtExport = formatChatExport(chat, 'txt');
        expect(txtExport.contentType).toBe('text/plain; charset=utf-8');
        expect(txtExport.content).toBe('User: display\n\nAlice: reply\n\n');
    });
});

describe('src/chats/backups.js', () => {
    const envKeys = [
        'SILLYTAVERN_BACKUPS_CHAT_ENABLED',
        'SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS',
        'SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL',
        'SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY',
        'SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS',
    ];
    let savedEnv;
    let tmpRoot;
    let backupDir;

    beforeEach(() => {
        savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-chat-backups-unit-'));
        backupDir = path.join(tmpRoot, 'backups');
        fs.mkdirSync(backupDir, { recursive: true });
        process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'true';
        process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'true';
        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
        process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '500';
        process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '1';
    });

    afterEach(() => {
        flushChatBackups(backupDir);
        for (const k of envKeys) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        }
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('getBackupKey keeps ASCII stable and prevents CJK hash collisions', () => {
        expect(CHAT_BACKUPS_PREFIX).toBe('chat_');
        expect(getBackupKey('Seraphina')).toBe('seraphina');
        expect(getBackupKey('Some Test')).toBe('some_test');

        const keyA = getBackupKey('雷电将军');
        const keyB = getBackupKey('测试角色');
        expect(keyA).not.toBe(keyB);
        expect(getBackupKey('雷电将军')).toBe(keyA);
    });

    test('isChatIntegrityCheckEnabled tracks config dynamically', () => {
        expect(isChatIntegrityCheckEnabled()).toBe(true);
        process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'false';
        expect(isChatIntegrityCheckEnabled()).toBe(false);
    });

    test('scheduleChatBackup throttles pending writes and flushChatBackups drains them', () => {
        const header = { user_name: 'U', character_name: 'Alice', chat_metadata: { note: 'keep' } };
        scheduleChatBackup({
            handle: 'u1',
            backupName: 'Alice',
            backupDirectory: backupDir,
            header,
            body: [{ mes: 'first' }],
            integrity: 'int-1',
            contextLabel: 'unit-test',
        });

        const filesLeading = fs.readdirSync(backupDir);
        expect(filesLeading).toHaveLength(1);
        expect(fs.readFileSync(path.join(backupDir, filesLeading[0]), 'utf8')).toContain('"first"');
        expect(fs.readFileSync(path.join(backupDir, filesLeading[0]), 'utf8')).toContain('"integrity":"int-1"');
        expect(header.chat_metadata).toEqual({ note: 'keep' });

        scheduleChatBackup({
            handle: 'u1',
            backupName: 'Alice',
            backupDirectory: backupDir,
            header,
            body: [{ mes: 'second' }],
            integrity: 'int-2',
            contextLabel: 'unit-test',
        });

        // Trailing write is still deferred inside the throttle window.
        const filesBeforeFlush = fs.readdirSync(backupDir);
        expect(filesBeforeFlush.map(f => fs.readFileSync(path.join(backupDir, f), 'utf8')).join('\n')).not.toContain('"second"');

        flushChatBackups(backupDir);

        const filesAfterFlush = fs.readdirSync(backupDir);
        const contentAfterFlush = filesAfterFlush.map(f => fs.readFileSync(path.join(backupDir, f), 'utf8')).join('\n');
        expect(contentAfterFlush).toContain('"second"');
        expect(contentAfterFlush).toContain('"integrity":"int-2"');
    });

    test('CJK backup names write distinct backup files without evicting one another', () => {
        scheduleChatBackup({
            handle: 'u1',
            backupName: '雷电将军',
            backupDirectory: backupDir,
            header: createChatHeader({}),
            body: [{ mes: 'a' }],
            integrity: 'i1',
        });
        scheduleChatBackup({
            handle: 'u1',
            backupName: '测试角色',
            backupDirectory: backupDir,
            header: createChatHeader({}),
            body: [{ mes: 'b' }],
            integrity: 'i2',
        });

        const files = fs.readdirSync(backupDir);
        expect(files).toHaveLength(2);
        expect(files.some(f => f.startsWith(`chat_${getBackupKey('雷电将军')}_`))).toBe(true);
        expect(files.some(f => f.startsWith(`chat_${getBackupKey('测试角色')}_`))).toBe(true);
    });

    test('disabling backups.chat.enabled cancels pending throttle and clears cooldown on re-enable', () => {
        process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '60000';
        const header = createChatHeader({});

        scheduleChatBackup({
            handle: 'u1',
            backupName: 'DisableChar',
            backupDirectory: backupDir,
            header,
            body: [{ mes: 'first' }],
            integrity: 'i1',
        });
        scheduleChatBackup({
            handle: 'u1',
            backupName: 'DisableChar',
            backupDirectory: backupDir,
            header,
            body: [{ mes: 'queued-before-disable' }],
            integrity: 'i2',
        });

        process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
        scheduleChatBackup({
            handle: 'u1',
            backupName: 'DisableChar',
            backupDirectory: backupDir,
            header,
            body: [{ mes: 'while-disabled' }],
            integrity: 'i3',
        });

        // Pending throttle entry was cancelled and deleted when disabled.
        flushChatBackups(backupDir);
        const contentWhileDisabled = fs.readdirSync(backupDir)
            .map(f => fs.readFileSync(path.join(backupDir, f), 'utf8'))
            .join('\n');
        expect(contentWhileDisabled).toContain('"first"');
        expect(contentWhileDisabled).not.toContain('"queued-before-disable"');
        expect(contentWhileDisabled).not.toContain('"while-disabled"');

        // Re-enabling fires immediately on the leading edge without stale cooldown.
        process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'true';
        scheduleChatBackup({
            handle: 'u1',
            backupName: 'DisableChar',
            backupDirectory: backupDir,
            header,
            body: [{ mes: 'after-reenable' }],
            integrity: 'i4',
        });

        const contentAfterReenable = fs.readdirSync(backupDir)
            .map(f => fs.readFileSync(path.join(backupDir, f), 'utf8'))
            .join('\n');
        expect(contentAfterReenable).toContain('"after-reenable"');
    });

    test('changing backups.chat.throttleInterval rebuilds the throttle without stale cooldown', () => {
        process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '60000';
        const header = createChatHeader({});

        scheduleChatBackup({
            handle: 'u1',
            backupName: 'RebuildChar',
            backupDirectory: backupDir,
            header,
            body: [{ mes: 'first' }],
            integrity: 'i1',
        });
        scheduleChatBackup({
            handle: 'u1',
            backupName: 'RebuildChar',
            backupDirectory: backupDir,
            header,
            body: [{ mes: 'deferred' }],
            integrity: 'i2',
        });

        const beforeRebuild = fs.readdirSync(backupDir)
            .map(f => fs.readFileSync(path.join(backupDir, f), 'utf8'))
            .join('\n');
        expect(beforeRebuild).toContain('"first"');
        expect(beforeRebuild).not.toContain('"deferred"');

        process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
        scheduleChatBackup({
            handle: 'u1',
            backupName: 'RebuildChar',
            backupDirectory: backupDir,
            header,
            body: [{ mes: 'rebuilt' }],
            integrity: 'i3',
        });

        const afterRebuild = fs.readdirSync(backupDir)
            .map(f => fs.readFileSync(path.join(backupDir, f), 'utf8'))
            .join('\n');
        expect(afterRebuild).toContain('"rebuilt"');
    });

    test('backups.chat.maxTotalBackups prunes excess backups across chats', () => {
        process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
        process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '50';
        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
        const header = createChatHeader({});

        scheduleChatBackup({
            handle: 'u1',
            backupName: 'CharOne',
            backupDirectory: backupDir,
            header,
            body: [{ mes: 'one' }],
            integrity: 'i1',
        });
        scheduleChatBackup({
            handle: 'u1',
            backupName: 'CharTwo',
            backupDirectory: backupDir,
            header,
            body: [{ mes: 'two' }],
            integrity: 'i2',
        });

        const initialFiles = fs.readdirSync(backupDir).sort();
        expect(initialFiles).toHaveLength(2);
        // Backups are ordered by their embedded YYYYMMDD-HHmmss timestamp suffix.
        for (const [idx, f] of initialFiles.entries()) {
            const agedName = f.replace(/\d{8}-\d{6}(?=\.jsonl$)/, `20200101-00000${idx}`);
            fs.renameSync(path.join(backupDir, f), path.join(backupDir, agedName));
        }

        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '1';
        scheduleChatBackup({
            handle: 'u1',
            backupName: 'CharThree',
            backupDirectory: backupDir,
            header,
            body: [{ mes: 'three' }],
            integrity: 'i3',
        });

        const remaining = fs.readdirSync(backupDir);
        expect(remaining).toHaveLength(1);
        expect(remaining[0]).toMatch(/^chat_charthree_/);
        expect(fs.readFileSync(path.join(backupDir, remaining[0]), 'utf8')).toContain('"three"');
    });
});
