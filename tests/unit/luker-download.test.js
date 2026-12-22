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
    /** @type {Array<{ href: string, download: string }>} */
    let clickedAnchors;
    let origFetch;
    let origCreateObjectURL;
    let origAnchorClick;

    beforeEach(() => {
        clickedAnchors = [];
        origFetch = globalThis.fetch;
        origCreateObjectURL = URL.createObjectURL;
        URL.createObjectURL = jest.fn(() => {
            throw new Error('URL.createObjectURL must not be called for server downloads');
        });
        origAnchorClick = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
            clickedAnchors.push({
                href: this.getAttribute('href') || '',
                download: this.getAttribute('download') || '',
            });
        };
        delete window.LukerAndroid;
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        URL.createObjectURL = origCreateObjectURL;
        HTMLAnchorElement.prototype.click = origAnchorClick;
        delete window.LukerAndroid;
        jest.restoreAllMocks();
    });

    test('mints a download ticket, triggers native anchor download without Blob buffering, and reports progress until done', async () => {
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
            },
        ]);
        expect(fetchCalls.some((c) => c.url.includes('/download/'))).toBe(false);
        expect(URL.createObjectURL).not.toHaveBeenCalled();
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

    test('triggerNativeDownload dispatches direct GET URLs to anchor on browser and bridge on Android', () => {
        expect(triggerNativeDownload({
            url: '/api/users/backup/download/abc',
            fileName: 'backup.zip',
            mimeType: 'application/zip',
        })).toEqual({ via: 'browser' });
        expect(clickedAnchors).toEqual([
            { href: '/api/users/backup/download/abc', download: 'backup.zip' },
        ]);
    });
});
