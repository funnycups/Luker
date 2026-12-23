import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import { promises as fsPromises } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ensureRun, trackScope } from './harness/jest-run.js';
import { reloadConfigCache, setConfigFilePath } from '../src/util.js';
import initPrivateRequestFilter from '../src/private-request-filter.js';
import { router as contentManagerRouter } from '../src/endpoints/content-manager.js';
import { router as usersAdminRouter } from '../src/endpoints/users-admin.js';
import {
    HOST_NOT_WHITELISTED_ERROR,
    fetchWithImportHostApproval,
    readImportErrorPayload,
} from '../public/scripts/lib/import-host-approval.js';

const POPUP_RESULT = {
    AFFIRMATIVE: 1,
    NEGATIVE: 0,
    CANCELLED: null,
    CUSTOM1: 1001,
};

function makeJsonResponse(status, body, statusText = '') {
    return new Response(JSON.stringify(body), {
        status,
        statusText,
        headers: { 'Content-Type': 'application/json' },
    });
}

function makeOkPngResponse() {
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
    });
}

describe('readImportErrorPayload', () => {
    test('parses JSON error bodies and ignores non-JSON responses', async () => {
        const jsonRes = makeJsonResponse(403, { error: HOST_NOT_WHITELISTED_ERROR, host: 'example.com' });
        expect(await readImportErrorPayload(jsonRes)).toEqual({
            error: HOST_NOT_WHITELISTED_ERROR,
            host: 'example.com',
        });

        const textRes = new Response('Not Found', {
            status: 404,
            headers: { 'Content-Type': 'text/plain' },
        });
        expect(await readImportErrorPayload(textRes)).toBeNull();
    });
});

