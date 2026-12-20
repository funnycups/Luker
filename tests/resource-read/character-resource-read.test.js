// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { invalidateAllCharacterResources, invalidateCharacterResource, loadCharacterResource } from '../../public/scripts/character/resource-read.js';
import { resetResourceReads } from '../../public/scripts/resource-read.js';
import { BULK_RESOURCE_READ_CONCURRENCY } from '../../public/scripts/util/concurrent-map.js';

function jsonResponse(body, { status = 200, etag = 'W/"ok"' } = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? 'OK' : 'Error',
        headers: new Headers({ 'content-type': 'application/json', etag }),
        json: async () => body,
        text: async () => JSON.stringify(body),
    };
}

describe('loadCharacterResource 2-RTT parallel fields+meta, local projection, and error handling', () => {
    const origFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = origFetch;
        resetResourceReads();
    });

    test('fetches /fields?mode=grouped and /meta in parallel on RTT 1, bounds /group + /field concurrency, and projects V2 card locally', async () => {
        const extraFieldCount = BULK_RESOURCE_READ_CONCURRENCY + 20;
        const groups = [
            { id: 'card-core', etag: 'W/"core"' },
        ];
        const fields = Array.from({ length: extraFieldCount }, (_, index) => ({
            path: `/data/extensions/ext_${index}`,
            etag: `W/"e${index}"`,
        }));
        const rawLayout = [
            '{"spec":', { path: '/spec' },
            ',"spec_version":', { path: '/spec_version' },
            ',"data":{"name":', { path: '/data/name' },
            ',"description":', { path: '/data/description' },
            ',"first_mes":', { path: '/data/first_mes' },
            ',"extensions":{',
        ];
        for (let index = 0; index < extraFieldCount; index++) {
            if (index > 0) rawLayout.push(',');
            rawLayout.push(`"ext_${index}":`, { path: `/data/extensions/ext_${index}` });
        }
        rawLayout.push('}}}');

        let fieldsRequested = false;
        let metaRequested = false;
        let bothStartedBeforeEitherResolved = false;
        let releaseRound1;
        const round1Gate = new Promise((resolve) => {
            releaseRound1 = resolve;
        });

        let inFlightRound2 = 0;
        let maxInFlightRound2 = 0;
        const requestedPaths = [];

        globalThis.fetch = jest.fn(async (url) => {
            const urlText = String(url);
            const parsedUrl = new URL(urlText, 'http://127.0.0.1');
            requestedPaths.push(parsedUrl.pathname);

            if (parsedUrl.pathname === '/api/bootstrap/metadata') {
                return jsonResponse({ account: 'default-user' });
            }
            if (parsedUrl.pathname === '/api/characters/fields') {
                expect(parsedUrl.searchParams.get('mode')).toBe('grouped');
                fieldsRequested = true;
                if (metaRequested) {
                    bothStartedBeforeEitherResolved = true;
                    releaseRound1();
                }
                await round1Gate;
                return jsonResponse({ rawLayout, groups, fields }, { etag: 'W/"dir"' });
            }
            if (parsedUrl.pathname === '/api/characters/meta') {
                metaRequested = true;
                if (fieldsRequested) {
                    bothStartedBeforeEitherResolved = true;
                    releaseRound1();
                }
                await round1Gate;
                return jsonResponse({
                    date_added: 1700000000100,
                    date_last_chat: 1700000009000,
                    chat_size: 0,
                }, { etag: 'W/"meta"' });
            }
            if (parsedUrl.pathname === '/api/characters/group') {
                inFlightRound2 += 1;
                maxInFlightRound2 = Math.max(maxInFlightRound2, inFlightRound2);
                await new Promise((resolve) => setTimeout(resolve, 2));
                inFlightRound2 -= 1;

                expect(parsedUrl.searchParams.get('group')).toBe('card-core');
                return jsonResponse({
                    group: 'card-core',
                    fields: {
                        '/spec': JSON.stringify('chara_card_v2'),
                        '/spec_version': JSON.stringify('2.0'),
                        '/data/name': JSON.stringify('Sample'),
                        '/data/description': JSON.stringify('Sample desc'),
                        '/data/first_mes': JSON.stringify('Hello there'),
                    },
                }, { etag: 'W/"core"' });
            }
            if (parsedUrl.pathname === '/api/characters/field') {
                const fieldPath = parsedUrl.searchParams.get('path');
                inFlightRound2 += 1;
                maxInFlightRound2 = Math.max(maxInFlightRound2, inFlightRound2);
                await new Promise((resolve) => setTimeout(resolve, 2));
                inFlightRound2 -= 1;

                const index = Number(fieldPath.slice('/data/extensions/ext_'.length));
                return jsonResponse(index, { etag: `W/"e${index}"` });
            }
            throw new Error(`Unexpected fetch URL: ${urlText}`);
        });

        const character = await loadCharacterResource('sample.png');

        expect(bothStartedBeforeEitherResolved).toBe(true);
        expect(new Set(requestedPaths)).toEqual(new Set([
            '/api/bootstrap/metadata',
            '/api/characters/fields',
            '/api/characters/meta',
            '/api/characters/group',
            '/api/characters/field',
        ]));
        expect(character.avatar).toBe('sample.png');
        expect(character.name).toBe('Sample');
        expect(character.description).toBe('Sample desc');
        expect(character.first_mes).toBe('Hello there');
        expect(character.data.name).toBe('Sample');
        expect(character.data.extensions[`ext_${extraFieldCount - 1}`]).toBe(extraFieldCount - 1);
        expect(character.date_added).toBe(1700000000100);
        expect(character.date_last_chat).toBe(1700000009000);
        expect(character.chat_size).toBe(0);
        expect(character.create_date).toBe(new Date(1700000000100).toISOString());
        expect(JSON.parse(character.json_data).data.description).toBe('Sample desc');
        expect(maxInFlightRound2).toBeGreaterThan(1);
        expect(maxInFlightRound2).toBeLessThanOrEqual(BULK_RESOURCE_READ_CONCURRENCY);
    });

    test('projects a V1 card locally from /fields?mode=grouped + /group + /field + /meta', async () => {
        const groups = [{ id: 'card-core', etag: 'W/"core"' }];
        const fields = [{ path: '/extensions', etag: 'W/"e"' }];
        const rawLayout = [
            '{"name":', { path: '/name' },
            ',"description":', { path: '/description' },
            ',"first_mes":', { path: '/first_mes' },
            ',"extensions":', { path: '/extensions' },
            '}',
        ];

        globalThis.fetch = jest.fn(async (url) => {
            const parsedUrl = new URL(String(url), 'http://127.0.0.1');
            if (parsedUrl.pathname === '/api/bootstrap/metadata') {
                return jsonResponse({ account: 'default-user' });
            }
            if (parsedUrl.pathname === '/api/characters/fields') {
                expect(parsedUrl.searchParams.get('mode')).toBe('grouped');
                return jsonResponse({ rawLayout, groups, fields }, { etag: 'W/"dir"' });
            }
            if (parsedUrl.pathname === '/api/characters/meta') {
                return jsonResponse({ date_added: 1700000001000, date_last_chat: 0, chat_size: 0 }, { etag: 'W/"meta"' });
            }
            if (parsedUrl.pathname === '/api/characters/group') {
                return jsonResponse({
                    group: 'card-core',
                    fields: {
                        '/name': JSON.stringify('Legacy'),
                        '/description': JSON.stringify('V1 body'),
                        '/first_mes': JSON.stringify('Hi V1'),
                    },
                }, { etag: 'W/"core"' });
            }
            if (parsedUrl.pathname === '/api/characters/field') {
                const fieldPath = parsedUrl.searchParams.get('path');
                if (fieldPath === '/extensions') return jsonResponse({ keep: true }, { etag: 'W/"e"' });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const character = await loadCharacterResource('legacy.png');
        expect(character.spec).toBe('chara_card_v2');
        expect(character.data.name).toBe('Legacy');
        expect(character.data.description).toBe('V1 body');
        expect(character.data.extensions.keep).toBe(true);
        expect(character.name).toBe('Legacy');
        expect(character.description).toBe('V1 body');
        expect(character.first_mes).toBe('Hi V1');
        expect(JSON.parse(character.json_data)).toEqual({
            name: 'Legacy',
            description: 'V1 body',
            first_mes: 'Hi V1',
            extensions: { keep: true },
        });
    });

    test('aborts pending /meta request immediately when /fields fails on RTT 1', async () => {
        let metaAborted = false;

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const parsedUrl = new URL(String(url), 'http://127.0.0.1');
            if (parsedUrl.pathname === '/api/bootstrap/metadata') {
                return jsonResponse({ account: 'default-user' });
            }
            if (parsedUrl.pathname === '/api/characters/fields') {
                return jsonResponse({ code: 'not_found' }, { status: 404 });
            }
            if (parsedUrl.pathname === '/api/characters/meta') {
                return new Promise((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => {
                        metaAborted = true;
                        reject(new DOMException('Aborted', 'AbortError'));
                    }, { once: true });
                });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        await expect(loadCharacterResource('missing.png')).rejects.toMatchObject({
            code: 'http_error',
            status: 404,
        });
        expect(metaAborted).toBe(true);
    });

    test('aborts pending /fields request immediately when /meta fails on RTT 1', async () => {
        let fieldsAborted = false;

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const parsedUrl = new URL(String(url), 'http://127.0.0.1');
            if (parsedUrl.pathname === '/api/bootstrap/metadata') {
                return jsonResponse({ account: 'default-user' });
            }
            if (parsedUrl.pathname === '/api/characters/meta') {
                return jsonResponse({ code: 'not_found' }, { status: 404 });
            }
            if (parsedUrl.pathname === '/api/characters/fields') {
                return new Promise((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => {
                        fieldsAborted = true;
                        reject(new DOMException('Aborted', 'AbortError'));
                    }, { once: true });
                });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        await expect(loadCharacterResource('missing.png')).rejects.toMatchObject({
            code: 'http_error',
            status: 404,
        });
        expect(fieldsAborted).toBe(true);
    });

    test('rejects invalid /meta payload with invalid_resource and aborts pending /fields immediately', async () => {
        let fieldsAborted = false;

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const parsedUrl = new URL(String(url), 'http://127.0.0.1');
            if (parsedUrl.pathname === '/api/bootstrap/metadata') {
                return jsonResponse({ account: 'default-user' });
            }
            if (parsedUrl.pathname === '/api/characters/fields') {
                return new Promise((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => {
                        fieldsAborted = true;
                        reject(new DOMException('Aborted', 'AbortError'));
                    }, { once: true });
                });
            }
            if (parsedUrl.pathname === '/api/characters/meta') {
                return jsonResponse({ date_added: 'not-a-number', date_last_chat: 0, chat_size: 0 }, { etag: 'W/"meta"' });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        await expect(loadCharacterResource('bad-meta.png')).rejects.toMatchObject({
            code: 'invalid_resource',
        });
        expect(fieldsAborted).toBe(true);
    });

    test('rejects incomplete /fields directory with invalid_resource and aborts pending /meta immediately', async () => {
        let metaAborted = false;

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const parsedUrl = new URL(String(url), 'http://127.0.0.1');
            if (parsedUrl.pathname === '/api/bootstrap/metadata') {
                return jsonResponse({ account: 'default-user' });
            }
            if (parsedUrl.pathname === '/api/characters/fields') {
                return jsonResponse({ rawLayout: null, fields: [] }, { etag: 'W/"dir"' });
            }
            if (parsedUrl.pathname === '/api/characters/meta') {
                return new Promise((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => {
                        metaAborted = true;
                        reject(new DOMException('Aborted', 'AbortError'));
                    }, { once: true });
                });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        await expect(loadCharacterResource('bad-dir.png')).rejects.toMatchObject({
            code: 'invalid_resource',
        });
        expect(metaAborted).toBe(true);
    });

    test('aborts in-flight sibling field fetches when one field returns a validator conflict', async () => {
        const fields = [
            { path: '/bad', etag: 'W/"expected"' },
            { path: '/slow', etag: 'W/"slow"' },
        ];
        const rawLayout = ['{"bad":', { path: '/bad' }, ',"slow":', { path: '/slow' }, '}'];
        let slowAborted = false;

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const parsedUrl = new URL(String(url), 'http://127.0.0.1');
            if (parsedUrl.pathname === '/api/bootstrap/metadata') {
                return jsonResponse({ account: 'default-user' });
            }
            if (parsedUrl.pathname === '/api/characters/fields') {
                return jsonResponse({ rawLayout, groups: [], fields }, { etag: 'W/"dir"' });
            }
            if (parsedUrl.pathname === '/api/characters/meta') {
                return jsonResponse({ date_added: 1700000000000, date_last_chat: 0, chat_size: 0 }, { etag: 'W/"meta"' });
            }
            if (parsedUrl.pathname === '/api/characters/field') {
                const fieldPath = parsedUrl.searchParams.get('path');
                if (fieldPath === '/bad') {
                    return jsonResponse('mismatch', { etag: 'W/"stale"' });
                }
                return new Promise((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => {
                        slowAborted = true;
                        reject(new DOMException('Aborted', 'AbortError'));
                    }, { once: true });
                });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        await expect(loadCharacterResource('sample.png')).rejects.toMatchObject({
            code: 'read_conflict',
            path: '/bad',
            expected: 'W/"expected"',
            actual: 'W/"stale"',
        });
        expect(slowAborted).toBe(true);
    });

    test('invalidateCharacterResource aborts in-flight /meta alongside /fields', async () => {
        let metaAborted = false;
        let fieldsAborted = false;
        let bothStartedResolve;
        const bothStarted = new Promise((resolve) => {
            bothStartedResolve = resolve;
        });
        let startedCount = 0;

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const parsedUrl = new URL(String(url), 'http://127.0.0.1');
            if (parsedUrl.pathname === '/api/bootstrap/metadata') {
                return jsonResponse({ account: 'default-user' });
            }
            if (parsedUrl.pathname === '/api/characters/fields' || parsedUrl.pathname === '/api/characters/meta') {
                startedCount += 1;
                if (startedCount === 2) bothStartedResolve();
                return new Promise((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => {
                        if (parsedUrl.pathname === '/api/characters/meta') metaAborted = true;
                        if (parsedUrl.pathname === '/api/characters/fields') fieldsAborted = true;
                        reject(new DOMException('Aborted', 'AbortError'));
                    }, { once: true });
                });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const loadPromise = loadCharacterResource('invalidate-me.png');
        await bothStarted;
        await invalidateCharacterResource('invalidate-me.png');
        await expect(loadPromise).rejects.toThrow();
        expect(fieldsAborted).toBe(true);
        expect(metaAborted).toBe(true);
    });

    test('loadCharacterResource aborts when resetResourceReads advances resetEpoch mid-flight', async () => {
        let releaseBootstrap;
        const bootstrapGate = new Promise((resolve) => { releaseBootstrap = resolve; });

        globalThis.fetch = jest.fn(async (url) => {
            const parsedUrl = new URL(String(url), 'http://127.0.0.1');
            if (parsedUrl.pathname === '/api/bootstrap/metadata') {
                await bootstrapGate;
                return jsonResponse({ account: 'default-user' });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const loadPromise = loadCharacterResource('epoch-test.png');
        resetResourceReads();
        releaseBootstrap();
        await expect(loadPromise).rejects.toMatchObject({ name: 'AbortError' });
    });

    test('invalidateAllCharacterResources aborts concurrent reads across all avatars including first-time reads', async () => {
        let releaseBootstrap;
        const bootstrapGate = new Promise((resolve) => { releaseBootstrap = resolve; });

        globalThis.fetch = jest.fn(async (url) => {
            const parsedUrl = new URL(String(url), 'http://127.0.0.1');
            if (parsedUrl.pathname === '/api/bootstrap/metadata') {
                await bootstrapGate;
                return jsonResponse({ account: 'default-user' });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const loadA = loadCharacterResource('brand-new-a.png');
        const loadB = loadCharacterResource('brand-new-b.png');
        invalidateAllCharacterResources();
        releaseBootstrap();
        await expect(loadA).rejects.toMatchObject({ name: 'AbortError' });
        await expect(loadB).rejects.toMatchObject({ name: 'AbortError' });
    });
});
