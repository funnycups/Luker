import { describe, test, expect, jest, beforeAll, afterAll, beforeEach } from '@jest/globals';

// secrets.js reads this config value at module load. The env var override takes
// precedence over config.yaml, so the search router imports without a config file.
process.env.SILLYTAVERN_ALLOWKEYSEXPOSURE = 'false';

const fetchMock = jest.fn();
jest.unstable_mockModule('../src/net/fetch.js', () => ({
    default: fetchMock,
}));

/** @type {import('express').Router} */
let router;
/** @type {import('../src/private-request-filter.js').getUntrustedRequestAgent} */
let getUntrustedRequestAgent;
/** @type {import('node:http').Server} */
let server;
let baseUrl;

beforeAll(async () => {
    ({ router } = await import('../src/endpoints/search.js'));
    ({ getUntrustedRequestAgent } = await import('../src/private-request-filter.js'));
    const express = (await import('express')).default;
    const app = express();
    app.use(express.json());
    app.use('/api/search', router);
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => {
    server.closeAllConnections?.();
    return new Promise(resolve => server.close(resolve));
});

beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response('<html>ok</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
    }));
});

function visit(url) {
    return fetch(`${baseUrl}/api/search/visit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
    });
}

describe('POST /api/search/visit URL validation', () => {
    const rejectedUrls = [
        ['missing url', undefined],
        ['empty url', ''],
        ['relative url', '/etc/passwd'],
        ['ftp protocol', 'ftp://example.com/'],
        ['file protocol', 'file:///etc/passwd'],
        ['embedded username and password', 'http://user:pass@example.com/'],
        ['embedded username only', 'https://token@example.com/'],
        ['embedded password only', 'https://:secret@example.com/'],
    ];

    for (const [label, url] of rejectedUrls) {
        test(`rejects ${label} with 400 before any request is made`, async () => {
            const response = await visit(url);
            expect(response.status).toBe(400);
            expect(fetchMock).not.toHaveBeenCalled();
        });
    }

    const allowedUrls = [
        ['public http url', 'http://example.com/'],
        ['public https url', 'https://example.com/some/page?query=1'],
        ['non-standard port url', 'http://example.com:8080/docs'],
        ['literal public IPv4 url', 'http://93.184.216.34/'],
        ['literal public IPv6 url', 'http://[2001:4860:4860::8888]/'],
    ];

    for (const [label, url] of allowedUrls) {
        test(`passes ${label} to fetch through the untrusted request agent`, async () => {
            const response = await visit(url);
            expect(response.status).toBe(200);
            expect(await response.text()).toBe('<html>ok</html>');
            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({
                agent: getUntrustedRequestAgent(),
            }));
            expect(getUntrustedRequestAgent()).toBeDefined();
        });
    }

    test('sets direct-fallback headers when Jina Reader fails and falls back to direct HTML fetch', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response('upstream overloaded\nretry later', {
                status: 503,
                statusText: 'Service Unavailable',
                headers: { 'content-type': 'text/plain' },
            }))
            .mockResolvedValueOnce(new Response('<html><body><p>Direct content</p></body></html>', {
                status: 200,
                headers: { 'content-type': 'text/html' },
            }));

        const response = await fetch(`${baseUrl}/api/search/visit`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: 'https://example.com/article', html: true, reader: 'jina' }),
        });

        expect(response.status).toBe(200);
        expect(response.headers.get('x-luker-visit-mode')).toBe('direct-fallback');
        expect(response.headers.get('x-luker-visit-reader-warning')).toContain('503');
        expect(await response.text()).toBe('<html><body><p>Direct content</p></body></html>');
    });

    test('passes an AbortSignal to fetch and returns 502 without truncation when upstream declares a body beyond the 64 MiB safety limit', async () => {
        let destroyed = false;
        fetchMock.mockResolvedValueOnce({
            ok: true,
            headers: new Map([
                ['content-type', 'text/html; charset=utf-8'],
                ['content-length', String(80 * 1024 * 1024)],
            ]),
            body: {
                destroy() { destroyed = true; },
                on() {},
                off() {},
                pause() {},
            },
        });

        const response = await visit('https://example.com/giant-page');
        expect(response.status).toBe(502);
        expect(await response.text()).toMatch(/exceeded/i);
        expect(destroyed).toBe(true);
        expect(fetchMock).toHaveBeenCalledWith('https://example.com/giant-page', expect.objectContaining({
            signal: expect.any(AbortSignal),
        }));
    });
});
