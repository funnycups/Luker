// SPDX-License-Identifier: AGPL-3.0-or-later
import http from 'node:http';
import https from 'node:https';
import { describe, test, expect, jest, afterEach, beforeEach } from '@jest/globals';
import { ProxyAgent } from 'proxy-agent';
import initRequestProxy, {
    buildProxyEnvForUrl,
    buildProxyEnvFromUrl,
    captureRequestProxyState,
    createRequestProxyAgent,
    createProxyBoundFetch,
    getGlobalProxyInfo,
    parseChromiumProxyDirective,
    parseProxyBypassList,
    resolveConcreteProxyForUrl,
    resolveProxyForUrl,
    restoreRequestProxyState,
    setSystemProxyResolver,
    shouldBypassProxy,
} from '../src/request-proxy.js';
import { createGitHttpClient } from '../src/git/http-client.js';

describe('createRequestProxyAgent', () => {
    test('returns undefined for empty or whitespace-only URLs', () => {
        expect(createRequestProxyAgent('')).toBeUndefined();
        expect(createRequestProxyAgent('   ')).toBeUndefined();
        expect(createRequestProxyAgent(undefined)).toBeUndefined();
    });

    test('rejects malformed URLs', () => {
        expect(() => createRequestProxyAgent('not a url')).toThrow(/Invalid proxy URL/);
    });

    test('rejects unsupported proxy protocols', () => {
        expect(() => createRequestProxyAgent('ftp://127.0.0.1:21')).toThrow(/Unsupported proxy protocol/);
    });

    test('creates a ProxyAgent and reuses it for the same URL', () => {
        const url = 'http://127.0.0.1:18080';
        const first = createRequestProxyAgent(url);
        const second = createRequestProxyAgent(url);

        expect(first).toBeInstanceOf(ProxyAgent);
        expect(second).toBe(first);
    });
});

describe('createProxyBoundFetch', () => {
    test('returns the original fetch when no agent is configured', () => {
        const fetchImpl = jest.fn();
        expect(createProxyBoundFetch(fetchImpl, undefined)).toBe(fetchImpl);
    });

    test('passes the configured agent on every request', async () => {
        const fetchImpl = jest.fn(async () => ({ ok: true }));
        const agent = createRequestProxyAgent('http://127.0.0.1:18081');
        const boundFetch = createProxyBoundFetch(fetchImpl, agent);

        await boundFetch('https://example.com/v1/models', { method: 'GET', headers: { authorization: 'Bearer test' } });

        expect(fetchImpl).toHaveBeenCalledWith('https://example.com/v1/models', {
            method: 'GET',
            headers: { authorization: 'Bearer test' },
            agent,
        });
    });
});

