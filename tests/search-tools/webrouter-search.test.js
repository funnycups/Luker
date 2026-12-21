import { describe, test, expect } from '@jest/globals';
import os from 'node:os';
import {
    WEBROUTER_ERRORS,
    WEBROUTER_HOSTS,
    WEBROUTER_PACKAGE,
    runWebRouterSearch,
    webRouterArgs,
    webRouterEnv,
} from '../../src/endpoints/search-webrouter.js';
import { normalizeWebRouterResults } from '../../src/endpoints/search.js';
import { SEARCH_PROVIDERS } from '../../public/scripts/extensions/search-tools/providers.js';

const OUTPUT = JSON.stringify({
    results: [
        { title: 'Capybara', url: 'https://example.com/a', description: 'Large rodent' },
        { title: 'Relative', url: '/relative', description: 'dropped' },
        { title: '', url: 'http://example.org/b', content: 'body text' },
        { title: 'Script', url: 'javascript:alert(1)' },
    ],
});

const noProxy = async () => null;

function fakeExec(result, calls = []) {
    return (file, args, options, callback) => {
        calls.push({ file, args, options });
        queueMicrotask(() => callback(result.error ?? null, result.stdout ?? ''));
    };
}

describe('webrouter provider', () => {
    test('is keyless, text-only and not the default', () => {
        const provider = SEARCH_PROVIDERS.find(p => p.id === 'webrouter');
        expect(provider).toMatchObject({ secretKey: null, supportsImageSearch: false, fields: [] });
        expect(SEARCH_PROVIDERS[0].id).toBe('ddg');
    });

    test('passes only allowlisted environment variables, so no API key reaches the child', () => {
        const env = webRouterEnv({ PATH: '/bin', HOME: '/h', HTTPS_PROXY: 'http://p:1', NIMBLE_API_KEY: 'k', TAVILY_API_KEY: 'k', OPENAI_API_KEY: 'k' }, 'darwin');
        expect(env).toEqual({ PATH: '/bin', HOME: '/h', HTTPS_PROXY: 'http://p:1' });
    });

    test('matches Windows variable names case-insensitively, exact name first', () => {
        const env = webRouterEnv({ Path: 'C:\\old', PATH: 'C:\\new', SystemRoot: 'C:\\Windows', Https_Proxy: 'http://p:1', Nimble_Api_Key: 'k' }, 'win32');
        expect(env).toEqual({ PATH: 'C:\\new', SYSTEMROOT: 'C:\\Windows', HTTPS_PROXY: 'http://p:1' });
    });

    test('runs uvx from the temp dir with fixed arguments and the query after --', async () => {
        const calls = [];
        await runWebRouterSearch({ query: '--help; rm -rf /', maxResults: 5, proxyEnv: noProxy, execFile: fakeExec({ stdout: OUTPUT }, calls), env: { PATH: '/bin', NIMBLE_API_KEY: 'k' } });
        expect(calls[0].file).toBe('uvx');
        expect(calls[0].args).toEqual(webRouterArgs('--help; rm -rf /', 5));
        expect(calls[0].args.slice(-2)).toEqual(['--', '--help; rm -rf /']);
        expect(calls[0].args).toContain(WEBROUTER_PACKAGE);
        expect(calls[0].args).toContain('--no-data-apis');
        expect(calls[0].options.cwd).toBe(os.tmpdir());
        expect(calls[0].options.env).toEqual({ PATH: '/bin' });
        expect(calls[0].options.shell).toBeUndefined();
    });

    test('keeps only http(s) results and fills a missing title from the URL', async () => {
        const rows = await runWebRouterSearch({ query: 'capybara', maxResults: 5, proxyEnv: noProxy, execFile: fakeExec({ stdout: OUTPUT }), env: {} });
        expect(normalizeWebRouterResults(rows, 5)).toEqual([
            { title: 'Capybara', url: 'https://example.com/a', snippet: 'Large rodent' },
            { title: 'http://example.org/b', url: 'http://example.org/b', snippet: 'body text' },
        ]);
    });

    test('passes the resolved system proxy to the child while API keys stay out', async () => {
        const calls = [];
        const proxyEnv = async () => ({ PATH: '/bin', NIMBLE_API_KEY: 'k', HTTPS_PROXY: 'http://proxy:3128', https_proxy: 'http://proxy:3128', NO_PROXY: '' });
        await runWebRouterSearch({ query: 'q', maxResults: 3, proxyEnv, execFile: fakeExec({ stdout: OUTPUT }, calls), env: { PATH: '/bin' }, platform: 'darwin' });
        expect(calls[0].options.env).toEqual({ PATH: '/bin', HTTPS_PROXY: 'http://proxy:3128', https_proxy: 'http://proxy:3128', NO_PROXY: '' });
    });

    test('returns fixed error messages that never include stderr or the query', async () => {
        const query = 'my private query';
        const cases = [
            [{ error: Object.assign(new Error('spawn uvx ENOENT'), { code: 'ENOENT' }) }, WEBROUTER_ERRORS.missingUv],
            [{ error: Object.assign(new Error(`timed out: ${query}`), { killed: true, signal: 'SIGTERM' }) }, WEBROUTER_ERRORS.timeout],
            [{ error: Object.assign(new Error(`stderr: ${query}`), { code: 1 }) }, WEBROUTER_ERRORS.failed],
            [{ stdout: `not json ${query}` }, WEBROUTER_ERRORS.invalidOutput],
        ];
        for (const [result, message] of cases) {
            const error = await runWebRouterSearch({ query, maxResults: 3, proxyEnv: noProxy, execFile: fakeExec(result), env: {} }).catch(e => e);
            expect(error.message).toBe(message);
            expect(error.message).not.toContain(query);
        }
    });

    test('resolves the proxy for every host WebRouter reaches', async () => {
        const asked = [];
        const proxyEnv = async (url) => { asked.push(url); return null; };
        await runWebRouterSearch({ query: 'q', maxResults: 3, proxyEnv, execFile: fakeExec({ stdout: OUTPUT }), env: {} });
        expect(asked.sort()).toEqual([...WEBROUTER_HOSTS].sort());
        expect(WEBROUTER_HOSTS).toContain('https://pypi.org/');
        expect(WEBROUTER_HOSTS).toContain('https://releases.astral.sh/');
        expect(WEBROUTER_HOSTS).toContain('https://sdk.nimbleway.com/');
    });

    test('refuses to run when the proxy rules send its hosts different ways', async () => {
        const calls = [];
        const proxyEnv = async (url) => (url.includes('pypi') ? { HTTPS_PROXY: 'http://proxy:3128' } : null);
        const error = await runWebRouterSearch({ query: 'q', maxResults: 3, proxyEnv, execFile: fakeExec({ stdout: OUTPUT }, calls), env: {} }).catch(e => e);
        expect(error.message).toBe(WEBROUTER_ERRORS.proxyRules);
        expect(calls).toHaveLength(0);
    });

    test('a proxy lookup error becomes a fixed message without the proxy URL', async () => {
        const proxyEnv = async () => { throw new Error('Invalid proxy URL: http://user:secret@proxy:3128'); };
        const error = await runWebRouterSearch({ query: 'q', maxResults: 3, proxyEnv, execFile: fakeExec({ stdout: OUTPUT }), env: {} }).catch(e => e);
        expect(error.message).toBe(WEBROUTER_ERRORS.proxy);
        expect(error.message).not.toContain('secret');
    });

    test('a launch that throws before starting becomes a fixed message', async () => {
        const execFile = () => { throw new Error('spawn EINVAL my private query'); };
        const error = await runWebRouterSearch({ query: 'my private query', maxResults: 3, proxyEnv: noProxy, execFile, env: {} }).catch(e => e);
        expect(error.message).toBe(WEBROUTER_ERRORS.failed);
    });
});