describe('fetchWithImportHostApproval — frontend approval state machine', () => {
    test('blocks non-admin with a clear error message and never shows approval popup', async () => {
        const confirmPopup = jest.fn();
        const notifyError = jest.fn();
        const performFetch = jest.fn(async () => makeJsonResponse(403, {
            error: HOST_NOT_WHITELISTED_ERROR,
            host: 'cards.example.org',
            protocol: 'https:',
            isRedirect: false,
            canApprove: false,
            envLocked: false,
        }, 'Forbidden'));

        const outcome = await fetchWithImportHostApproval(performFetch, {
            confirmPopup,
            popupResults: POPUP_RESULT,
            notifyError,
            fetchImpl: jest.fn(),
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        expect(outcome.blocked).toBe(true);
        expect(outcome.cancelled).toBe(false);
        expect(confirmPopup).not.toHaveBeenCalled();
        expect(notifyError).toHaveBeenCalledTimes(1);
        expect(notifyError.mock.calls[0][0]).toContain('cards.example.org');
        expect(notifyError.mock.calls[0][0]).toContain('whitelistImportDomains');
    });

    test('admin Allow once retries with approvedHosts without calling permanent save endpoint', async () => {
        const fetchImpl = jest.fn();
        const notifyError = jest.fn();
        const confirmPopup = jest.fn(async () => POPUP_RESULT.CUSTOM1);
        const performFetch = jest.fn(async (approvedHosts) => {
            if (approvedHosts.includes('cards.example.org')) {
                return makeOkPngResponse();
            }
            return makeJsonResponse(403, {
                error: HOST_NOT_WHITELISTED_ERROR,
                host: 'cards.example.org',
                protocol: 'https:',
                isRedirect: false,
                canApprove: true,
                envLocked: false,
            });
        });

        const outcome = await fetchWithImportHostApproval(performFetch, {
            confirmPopup,
            popupResults: POPUP_RESULT,
            notifyError,
            fetchImpl,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' }),
        });

        expect(outcome.response.ok).toBe(true);
        expect(outcome.cancelled).toBe(false);
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(notifyError).not.toHaveBeenCalled();
        expect(performFetch).toHaveBeenCalledTimes(2);
        expect(performFetch.mock.calls[0][0]).toEqual([]);
        expect(performFetch.mock.calls[1][0]).toEqual(['cards.example.org']);

        const [, html, options] = confirmPopup.mock.calls[0];
        expect(html).toContain('cards.example.org');
        expect(html).not.toContain('unencrypted HTTP');
        expect(options.defaultResult).toBe(POPUP_RESULT.CANCELLED);
        expect(options.customButtons).toHaveLength(1);
        expect(options.customButtons[0].result).toBe(POPUP_RESULT.CUSTOM1);
    });

    test('admin Always allow calls /api/users/import-whitelist/add then retries without approvedHosts', async () => {
        const fetchImpl = jest.fn(async () => makeJsonResponse(200, { ok: true, host: 'cards.example.org' }));
        const notifyError = jest.fn();
        const confirmPopup = jest.fn(async () => POPUP_RESULT.AFFIRMATIVE);
        let permanentlySaved = false;
        const performFetch = jest.fn(async () => {
            if (permanentlySaved) {
                return makeOkPngResponse();
            }
            return makeJsonResponse(403, {
                error: HOST_NOT_WHITELISTED_ERROR,
                host: 'cards.example.org',
                protocol: 'http:',
                isRedirect: false,
                canApprove: true,
                envLocked: false,
            });
        });

        fetchImpl.mockImplementationOnce(async (url, init) => {
            expect(url).toBe('/api/users/import-whitelist/add');
            expect(init.method).toBe('POST');
            expect(JSON.parse(init.body)).toEqual({ host: 'cards.example.org' });
            expect(init.headers['X-CSRF-Token']).toBe('tok');
            permanentlySaved = true;
            return makeJsonResponse(200, { ok: true, host: 'cards.example.org' });
        });

        const outcome = await fetchWithImportHostApproval(performFetch, {
            confirmPopup,
            popupResults: POPUP_RESULT,
            notifyError,
            fetchImpl,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' }),
        });

        expect(outcome.response.ok).toBe(true);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(performFetch).toHaveBeenCalledTimes(2);
        expect(performFetch.mock.calls[1][0]).toEqual([]);

        const [, html] = confirmPopup.mock.calls[0];
        expect(html).toContain('HTTP');
    });

    test('surfaces error and stops if permanent whitelist save fails', async () => {
        const fetchImpl = jest.fn(async () => makeJsonResponse(400, { error: 'Unsafe config refused' }));
        const notifyError = jest.fn();
        const confirmPopup = jest.fn(async () => POPUP_RESULT.AFFIRMATIVE);
        const performFetch = jest.fn(async () => makeJsonResponse(403, {
            error: HOST_NOT_WHITELISTED_ERROR,
            host: 'cards.example.org',
            protocol: 'https:',
            isRedirect: false,
            canApprove: true,
            envLocked: false,
        }));

        const outcome = await fetchWithImportHostApproval(performFetch, {
            confirmPopup,
            popupResults: POPUP_RESULT,
            notifyError,
            fetchImpl,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        expect(outcome.approvalError).toBe(true);
        expect(performFetch).toHaveBeenCalledTimes(1);
        expect(notifyError).toHaveBeenCalledTimes(1);
        expect(notifyError.mock.calls[0][0]).toContain('Unsafe config refused');
    });

    test('handles admin cancel silently without error toast', async () => {
        const confirmPopup = jest.fn(async () => POPUP_RESULT.CANCELLED);
        const notifyError = jest.fn();
        const performFetch = jest.fn(async () => makeJsonResponse(403, {
            error: HOST_NOT_WHITELISTED_ERROR,
            host: 'cards.example.org',
            protocol: 'https:',
            isRedirect: false,
            canApprove: true,
            envLocked: false,
        }));

        const outcome = await fetchWithImportHostApproval(performFetch, {
            confirmPopup,
            popupResults: POPUP_RESULT,
            notifyError,
            fetchImpl: jest.fn(),
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        expect(outcome.cancelled).toBe(true);
        expect(notifyError).not.toHaveBeenCalled();
        expect(performFetch).toHaveBeenCalledTimes(1);
    });

    test('supports multi-hop redirect approval and omits Always allow when envLocked', async () => {
        const confirmPopup = jest.fn()
            .mockResolvedValueOnce(POPUP_RESULT.AFFIRMATIVE) // envLocked: okButton is Allow once
            .mockResolvedValueOnce(POPUP_RESULT.AFFIRMATIVE);
        const notifyError = jest.fn();
        const fetchImpl = jest.fn();

        const performFetch = jest.fn(async (approvedHosts) => {
            if (!approvedHosts.includes('origin.example')) {
                return makeJsonResponse(403, {
                    error: HOST_NOT_WHITELISTED_ERROR,
                    host: 'origin.example',
                    protocol: 'https:',
                    isRedirect: false,
                    canApprove: true,
                    envLocked: true,
                    envKey: 'LUKER_WHITELISTIMPORTDOMAINS',
                });
            }
            if (!approvedHosts.includes('cdn.example')) {
                return makeJsonResponse(403, {
                    error: HOST_NOT_WHITELISTED_ERROR,
                    host: 'cdn.example',
                    protocol: 'https:',
                    isRedirect: true,
                    canApprove: true,
                    envLocked: true,
                    envKey: 'LUKER_WHITELISTIMPORTDOMAINS',
                });
            }
            return makeOkPngResponse();
        });

        const outcome = await fetchWithImportHostApproval(performFetch, {
            confirmPopup,
            popupResults: POPUP_RESULT,
            notifyError,
            fetchImpl,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        expect(outcome.response.ok).toBe(true);
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(confirmPopup).toHaveBeenCalledTimes(2);
        expect(confirmPopup.mock.calls[0][2].customButtons).toEqual([]);
        expect(confirmPopup.mock.calls[0][1]).toContain('LUKER_WHITELISTIMPORTDOMAINS');
        expect(confirmPopup.mock.calls[1][1]).toContain('cdn.example');
        expect(confirmPopup.mock.calls[1][1].toLowerCase()).toContain('redirect');
        expect(performFetch.mock.calls[2][0]).toEqual(['origin.example', 'cdn.example']);
    });

    test('escapes HTML characters in host and envKey', async () => {
        const confirmPopup = jest.fn(async () => POPUP_RESULT.CANCELLED);
        const performFetch = jest.fn(async () => makeJsonResponse(403, {
            error: HOST_NOT_WHITELISTED_ERROR,
            host: '<img src=x onerror=alert(1)>',
            protocol: 'https:',
            isRedirect: false,
            canApprove: true,
            envLocked: true,
            envKey: '<script>bad()</script>',
        }));

        await fetchWithImportHostApproval(performFetch, {
            confirmPopup,
            popupResults: POPUP_RESULT,
            notifyError: jest.fn(),
            fetchImpl: jest.fn(),
            getRequestHeaders: () => ({}),
        });

        const html = confirmPopup.mock.calls[0][1];
        expect(html).not.toContain('<img');
        expect(html).not.toContain('<script>');
        expect(html).toContain('&lt;img');
        expect(html).toContain('&lt;script&gt;');
    });
});

describe('fetchWithImportHostApproval — end-to-end against real Luker Express routes and HTTP redirect server', () => {
    let tmpDir;
    let configPath;
    let upstreamServer;
    let upstreamPort;
    let appServer;
    let appPort;
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);

    const BASE_CONFIG = `dataRoot: ./data
listen: false
whitelistMode: true
whitelistImportDomains:
  - files.catbox.moe
`;

    beforeAll(async () => {
        const run = await ensureRun();
        const scope = trackScope(await run.scope({ kind: 'scenario', label: 'import-approval-e2e' }));
        tmpDir = (await scope.directory('luker-import-approval-e2e')).path;
        configPath = path.join(tmpDir, 'config.yaml');
        await fsPromises.writeFile(configPath, BASE_CONFIG, 'utf8');
        setConfigFilePath(configPath);
        reloadConfigCache();
        initPrivateRequestFilter({
            mode: false,
            listen: false,
            privateAddressWhitelist: [],
            requestProxyEnabled: false,
        });

        upstreamServer = http.createServer((req, res) => {
            if (req.url === '/jump') {
                res.writeHead(302, { Location: `http://localhost:${upstreamPort}/final.png` });
                res.end();
                return;
            }
            if (req.url === '/final.png') {
                res.writeHead(200, { 'Content-Type': 'image/png' });
                res.end(pngBytes);
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
        upstreamPort = upstreamServer.address().port;

        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { profile: { handle: 'admin', admin: true }, directories: { assets: tmpDir } };
            next();
        });
        app.use('/api/content', contentManagerRouter);
        app.use('/api/users', usersAdminRouter);
        appServer = http.createServer(app);
        await new Promise((resolve) => appServer.listen(0, '127.0.0.1', resolve));
        appPort = appServer.address().port;
    });

    afterAll(async () => {
        initPrivateRequestFilter({
            mode: 'auto',
            listen: false,
            privateAddressWhitelist: [],
            requestProxyEnabled: false,
        });
        await new Promise((resolve) => upstreamServer?.close(() => resolve()));
        await new Promise((resolve) => appServer?.close(() => resolve()));
    });

    beforeEach(async () => {
        await fsPromises.writeFile(configPath, BASE_CONFIG, 'utf8');
        reloadConfigCache();
    });

    afterEach(() => {
        reloadConfigCache();
    });

    test('completes redirect import via mixed Allow once + Always allow against real server', async () => {
        const baseUrl = `http://127.0.0.1:${appPort}`;
        const confirmPopup = jest.fn()
            .mockResolvedValueOnce(POPUP_RESULT.CUSTOM1)      // 127.0.0.1: Allow once
            .mockResolvedValueOnce(POPUP_RESULT.AFFIRMATIVE); // localhost: Always allow

        const outcome = await fetchWithImportHostApproval(
            (approvedHosts) => fetch(`${baseUrl}/api/content/importURL`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    url: `http://127.0.0.1:${upstreamPort}/jump`,
                    ...(approvedHosts.length > 0 ? { approvedHosts } : {}),
                }),
            }),
            {
                confirmPopup,
                popupResults: POPUP_RESULT,
                notifyError: jest.fn(),
                fetchImpl: (url, init) => fetch(url.startsWith('/') ? `${baseUrl}${url}` : url, init),
                getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            },
        );

        expect(outcome.response.status).toBe(200);
        expect(Buffer.from(await outcome.response.arrayBuffer())).toEqual(pngBytes);
        expect(confirmPopup).toHaveBeenCalledTimes(2);

        const onDisk = await fsPromises.readFile(configPath, 'utf8');
        expect(onDisk).not.toContain('127.0.0.1');
        expect(onDisk).toContain('localhost');
    });
});