describe('parseChromiumProxyDirective', () => {
    test('parses DIRECT, PROXY, HTTP, HTTPS, SOCKS4, SOCKS5, and semicolon fallbacks', () => {
        expect(parseChromiumProxyDirective('DIRECT')).toBe('');
        expect(parseChromiumProxyDirective('DIRECT; PROXY 127.0.0.1:7890')).toBe('');
        expect(parseChromiumProxyDirective('PROXY 127.0.0.1:7890')).toBe('http://127.0.0.1:7890');
        expect(parseChromiumProxyDirective('PROXY [::1]:7890; DIRECT')).toBe('http://[::1]:7890');
        expect(parseChromiumProxyDirective('HTTP 10.0.0.2:8080')).toBe('http://10.0.0.2:8080');
        expect(parseChromiumProxyDirective('HTTPS proxy.example.com:8443; DIRECT')).toBe('https://proxy.example.com:8443');
        expect(parseChromiumProxyDirective('SOCKS 127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080');
        expect(parseChromiumProxyDirective('SOCKS5 127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080');
        expect(parseChromiumProxyDirective('SOCKS4 127.0.0.1:1080')).toBe('socks4://127.0.0.1:1080');
        expect(parseChromiumProxyDirective('QUIC edge.example.com:443; PROXY 127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
        expect(parseChromiumProxyDirective('')).toBe('');
    });
});

describe('parseProxyBypassList & shouldBypassProxy', () => {
    test('splits comma, semicolon, pipe, and whitespace delimited bypass lists', () => {
        expect(parseProxyBypassList('localhost, 127.0.0.1;*.local|10.0.0.0/8')).toEqual([
            'localhost',
            '127.0.0.1',
            '*.local',
            '10.0.0.0/8',
        ]);
        expect(parseProxyBypassList(['localhost', ' .corp.internal '])).toEqual(['localhost', '.corp.internal']);
    });

    test('matches exact hosts, suffixes, globs, ports, CIDRs, <local>, and loopback safety', () => {
        const rules = ['example.com', '.corp.internal', '*.local', '192.168.*', '10.0.0.0/8', 'api.test:8443', '<local>'];
        expect(shouldBypassProxy('https://example.com/a', rules)).toBe(true);
        expect(shouldBypassProxy('https://sub.corp.internal/a', rules)).toBe(true);
        expect(shouldBypassProxy('https://corp.internal/a', rules)).toBe(true);
        expect(shouldBypassProxy('https://notcorp.internal/a', rules)).toBe(false);
        expect(shouldBypassProxy('http://printer.local/status', rules)).toBe(true);
        expect(shouldBypassProxy('http://192.168.1.50:8080/', rules)).toBe(true);
        expect(shouldBypassProxy('http://10.20.30.40/', rules)).toBe(true);
        expect(shouldBypassProxy('https://api.test:8443/v1', rules)).toBe(true);
        expect(shouldBypassProxy('https://api.test:9443/v1', rules)).toBe(false);
        expect(shouldBypassProxy('http://intranet/docs', rules)).toBe(true);
        expect(shouldBypassProxy('https://github.com/org/repo', rules)).toBe(false);

        expect(shouldBypassProxy('http://127.0.0.1:8000/api', [], { bypassLoopback: true })).toBe(true);
        expect(shouldBypassProxy('http://localhost:8000/api', [], { bypassLoopback: true })).toBe(true);
        expect(shouldBypassProxy('http://[::1]:8000/api', [], { bypassLoopback: true })).toBe(true);
        expect(shouldBypassProxy('https://github.com/org/repo', [], { bypassLoopback: true })).toBe(false);
    });
});

describe('initRequestProxy system proxy integration', () => {
    let originalHttpAgent;
    let originalHttpsAgent;
    let originalAllProxy;
    let originalNoProxy;

    function restoreEnv(key, value) {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }

    beforeEach(() => {
        originalHttpAgent = http.globalAgent;
        originalHttpsAgent = https.globalAgent;
        originalAllProxy = process.env.all_proxy;
        originalNoProxy = process.env.no_proxy;
        setSystemProxyResolver(null);
    });

    afterEach(() => {
        const activeHttpAgent = http.globalAgent;
        const activeHttpsAgent = https.globalAgent;
        try { activeHttpAgent?.destroy?.(); } catch { /* ignore */ }
        if (activeHttpsAgent !== activeHttpAgent) {
            try { activeHttpsAgent?.destroy?.(); } catch { /* ignore */ }
        }
        http.globalAgent = originalHttpAgent;
        https.globalAgent = originalHttpsAgent;
        restoreEnv('all_proxy', originalAllProxy);
        restoreEnv('no_proxy', originalNoProxy);
        setSystemProxyResolver(null);
        initRequestProxy({ enabled: false, url: '', bypass: [], enableKeepAlive: false, privateRequestFilterEnabled: false });
    });

    test('uses host-provided systemProxyUrl when explicit requestProxy is disabled and bypasses loopback', async () => {
        initRequestProxy({
            enabled: false,
            url: '',
            bypass: [],
            systemProxyUrl: 'http://127.0.0.1:7890',
            systemProxyBypass: ['*.internal'],
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
        });

        expect(getGlobalProxyInfo()).toEqual({ enabled: true, url: 'http://127.0.0.1:7890' });
        expect(await resolveProxyForUrl('https://github.com/org/repo')).toBe('http://127.0.0.1:7890');
        expect(await resolveProxyForUrl('https://svc.internal/api')).toBe('');
        expect(await resolveProxyForUrl('http://127.0.0.1:8000/api')).toBe('');
        expect(await resolveProxyForUrl('http://localhost:8000/api')).toBe('');
    });

    test('explicit requestProxy takes precedence over systemProxyUrl and dynamic system resolver', async () => {
        const resolver = jest.fn(async () => 'http://127.0.0.1:9999');
        setSystemProxyResolver(resolver);

        initRequestProxy({
            enabled: true,
            url: 'http://127.0.0.1:3128',
            bypass: ['direct.example'],
            systemProxyUrl: 'http://127.0.0.1:7890',
            systemProxyBypass: [],
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
        });

        expect(getGlobalProxyInfo()).toEqual({ enabled: true, url: 'http://127.0.0.1:3128' });
        expect(await resolveProxyForUrl('https://github.com/org/repo')).toBe('http://127.0.0.1:3128');
        expect(await resolveProxyForUrl('https://direct.example/ok')).toBe('');
        expect(resolver).not.toHaveBeenCalled();
    });

    test('routes gitHttpClient requests through systemProxyUrl and dynamic system proxy resolver', async () => {
        const seen = [];
        const mockProxy = http.createServer((req, res) => {
            seen.push({ method: req.method, url: req.url });
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('proxied-git-ok');
        });
        await new Promise((resolve) => mockProxy.listen(0, '127.0.0.1', resolve));
        const proxyUrl = `http://127.0.0.1:${mockProxy.address().port}`;

        try {
            // 1. Static systemProxyUrl (Android / iOS / HarmonyOS path)
            initRequestProxy({
                enabled: false,
                url: '',
                bypass: [],
                systemProxyUrl: proxyUrl,
                systemProxyBypass: [],
                enableKeepAlive: false,
                privateRequestFilterEnabled: false,
            });

            const gitHttp = createGitHttpClient({ maxRetries: 0 });
            const res1 = await gitHttp.request({
                url: 'http://remote.example/org/repo.git/info/refs?service=git-upload-pack',
                method: 'GET',
                headers: {},
            });
            const chunks1 = [];
            for await (const chunk of res1.body) {
                chunks1.push(Buffer.from(chunk));
            }
            expect(res1.statusCode).toBe(200);
            expect(Buffer.concat(chunks1).toString('utf8')).toBe('proxied-git-ok');
            expect(seen).toHaveLength(1);
            expect(seen[0].url).toBe('http://remote.example/org/repo.git/info/refs?service=git-upload-pack');

            // 2. Dynamic system proxy resolver (Electron desktop path)
            http.globalAgent = originalHttpAgent;
            https.globalAgent = originalHttpsAgent;
            setSystemProxyResolver(async (targetUrl) => (
                targetUrl.includes('remote.example') ? `PROXY 127.0.0.1:${mockProxy.address().port}; DIRECT` : 'DIRECT'
            ));
            initRequestProxy({
                enabled: false,
                url: '',
                bypass: [],
                enableKeepAlive: false,
                privateRequestFilterEnabled: false,
            });

            const res2 = await gitHttp.request({
                url: 'http://remote.example/org/repo2.git/info/refs?service=git-upload-pack',
                method: 'GET',
                headers: {},
            });
            const chunks2 = [];
            for await (const chunk of res2.body) {
                chunks2.push(Buffer.from(chunk));
            }
            expect(res2.statusCode).toBe(200);
            expect(Buffer.concat(chunks2).toString('utf8')).toBe('proxied-git-ok');
            expect(seen).toHaveLength(2);
        } finally {
            await new Promise((resolve) => mockProxy.close(resolve));
        }
    });

    test('uses osSystemProxyResolver only below explicit requestProxy, host resolver, and systemProxyUrl', async () => {
        const osResolver = jest.fn(async () => 'http://127.0.0.1:7895');

        initRequestProxy({
            enabled: false,
            url: '',
            bypass: [],
            osSystemProxyResolver: osResolver,
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
            quiet: true,
        });
        expect(await resolveProxyForUrl('https://github.com/org/repo')).toBe('http://127.0.0.1:7895');
        expect(await resolveProxyForUrl('http://127.0.0.1:8000/api')).toBe('');
        expect(osResolver).toHaveBeenCalledTimes(1);

        // Static host systemProxyUrl takes precedence over native osSystemProxyResolver.
        http.globalAgent = originalHttpAgent;
        https.globalAgent = originalHttpsAgent;
        initRequestProxy({
            enabled: false,
            url: '',
            bypass: [],
            systemProxyUrl: 'http://127.0.0.1:7890',
            osSystemProxyResolver: osResolver,
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
            quiet: true,
        });
        expect(await resolveProxyForUrl('https://github.com/org/repo')).toBe('http://127.0.0.1:7890');
        expect(osResolver).toHaveBeenCalledTimes(1);
    });

    test('evaluates PAC scripts into concrete proxy env for child processes and avoids PAC self-recursion', async () => {
        const pacServer = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/x-ns-proxy-autoconfig' });
            res.end(`function FindProxyForURL(url, host) {
                if (host === 'direct.example') return 'DIRECT';
                return 'PROXY 127.0.0.1:17890; DIRECT';
            }`);
        });
        await new Promise((resolve) => pacServer.listen(0, '127.0.0.1', resolve));
        const pacUrl = `http://127.0.0.1:${pacServer.address().port}/proxy.pac`;

        try {
            initRequestProxy({
                enabled: false,
                url: '',
                bypass: [],
                osSystemProxyResolver: async () => `pac+${pacUrl}`,
                enableKeepAlive: false,
                privateRequestFilterEnabled: false,
                quiet: true,
            });

            expect(await resolveProxyForUrl('https://github.com/org/repo')).toBe(`pac+${pacUrl}`);
            expect(await resolveConcreteProxyForUrl('https://github.com/org/repo')).toBe('http://127.0.0.1:17890');
            expect(await resolveConcreteProxyForUrl('https://direct.example/ok')).toBe('');

            const envForGitHub = await buildProxyEnvForUrl('https://github.com/org/repo');
            expect(envForGitHub).toMatchObject({
                HTTP_PROXY: 'http://127.0.0.1:17890',
                HTTPS_PROXY: 'http://127.0.0.1:17890',
                ALL_PROXY: 'http://127.0.0.1:17890',
            });
            expect(await buildProxyEnvForUrl('https://direct.example/ok')).toBeNull();

            // Self-request guard for non-loopback PAC URLs in explicit proxy mode.
            http.globalAgent = originalHttpAgent;
            https.globalAgent = originalHttpsAgent;
            initRequestProxy({
                enabled: true,
                url: 'pac+http://pac.corp.example/rules.pac',
                bypass: [],
                enableKeepAlive: false,
                privateRequestFilterEnabled: false,
                quiet: true,
            });
            expect(await resolveProxyForUrl('http://pac.corp.example/rules.pac')).toBe('');
            expect(await resolveProxyForUrl('https://github.com/org/repo')).toBe('pac+http://pac.corp.example/rules.pac');
        } finally {
            await new Promise((resolve) => pacServer.close(resolve));
        }
    });

    test('captureRequestProxyState and restoreRequestProxyState leave global state untouched', async () => {
        const snapshot = captureRequestProxyState();
        initRequestProxy({
            enabled: true,
            url: 'http://127.0.0.1:18888',
            bypass: [],
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
            quiet: true,
        });
        expect(await resolveProxyForUrl('https://github.com/org/repo')).toBe('http://127.0.0.1:18888');

        restoreRequestProxyState(snapshot);
        expect(http.globalAgent).toBe(snapshot.httpAgent);
        expect(https.globalAgent).toBe(snapshot.httpsAgent);
        expect(await resolveProxyForUrl('https://github.com/org/repo')).toBe('');
    });

    test('buildProxyEnvFromUrl strips ambient guarded git/editor keys so simple-git accepts the proxy env', () => {
        const env = buildProxyEnvFromUrl('http://127.0.0.1:7890', {
            PATH: '/usr/bin',
            GIT_EDITOR: 'true',
            GIT_SSH_COMMAND: 'ssh -i /tmp/key',
            EDITOR: 'vim',
            VISUAL: 'code',
            PAGER: 'less',
            SSH_ASKPASS: '/usr/bin/askpass',
            HOME: '/tmp/home',
        });

        expect(env).toMatchObject({
            PATH: '/usr/bin',
            HOME: '/tmp/home',
            HTTP_PROXY: 'http://127.0.0.1:7890',
            HTTPS_PROXY: 'http://127.0.0.1:7890',
            ALL_PROXY: 'http://127.0.0.1:7890',
        });
        expect(env).not.toHaveProperty('GIT_EDITOR');
        expect(env).not.toHaveProperty('GIT_SSH_COMMAND');
        expect(env).not.toHaveProperty('EDITOR');
        expect(env).not.toHaveProperty('VISUAL');
        expect(env).not.toHaveProperty('PAGER');
        expect(env).not.toHaveProperty('SSH_ASKPASS');
    });
});
