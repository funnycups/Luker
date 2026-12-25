/**
 * @jest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { downloadFromServer, triggerNativeDownload } from '../../public/scripts/luker-download.js';

function jsonResponse(body, { status = 200, statusText = 'OK' } = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText,
        headers: new Headers({ 'content-type': 'application/json' }),
        async json() {
            return body;
        },
        clone() {
            return this;
        },
    };
}

describe('luker-download native streaming flow', () => {
    /** @type {Array<{ href: string, download: string | null, hasDownload: boolean }>} */
    let clickedAnchors;
    let origFetch;
    let origAnchorClick;

    beforeEach(() => {
        clickedAnchors = [];
        origFetch = globalThis.fetch;
        origAnchorClick = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
            clickedAnchors.push({
                href: this.getAttribute('href') || '',
                download: this.getAttribute('download'),
                hasDownload: this.hasAttribute('download'),
            });
        };
        delete window.LukerAndroid;
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        HTMLAnchorElement.prototype.click = origAnchorClick;
        delete window.LukerAndroid;
        jest.restoreAllMocks();
    });

    test('mints a download ticket, triggers native anchor download, and reports progress until done', async () => {
        const statusReplies = [
            jsonResponse({ status: 'pending', bytesWritten: 0, fileName: 'alice-2026.zip', error: null }),
            jsonResponse({ status: 'streaming', bytesWritten: 1024 * 1024, fileName: 'alice-2026.zip', error: null }),
            jsonResponse({ status: 'done', bytesWritten: 4 * 1024 * 1024, fileName: 'alice-2026.zip', error: null }),
        ];
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            fetchCalls.push({ url, init });
            if (url === '/api/users/backup/ticket') {
                return jsonResponse({
                    ticket: 'a'.repeat(64),
                    downloadUrl: `/api/users/backup/download/${'a'.repeat(64)}`,
                    statusUrl: `/api/users/backup/ticket/${'a'.repeat(64)}`,
                    fileName: 'alice-2026.zip',
                });
            }
            if (url === `/api/users/backup/ticket/${'a'.repeat(64)}`) {
                return statusReplies.shift();
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const progressEvents = [];
        const result = await downloadFromServer({
            ticketUrl: '/api/users/backup/ticket',
            mimeType: 'application/zip',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' },
            body: JSON.stringify({ handle: 'alice', selection: { settings: true } }),
            onProgress: (p) => progressEvents.push({ ...p }),
            pollIntervalMs: 1,
        });

        expect(result).toEqual({
            via: 'browser',
            fileName: 'alice-2026.zip',
            size: 4 * 1024 * 1024,
        });
        expect(clickedAnchors).toEqual([
            {
                href: `/api/users/backup/download/${'a'.repeat(64)}`,
                download: 'alice-2026.zip',
                hasDownload: true,
            },
        ]);
        expect(fetchCalls.some((c) => c.url.includes('/download/'))).toBe(false);
        expect(progressEvents.map((p) => p.loaded)).toContain(1024 * 1024);
        expect(progressEvents.at(-1)).toEqual({ loaded: 4 * 1024 * 1024, total: 0 });
    });

    test('surfaces structured server errors from the ticket endpoint before triggering any download', async () => {
        globalThis.fetch = jest.fn(async () => jsonResponse(
            { error: 'Full data backup is disabled' },
            { status: 403, statusText: 'Forbidden' },
        ));

        await expect(downloadFromServer({
            ticketUrl: '/api/users/backup/ticket',
            mimeType: 'application/zip',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ handle: 'alice' }),
        })).rejects.toMatchObject({
            status: 403,
            serverMessage: 'Full data backup is disabled',
            message: 'Full data backup is disabled',
        });
        expect(clickedAnchors).toEqual([]);
    });

    test('throws when the server reports an aborted or errored download stream', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/users/backup/ticket') {
                return jsonResponse({
                    ticket: 'b'.repeat(64),
                    downloadUrl: `/api/users/backup/download/${'b'.repeat(64)}`,
                    statusUrl: `/api/users/backup/ticket/${'b'.repeat(64)}`,
                    fileName: 'alice-2026.zip',
                });
            }
            return jsonResponse({ status: 'aborted', bytesWritten: 512, fileName: 'alice-2026.zip', error: null });
        });

        await expect(downloadFromServer({
            ticketUrl: '/api/users/backup/ticket',
            mimeType: 'application/zip',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
            pollIntervalMs: 1,
        })).rejects.toMatchObject({ aborted: true });
    });

    test('hands the minted GET downloadUrl to LukerAndroid.saveFileFromUrl without triggering an anchor navigation', async () => {
        const saveFileFromUrl = jest.fn();
        window.LukerAndroid = { saveFileFromUrl };

        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/users/backup/ticket') {
                return jsonResponse({
                    ticket: 'c'.repeat(64),
                    downloadUrl: `/api/users/backup/download/${'c'.repeat(64)}`,
                    statusUrl: `/api/users/backup/ticket/${'c'.repeat(64)}`,
                    fileName: 'alice-android.zip',
                });
            }
            throw new Error(`Android flow should not poll status: ${url}`);
        });

        const result = await downloadFromServer({
            ticketUrl: '/api/users/backup/ticket',
            mimeType: 'application/zip',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ handle: 'alice' }),
        });

        expect(result).toEqual({
            via: 'android',
            fileName: 'alice-android.zip',
            size: 0,
        });
        expect(clickedAnchors).toEqual([]);
        expect(saveFileFromUrl).toHaveBeenCalledTimes(1);
        expect(JSON.parse(saveFileFromUrl.mock.calls[0][0])).toEqual({
            url: `/api/users/backup/download/${'c'.repeat(64)}`,
            fileName: 'alice-android.zip',
            mimeType: 'application/zip',
            method: 'GET',
            headers: {},
            body: null,
        });
    });

    test('triggerNativeDownload always sets the download attribute even when fileName is empty', () => {
        expect(triggerNativeDownload({
            url: '/api/users/backup/download/abc',
            fileName: 'backup.zip',
            mimeType: 'application/zip',
        })).toEqual({ via: 'browser' });
        expect(triggerNativeDownload({
            url: '/api/users/backup/download/empty-name',
            fileName: '',
            mimeType: 'application/zip',
        })).toEqual({ via: 'browser' });
        expect(clickedAnchors).toEqual([
            { href: '/api/users/backup/download/abc', download: 'backup.zip', hasDownload: true },
            { href: '/api/users/backup/download/empty-name', download: '', hasDownload: true },
        ]);
    });

    test('downloadFromServer direct-URL mode rejects non-GET methods, request bodies, or custom headers instead of firing a GET download', async () => {
        await expect(downloadFromServer({
            url: '/api/users/backup',
            method: 'POST',
            mimeType: 'application/zip',
        })).rejects.toThrow(/ticketUrl/i);

        await expect(downloadFromServer({
            url: '/api/users/backup',
            body: JSON.stringify({ handle: 'alice' }),
            mimeType: 'application/zip',
        })).rejects.toThrow(/ticketUrl/i);

        await expect(downloadFromServer({
            url: '/api/users/backup',
            headers: { 'X-CSRF-Token': 'tok' },
            mimeType: 'application/zip',
        })).rejects.toThrow(/ticketUrl/i);

        expect(clickedAnchors).toEqual([]);
    });

    test('triggerNativeDownload normalizes null or blank mimeType for Android bridge and rejects blank URLs', () => {
        const saveFileFromUrl = jest.fn();
        window.LukerAndroid = { saveFileFromUrl };

        expect(() => triggerNativeDownload({
            url: '   ',
            fileName: 'backup.zip',
            mimeType: 'application/zip',
        })).toThrow(/url is required/i);

        expect(triggerNativeDownload({
            url: '/api/users/backup/download/abc',
            fileName: null,
            mimeType: null,
        })).toEqual({ via: 'android' });

        expect(JSON.parse(saveFileFromUrl.mock.calls[0][0])).toEqual({
            url: '/api/users/backup/download/abc',
            fileName: '',
            mimeType: 'application/octet-stream',
            method: 'GET',
            headers: {},
            body: null,
        });
    });

    test('downloadFromServer rejects with AbortError if signal aborts while parsing terminal status JSON', async () => {
        const abort = new AbortController();
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/users/backup/ticket') {
                return jsonResponse({
                    ticket: 'd'.repeat(64),
                    downloadUrl: `/api/users/backup/download/${'d'.repeat(64)}`,
                    statusUrl: `/api/users/backup/ticket/${'d'.repeat(64)}`,
                    fileName: 'alice-2026.zip',
                });
            }
            return {
                ok: true,
                status: 200,
                statusText: 'OK',
                headers: new Headers({ 'content-type': 'application/json' }),
                async json() {
                    abort.abort();
                    return { status: 'done', bytesWritten: 2048, fileName: 'alice-2026.zip', error: null };
                },
                clone() {
                    return this;
                },
            };
        });

        await expect(downloadFromServer({
            ticketUrl: '/api/users/backup/ticket',
            mimeType: 'application/zip',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
            signal: abort.signal,
            pollIntervalMs: 1,
        })).rejects.toMatchObject({ name: 'AbortError' });
    });

    test('downloadFromServer rejects immediately when statusUrl returns an unrecognized ticket status', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/users/backup/ticket') {
                return jsonResponse({
                    ticket: 'e'.repeat(64),
                    downloadUrl: `/api/users/backup/download/${'e'.repeat(64)}`,
                    statusUrl: `/api/users/backup/ticket/${'e'.repeat(64)}`,
                    fileName: 'alice-2026.zip',
                });
            }
            return jsonResponse({ ok: true });
        });

        const guard = new Promise((_resolve, reject) => {
            setTimeout(() => reject(new Error('poll loop did not terminate on invalid status payload')), 120);
        });

        await expect(Promise.race([
            downloadFromServer({
                ticketUrl: '/api/users/backup/ticket',
                mimeType: 'application/zip',
                headers: { 'Content-Type': 'application/json' },
                body: '{}',
                pollIntervalMs: 1,
            }),
            guard,
        ])).rejects.toThrow(/unexpected download ticket status/i);
    });

    test('downloadFromServer posts to cancelUrl with caller headers when signal aborts during polling', async () => {
        const abort = new AbortController();
        const ticket = 'f'.repeat(64);
        const cancelCalls = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (url === '/api/users/backup/ticket') {
                return jsonResponse({
                    ticket,
                    downloadUrl: `/api/users/backup/download/${ticket}`,
                    statusUrl: `/api/users/backup/ticket/${ticket}`,
                    cancelUrl: `/api/users/backup/ticket/${ticket}/cancel`,
                    fileName: 'alice-2026.zip',
                });
            }
            if (url === `/api/users/backup/ticket/${ticket}/cancel`) {
                cancelCalls.push({ url, init });
                return jsonResponse({ status: 'aborted', bytesWritten: 1024, fileName: 'alice-2026.zip', error: null });
            }
            if (url === `/api/users/backup/ticket/${ticket}`) {
                return new Promise((_resolve, reject) => {
                    const onAbort = () => {
                        const err = new Error('The operation was aborted.');
                        err.name = 'AbortError';
                        reject(err);
                    };
                    if (init.signal?.aborted) {
                        onAbort();
                        return;
                    }
                    init.signal?.addEventListener('abort', onAbort, { once: true });
                    setTimeout(() => abort.abort(), 5);
                });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf-123' };
        await expect(downloadFromServer({
            ticketUrl: '/api/users/backup/ticket',
            mimeType: 'application/zip',
            headers,
            body: '{}',
            signal: abort.signal,
            pollIntervalMs: 1,
        })).rejects.toMatchObject({ name: 'AbortError' });

        expect(cancelCalls).toHaveLength(1);
        expect(cancelCalls[0].url).toBe(`/api/users/backup/ticket/${ticket}/cancel`);
        expect(cancelCalls[0].init.method).toBe('POST');
        expect(cancelCalls[0].init.headers).toEqual(headers);
        expect(cancelCalls[0].init.signal).toBeUndefined();
    });

    test('downloadFromServer cancels minted pending ticket if signal aborts before download starts', async () => {
        const abort = new AbortController();
        const ticket = '9'.repeat(64);
        const cancelCalls = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (url === '/api/users/backup/ticket') {
                return {
                    ok: true,
                    status: 200,
                    statusText: 'OK',
                    headers: new Headers({ 'content-type': 'application/json' }),
                    async json() {
                        abort.abort();
                        return {
                            ticket,
                            downloadUrl: `/api/users/backup/download/${ticket}`,
                            statusUrl: `/api/users/backup/ticket/${ticket}`,
                            cancelUrl: `/api/users/backup/ticket/${ticket}/cancel`,
                            fileName: 'alice-2026.zip',
                        };
                    },
                    clone() {
                        return this;
                    },
                };
            }
            if (url === `/api/users/backup/ticket/${ticket}/cancel`) {
                cancelCalls.push({ url, init });
                return jsonResponse({ status: 'aborted', bytesWritten: 0, fileName: 'alice-2026.zip', error: null });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        await expect(downloadFromServer({
            ticketUrl: '/api/users/backup/ticket',
            mimeType: 'application/zip',
            headers: { 'X-CSRF-Token': 'tok' },
            body: '{}',
            signal: abort.signal,
            pollIntervalMs: 1,
        })).rejects.toMatchObject({ name: 'AbortError' });

        expect(clickedAnchors).toEqual([]);
        expect(cancelCalls).toHaveLength(1);
        expect(cancelCalls[0].init.method).toBe('POST');
    });
});
