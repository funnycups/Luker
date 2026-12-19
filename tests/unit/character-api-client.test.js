import { describe, expect, jest, test } from '@jest/globals';

import {
    CharacterWriteError,
    createCharacterRequest,
    duplicateCharacterRequest,
    editCharacterAvatarRequest,
    editCharacterRequest,
    mergeCharacterAttributes,
    patchCharacterRequest,
} from '../../public/scripts/character/api-client.js';

function makeResponse(body, { status = 200, statusText = '', headers = {} } = {}) {
    const normalizedHeaders = new Headers(headers);
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText,
        headers: normalizedHeaders,
        async text() {
            return typeof body === 'string' ? body : JSON.stringify(body);
        },
        async json() {
            return typeof body === 'string' ? JSON.parse(body) : body;
        },
    };
}

describe('public/scripts/character/api-client.js', () => {
    describe('mergeCharacterAttributes', () => {
        test('serializes nested data, expectedVersion, replacePaths, and root attributes with idempotency header', async () => {
            const calls = [];
            const getHeaders = jest.fn(() => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' }));
            const fetchImpl = jest.fn(async (url, init) => {
                calls.push({ url, init });
                return makeResponse('OK', {
                    status: 200,
                    statusText: 'OK',
                    headers: {
                        'content-type': 'text/plain; charset=utf-8',
                        'X-Character-Version': 'v42',
                    },
                });
            });

            const result = await mergeCharacterAttributes({
                avatar: 'Alice.png',
                attributes: { avatar: 'Wrong.png', chat: 'c1' },
                data: { extensions: { fav: true } },
                expectedVersion: 'v41',
                replacePaths: ['data.tags'],
                getHeaders,
                fetchImpl,
                idempotencyKey: 'key-merge-1',
            });

            expect(getHeaders).toHaveBeenCalledWith();
            expect(calls).toHaveLength(1);
            expect(calls[0].url).toBe('/api/characters/merge-attributes');
            expect(calls[0].init.method).toBe('POST');
            expect(calls[0].init.cache).toBe('no-cache');
            expect(calls[0].init.headers).toEqual({
                'Content-Type': 'application/json',
                'X-CSRF-Token': 'tok',
                'X-Idempotency-Key': 'key-merge-1',
            });
            expect(JSON.parse(calls[0].init.body)).toEqual({
                avatar: 'Alice.png',
                chat: 'c1',
                data: { extensions: { fav: true } },
                expectedVersion: 'v41',
                replacePaths: ['data.tags'],
            });
            expect(result.data).toBeNull();
            expect(result.version).toBe('v42');
            expect(result.response.ok).toBe(true);
        });

        test('auto-generates X-Idempotency-Key and parses JSON response when content-type is application/json', async () => {
            let capturedHeaders;
            const fetchImpl = jest.fn(async (_url, init) => {
                capturedHeaders = init.headers;
                return makeResponse({ updated: ['Alice.png'] }, {
                    status: 200,
                    headers: { 'content-type': 'application/json; charset=utf-8' },
                });
            });

            const result = await mergeCharacterAttributes({
                avatar: 'Alice.png',
                attributes: { chat: 'c2' },
                getHeaders: () => ({ 'Content-Type': 'application/json' }),
                fetchImpl,
            });

            expect(capturedHeaders['X-Idempotency-Key']).toMatch(/^[\x21-\x7e]{1,128}$/);
            expect(result.data).toEqual({ updated: ['Alice.png'] });
            expect(result.version).toBeNull();
        });

        test('parses 400 { message, error } into CharacterWriteError with field set', async () => {
            const fetchImpl = jest.fn(async () => makeResponse(
                { message: 'Invalid avatar value', error: 'avatar' },
                { status: 400, headers: { 'content-type': 'application/json' } },
            ));

            let caught;
            try {
                await mergeCharacterAttributes({
                    avatar: '../bad.png',
                    data: { name: 'Bad' },
                    getHeaders: () => ({}),
                    fetchImpl,
                });
            } catch (err) {
                caught = err;
            }

            expect(caught).toBeInstanceOf(CharacterWriteError);
            expect(caught.status).toBe(400);
            expect(caught.message).toBe('Invalid avatar value');
            expect(caught.field).toBe('avatar');
            expect(caught.payload).toEqual({ message: 'Invalid avatar value', error: 'avatar' });
            expect(caught.isReadOnly).toBe(false);
            expect(caught.isConflict).toBe(false);
        });

        test('sets isReadOnly on 503 storage_read_only response', async () => {
            const fetchImpl = jest.fn(async () => makeResponse(
                { error: 'storage_read_only', message: 'Migration in progress' },
                { status: 503, headers: { 'content-type': 'application/json' } },
            ));

            await expect(mergeCharacterAttributes({
                avatar: 'Alice.png',
                data: { extensions: { fav: true } },
                getHeaders: () => ({}),
                fetchImpl,
            })).rejects.toMatchObject({
                name: 'CharacterWriteError',
                status: 503,
                code: 'storage_read_only',
                message: 'Migration in progress',
                isReadOnly: true,
                isConflict: false,
            });
        });

        test('sets isConflict on 409 response and handles non-JSON 500 text without SyntaxError', async () => {
            const conflictFetch = jest.fn(async () => makeResponse(
                { code: 'version_mismatch', details: { expected: 'v1', actual: 'v2' } },
                { status: 409, headers: { 'content-type': 'application/json' } },
            ));
            await expect(mergeCharacterAttributes({
                avatar: 'Alice.png',
                data: { name: 'A' },
                getHeaders: () => ({}),
                fetchImpl: conflictFetch,
            })).rejects.toMatchObject({
                name: 'CharacterWriteError',
                status: 409,
                code: 'version_mismatch',
                isConflict: true,
                isReadOnly: false,
            });

            const textErrFetch = jest.fn(async () => makeResponse(
                'Upstream crash details',
                { status: 500, headers: { 'content-type': 'text/plain' } },
            ));
            await expect(mergeCharacterAttributes({
                avatar: 'Alice.png',
                data: { name: 'A' },
                getHeaders: () => ({}),
                fetchImpl: textErrFetch,
            })).rejects.toMatchObject({
                name: 'CharacterWriteError',
                status: 500,
                message: 'Upstream crash details',
                payload: null,
                isReadOnly: false,
                isConflict: false,
            });
        });

        test('throws CharacterWriteError on 2xx application/json with empty or malformed JSON body', async () => {
            const malformedFetch = jest.fn(async () => makeResponse('{broken', {
                status: 200,
                headers: { 'content-type': 'application/json; charset=utf-8' },
            }));
            await expect(mergeCharacterAttributes({
                avatar: 'Alice.png',
                attributes: { chat: 'c1' },
                getHeaders: () => ({}),
                fetchImpl: malformedFetch,
            })).rejects.toMatchObject({
                name: 'CharacterWriteError',
                status: 200,
                payload: '{broken',
            });

            const emptyFetch = jest.fn(async () => makeResponse('', {
                status: 200,
                headers: { 'content-type': 'application/json' },
            }));
            await expect(mergeCharacterAttributes({
                avatar: 'Alice.png',
                attributes: { chat: 'c1' },
                getHeaders: () => ({}),
                fetchImpl: emptyFetch,
            })).rejects.toMatchObject({
                name: 'CharacterWriteError',
                status: 200,
                payload: null,
            });
        });
    });

    describe('createCharacterRequest', () => {
        test('supports JSON body without omitContentType and returns avatarKey', async () => {
            const getHeaders = jest.fn(() => ({ 'Content-Type': 'application/json' }));
            const calls = [];
            const fetchImpl = jest.fn(async (url, init) => {
                calls.push({ url, init });
                return makeResponse('Alice.png', { status: 200 });
            });

            const result = await createCharacterRequest({
                body: { ch_name: 'Alice' },
                isFormData: false,
                getHeaders,
                fetchImpl,
                idempotencyKey: 'key-create-json',
            });

            expect(getHeaders).toHaveBeenCalledWith();
            expect(calls[0].url).toBe('/api/characters/create');
            expect(calls[0].init.cache).toBe('no-cache');
            expect(calls[0].init.headers['X-Idempotency-Key']).toBe('key-create-json');
            expect(JSON.parse(calls[0].init.body)).toEqual({ ch_name: 'Alice' });
            expect(result.avatarKey).toBe('Alice.png');
        });

        test('supports FormData with omitContentType and encoded crop query parameter', async () => {
            const getHeaders = jest.fn(() => ({ 'X-CSRF-Token': 'abc' }));
            const formData = new FormData();
            formData.append('ch_name', 'Bob');
            const crop = { x: 1, y: 2, width: 100, height: 100 };
            let capturedUrl;
            let capturedInit;
            const fetchImpl = jest.fn(async (url, init) => {
                capturedUrl = url;
                capturedInit = init;
                return makeResponse('Bob.png', { status: 200 });
            });

            const result = await createCharacterRequest({
                body: formData,
                isFormData: true,
                crop,
                getHeaders,
                fetchImpl,
                idempotencyKey: 'key-create-form',
            });

            expect(getHeaders).toHaveBeenCalledWith({ omitContentType: true });
            expect(capturedUrl).toBe(`/api/characters/create?crop=${encodeURIComponent(JSON.stringify(crop))}`);
            expect(capturedInit.body).toBe(formData);
            expect(capturedInit.headers).toEqual({
                'X-CSRF-Token': 'abc',
                'X-Idempotency-Key': 'key-create-form',
            });
            expect(result.avatarKey).toBe('Bob.png');
        });

        test('throws CharacterWriteError on non-JSON error text', async () => {
            const fetchImpl = jest.fn(async () => makeResponse('Name invalid', {
                status: 400,
                headers: { 'content-type': 'text/plain' },
            }));

            await expect(createCharacterRequest({
                body: { ch_name: '' },
                getHeaders: () => ({}),
                fetchImpl,
            })).rejects.toMatchObject({
                name: 'CharacterWriteError',
                status: 400,
                message: 'Name invalid',
            });
        });
    });

    describe('editCharacterRequest', () => {
        test('sends FormData with omitContentType, encoded crop query param, and idempotency header', async () => {
            const getHeaders = jest.fn(() => ({ 'X-CSRF-Token': 'tok' }));
            const formData = new FormData();
            formData.append('avatar_url', 'Alice.png');
            const crop = { x: 10, y: 20, width: 50, height: 60 };
            let captured;
            const fetchImpl = jest.fn(async (url, init) => {
                captured = { url, init };
                return makeResponse('OK', { status: 200 });
            });

            const result = await editCharacterRequest({
                formData,
                crop,
                getHeaders,
                fetchImpl,
                idempotencyKey: 'key-edit-1',
            });

            expect(getHeaders).toHaveBeenCalledWith({ omitContentType: true });
            expect(captured.url).toBe(`/api/characters/edit?crop=${encodeURIComponent(JSON.stringify(crop))}`);
            expect(captured.init.method).toBe('POST');
            expect(captured.init.cache).toBe('no-cache');
            expect(captured.init.body).toBe(formData);
            expect(captured.init.headers['X-Idempotency-Key']).toBe('key-edit-1');
            expect(result.response.ok).toBe(true);
        });

        test('omits crop query when undefined and throws CharacterWriteError on failure', async () => {
            let capturedUrl;
            const fetchImpl = jest.fn(async (url) => {
                capturedUrl = url;
                return makeResponse('Read only', { status: 503 });
            });

            await expect(editCharacterRequest({
                formData: new FormData(),
                getHeaders: () => ({}),
                fetchImpl,
            })).rejects.toMatchObject({
                name: 'CharacterWriteError',
                status: 503,
                isReadOnly: true,
            });
            expect(capturedUrl).toBe('/api/characters/edit');
        });
    });

    describe('duplicateCharacterRequest', () => {
        test('returns { path, data, response } on HTTP 200 { path }', async () => {
            let captured;
            const fetchImpl = jest.fn(async (url, init) => {
                captured = { url, init };
                return makeResponse({ path: 'Alice_1.png' }, {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            });

            const result = await duplicateCharacterRequest({
                avatarUrl: 'Alice.png',
                getHeaders: () => ({ 'Content-Type': 'application/json' }),
                fetchImpl,
                idempotencyKey: 'key-dup-1',
            });

            expect(captured.url).toBe('/api/characters/duplicate');
            expect(captured.init.method).toBe('POST');
            expect(captured.init.headers['X-Idempotency-Key']).toBe('key-dup-1');
            expect(JSON.parse(captured.init.body)).toEqual({ avatar_url: 'Alice.png' });
            expect(result.path).toBe('Alice_1.png');
            expect(result.data).toEqual({ path: 'Alice_1.png' });
            expect(result.response.ok).toBe(true);
        });

        test('throws CharacterWriteError on HTTP 200 { error: true }', async () => {
            const fetchImpl = jest.fn(async () => makeResponse({ error: true }, {
                status: 200,
                headers: { 'content-type': 'application/json' },
            }));

            await expect(duplicateCharacterRequest({
                avatarUrl: 'Alice.png',
                getHeaders: () => ({}),
                fetchImpl,
            })).rejects.toMatchObject({
                name: 'CharacterWriteError',
                status: 200,
                code: 'duplicate_failed',
                payload: { error: true },
            });
        });

        test('throws CharacterWriteError on non-2xx and malformed 200 non-JSON response', async () => {
            const notFoundFetch = jest.fn(async () => makeResponse('', { status: 404, statusText: 'Not Found' }));
            await expect(duplicateCharacterRequest({
                avatarUrl: 'Missing.png',
                getHeaders: () => ({}),
                fetchImpl: notFoundFetch,
            })).rejects.toMatchObject({
                name: 'CharacterWriteError',
                status: 404,
            });

            const badJsonFetch = jest.fn(async () => makeResponse('<html>oops</html>', {
                status: 200,
                headers: { 'content-type': 'text/html' },
            }));
            await expect(duplicateCharacterRequest({
                avatarUrl: 'Alice.png',
                getHeaders: () => ({}),
                fetchImpl: badJsonFetch,
            })).rejects.toBeInstanceOf(CharacterWriteError);
        });
    });

    describe('patchCharacterRequest & editCharacterAvatarRequest', () => {
        test('patchCharacterRequest forwards exact URL, payload, cache, and idempotency header', async () => {
            let captured;
            const operations = [{ op: 'replace', path: '/data/description', value: 'Hi' }];
            const fetchImpl = jest.fn(async (url, init) => {
                captured = { url, init };
                return makeResponse('OK', { status: 200 });
            });

            const result = await patchCharacterRequest({
                avatarUrl: 'Alice.png',
                operations,
                getHeaders: () => ({ 'Content-Type': 'application/json' }),
                fetchImpl,
                idempotencyKey: 'key-patch-1',
            });

            expect(captured.url).toBe('/api/characters/patch');
            expect(captured.init.method).toBe('POST');
            expect(captured.init.cache).toBe('no-cache');
            expect(captured.init.headers['X-Idempotency-Key']).toBe('key-patch-1');
            expect(JSON.parse(captured.init.body)).toEqual({
                avatar_url: 'Alice.png',
                operations,
            });
            expect(result.response.ok).toBe(true);
        });

        test('patchCharacterRequest throws CharacterWriteError on failure', async () => {
            const fetchImpl = jest.fn(async () => makeResponse('Conflict', { status: 409 }));
            await expect(patchCharacterRequest({
                avatarUrl: 'Alice.png',
                operations: [],
                getHeaders: () => ({}),
                fetchImpl,
            })).rejects.toMatchObject({
                name: 'CharacterWriteError',
                status: 409,
                isConflict: true,
            });
        });

        test('editCharacterAvatarRequest forwards FormData with omitContentType and idempotency header', async () => {
            const getHeaders = jest.fn(() => ({ 'X-CSRF-Token': 'xyz' }));
            const formData = new FormData();
            formData.append('avatar_url', 'Alice.png');
            let captured;
            const fetchImpl = jest.fn(async (url, init) => {
                captured = { url, init };
                return makeResponse('OK', { status: 200 });
            });

            const result = await editCharacterAvatarRequest({
                formData,
                getHeaders,
                fetchImpl,
                idempotencyKey: 'key-avatar-1',
            });

            expect(getHeaders).toHaveBeenCalledWith({ omitContentType: true });
            expect(captured.url).toBe('/api/characters/edit-avatar');
            expect(captured.init.method).toBe('POST');
            expect(captured.init.body).toBe(formData);
            expect(captured.init.headers).toEqual({
                'X-CSRF-Token': 'xyz',
                'X-Idempotency-Key': 'key-avatar-1',
            });
            expect(result.response.ok).toBe(true);
        });

        test('editCharacterAvatarRequest throws CharacterWriteError on failure', async () => {
            const fetchImpl = jest.fn(async () => makeResponse('Bad image', { status: 400 }));
            await expect(editCharacterAvatarRequest({
                formData: new FormData(),
                getHeaders: () => ({}),
                fetchImpl,
            })).rejects.toMatchObject({
                name: 'CharacterWriteError',
                status: 400,
                message: 'Bad image',
            });
        });
    });
});
