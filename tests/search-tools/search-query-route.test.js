import { describe, test, expect, jest, beforeAll } from '@jest/globals';

process.env.SILLYTAVERN_ALLOWKEYSEXPOSURE = 'false';

const fetchMock = jest.fn();
jest.unstable_mockModule('../../src/net/fetch.js', () => ({
    default: fetchMock,
}));

let router;
let baseUrl;
let server;

beforeAll(async () => {
    ({ router } = await import('../../src/endpoints/search.js'));
    const express = (await import('express')).default;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { directories: { root: '/nonexistent' } }; next(); });
    app.use('/api/search', router);
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => {
    server.closeAllConnections?.();
    return new Promise(resolve => server.close(resolve));
});

function query(body) {
    return fetch(`${baseUrl}/api/search/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

describe('POST /api/search/query validation', () => {
    test('rejects an unknown provider with 400', async () => {
        const res = await query({ provider: 'nope', query: 'x' });
        expect(res.status).toBe(400);
    });

    test('rejects an empty query with 400', async () => {
        const res = await query({ provider: 'ddg', query: '   ' });
        expect(res.status).toBe(400);
    });

    test('requires an API key for tavily with 400', async () => {
        const res = await query({ provider: 'tavily', query: 'x' });
        expect(res.status).toBe(400);
    });

    test('requires an API key for deepseek with 400', async () => {
        const res = await query({ provider: 'deepseek', query: 'x' });
        expect(res.status).toBe(400);
    });
});

describe('POST /api/search/query with DuckDuckGo', () => {
    test('returns the exact target of every result link', async () => {
        const targets = [
            'https://stackoverflow.com/questions/tagged/c%23',
            'https://example.com/search?q=R%26D&page=2',
            'https://example.com/sale?off=50%25',
            'https://example.com/login?next=https%3A%2F%2Fshop.example%2F%3Fa%3D1%26b%3D2',
            'https://example.com/a+b?q=c+d',
            'https://example.com/plain',
        ];
        const links = [
            ...targets.map(target => `//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}&amp;rut=abc`),
            'https://example.com/direct?q=R%26D',
        ];
        fetchMock.mockResolvedValueOnce(new Response(links.map((href, i) => `
            <div class="result results_links_deep web-result">
                <h2><a class="result__a" href="${href}">Title ${i}</a></h2>
                <a class="result__snippet" href="${href}">Snippet</a>
            </div>`).join(''), { headers: { 'content-type': 'text/html' } }));

        const res = await query({ provider: 'ddg', query: 'x' });
        expect(res.status).toBe(200);
        expect((await res.json()).results.map(result => result.url)).toEqual([...targets, 'https://example.com/direct?q=R%26D']);
    });
});

describe('SEARCH_PROVIDER_IDS', () => {
    test('contains the registered providers', async () => {
        const { SEARCH_PROVIDER_IDS } = await import('../../src/endpoints/search.js');
        expect([...SEARCH_PROVIDER_IDS].sort()).toEqual(
            ['brave', 'ddg', 'deepseek', 'exa', 'searxng', 'serpapi', 'serper', 'tavily', 'zai'],
        );
    });
});

describe('upstream raw wrappers still validate', () => {
    for (const path of ['tavily', 'serper', 'serpapi', 'zai']) {
        test(`POST /api/search/${path} without a key returns 400`, async () => {
            const res = await fetch(`${baseUrl}/api/search/${path}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query: 'x' }),
            });
            expect(res.status).toBe(400);
        });
    }
});

describe('POST /api/search/searxng upstream contract', () => {
    test('missing baseUrl returns 400', async () => {
        const res = await fetch(`${baseUrl}/api/search/searxng`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: 'x' }),
        });
        expect(res.status).toBe(400);
    });
});
