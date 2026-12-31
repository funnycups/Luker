// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, test, expect, jest, afterAll, afterEach, beforeAll, beforeEach } from '@jest/globals';
import { ProxyAgent } from 'proxy-agent';
import { createDispatchContext } from '../src/luker-dispatch/context.js';
import initRequestProxy, {
    buildProxyEnvForUrl,
    buildProxyEnvFromUrl,
    captureRequestProxyState,
    createRequestProxyAgent,
    createProxyBoundFetch,
    evaluateProxyUrlForTarget,
    getGlobalProxyInfo,
    isLoopbackHost,
    parseChromiumProxyDirective,
    parseProxyBypassList,
    resolveConcreteProxyForUrl,
    resolveProxyForUrl,
    restoreRequestProxyState,
    setSystemProxyResolver,
    shouldBypassProxy,
    validateRequestProxyUrl,
    validateSupportedProxyUrl,
} from '../src/request-proxy.js';
import initPrivateRequestFilter from '../src/private-request-filter.js';
import { createGitHttpClient } from '../src/git/http-client.js';
import { redactError, redactText, sanitizeUrl } from '../src/util/redact.js';
import { startRecordingProxy } from './e2e/_lib/recording-proxy.js';

describe('createRequestProxyAgent', () => {
    test('returns undefined for empty or whitespace-only URLs', () => {
        expect(createRequestProxyAgent('')).toBeUndefined();
        expect(createRequestProxyAgent('   ')).toBeUndefined();
        expect(createRequestProxyAgent(undefined)).toBeUndefined();
    });

    test('rejects malformed URLs', () => {
        expect(() => createRequestProxyAgent('not a url')).toThrow(/Invalid proxy URL/);
    });

    test('rejects unsupported proxy protocols and all pac+* schemes for per-request proxies', () => {
        expect(() => createRequestProxyAgent('ftp://127.0.0.1:21')).toThrow(/Unsupported proxy protocol/);

        const pacUrls = [
            `pac+data:application/x-ns-proxy-autoconfig,${encodeURIComponent('function FindProxyForURL() { return "DIRECT"; }')}`,
            'pac+file:///etc/passwd',
            'pac+http://127.0.0.1:8080/proxy.pac',
            'pac+https://proxy.example/proxy.pac',
            'pac+ftp://proxy.example/proxy.pac',
            'PAC+HTTP://user:secret-pass@127.0.0.1:8080/proxy.pac',
        ];
        for (const pacUrl of pacUrls) {
            expect(validateRequestProxyUrl(pacUrl)).toBe('');
            let caught;
            try {
                createRequestProxyAgent(pacUrl);
            } catch (err) {
                caught = err;
            }
            expect(caught).toBeInstanceOf(Error);
            expect(caught.status).toBe(400);
            expect(caught.message).toMatch(/Unsupported proxy protocol/);
            expect(caught.message).not.toContain('secret-pass');
            expect(caught.message).not.toContain('FindProxyForURL');
        }

        for (const concreteUrl of [
            'http://127.0.0.1:18080',
            'https://proxy.example:8443',
            'socks://127.0.0.1:1080',
            'socks4://127.0.0.1:1080',
            'socks4a://127.0.0.1:1080',
            'socks5://127.0.0.1:1080',
            'socks5h://127.0.0.1:1080',
        ]) {
            expect(validateRequestProxyUrl(concreteUrl)).toBe(concreteUrl);
        }
    });

    test('creates a ProxyAgent and reuses it for the same URL without destroying live agents', () => {
        const url = 'http://127.0.0.1:18080';
        const first = createRequestProxyAgent(url);
        const second = createRequestProxyAgent(url);
        const destroySpy = jest.spyOn(first, 'destroy');

        expect(first).toBeInstanceOf(ProxyAgent);
        expect(second).toBe(first);

        const distinct = createRequestProxyAgent('http://127.0.0.1:18089');
        expect(distinct).toBeInstanceOf(ProxyAgent);
        expect(distinct).not.toBe(first);
        expect(createRequestProxyAgent(url)).toBe(first);
        expect(destroySpy).not.toHaveBeenCalled();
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
        expect(parseChromiumProxyDirective('SOCKS 127.0.0.1:1080')).toBe('socks5h://127.0.0.1:1080');
        expect(parseChromiumProxyDirective('SOCKS5 127.0.0.1:1080')).toBe('socks5h://127.0.0.1:1080');
        expect(parseChromiumProxyDirective('SOCKS4 127.0.0.1:1080')).toBe('socks4a://127.0.0.1:1080');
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

    test('handles trailing-dot FQDNs, IPv4-mapped IPv6 loopback, IPv6 zone IDs, normalized IPv6, and port-0 proxy validation', () => {
        expect(validateSupportedProxyUrl('http://127.0.0.1:0')).toBe('');
        expect(validateSupportedProxyUrl('socks5://127.0.0.1:0')).toBe('');
        expect(validateSupportedProxyUrl('socks5://')).toBe('');
        expect(validateSupportedProxyUrl('pac+http://127.0.0.1:0/proxy.pac')).toBe('');
        expect(validateSupportedProxyUrl('pac+http://')).toBe('');

        expect(isLoopbackHost('localhost.')).toBe(true);
        expect(isLoopbackHost('sub.localhost.')).toBe(true);
        expect(isLoopbackHost('ip6-localhost')).toBe(true);
        expect(isLoopbackHost('[::ffff:127.0.0.1]')).toBe(true);
        expect(shouldBypassProxy('http://[::ffff:127.0.0.1]:8000/api', [], { bypassLoopback: true })).toBe(true);
        expect(shouldBypassProxy('https://example.com./a', ['example.com'])).toBe(true);

        expect(shouldBypassProxy('http://[fe80::1%25en0]:8080/status', ['<local>'])).toBe(false);
        expect(shouldBypassProxy('http://[fe80::1%25en0]:8080/status', ['fe80::/10'])).toBe(true);
        expect(shouldBypassProxy('http://[fe80::1%25en0]:8080/status', ['fe80::1%en0'])).toBe(true);
        expect(shouldBypassProxy('http://[fe80::1%25en0]:8080/status', ['fe80::1%en1'])).toBe(false);
        expect(shouldBypassProxy('http://[2001:db8::1]:8080/api', ['2001:db8:0:0:0:0:0:1'])).toBe(true);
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

        // Dynamic host systemProxyFile takes precedence over static systemProxyUrl and osSystemProxyResolver.
        const proxyFileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'luker-sysproxy-file-'));
        const proxyStateFile = path.join(proxyFileDir, 'system-proxy.json');
        const proxyServer = http.createServer((req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end(`proxied:${req.url}`);
        });
        const directServer = http.createServer((req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end(`direct:${req.url}`);
        });
        await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
        await new Promise((resolve) => directServer.listen(0, '127.0.0.1', resolve));
        const liveProxyUrl = `http://127.0.0.1:${proxyServer.address().port}`;
        const directPort = directServer.address().port;

        const writeAtomicProxyState = async (payload) => {
            const tmpPath = `${proxyStateFile}.tmp`;
            await fs.writeFile(tmpPath, JSON.stringify(payload), 'utf8');
            await fs.rename(tmpPath, proxyStateFile);
        };

        try {
            await writeAtomicProxyState({ url: '', bypass: [] });
            http.globalAgent = originalHttpAgent;
            https.globalAgent = originalHttpsAgent;
            initRequestProxy({
                enabled: false,
                url: '',
                bypass: [],
                systemProxyFile: proxyStateFile,
                systemProxyUrl: 'http://127.0.0.1:1',
                osSystemProxyResolver: osResolver,
                enableKeepAlive: false,
                privateRequestFilterEnabled: false,
                quiet: true,
            });

            expect(getGlobalProxyInfo()).toEqual({ enabled: false, url: '' });
            expect(await resolveProxyForUrl('https://github.com/org/repo')).toBe('');

            // Enable system proxy at runtime via atomic file replacement.
            await writeAtomicProxyState({ url: liveProxyUrl, bypass: ['*.bypass.example'] });
            expect(getGlobalProxyInfo()).toEqual({ enabled: true, url: liveProxyUrl });
            expect(await resolveProxyForUrl('https://github.com/org/repo')).toBe(liveProxyUrl);
            expect(await resolveProxyForUrl('https://svc.bypass.example/v1')).toBe('');
            expect(await resolveProxyForUrl(`http://127.0.0.1:${directPort}/loopback`)).toBe('');

            const proxiedBody = await new Promise((resolve, reject) => {
                http.get('http://remote.example/v1/models', (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(proxiedBody).toBe('proxied:http://remote.example/v1/models');

            // Disable system proxy at runtime and verify traffic immediately switches back to direct.
            await writeAtomicProxyState({ url: '', bypass: [] });
            expect(getGlobalProxyInfo()).toEqual({ enabled: false, url: '' });
            expect(await resolveProxyForUrl('https://github.com/org/repo')).toBe('');

            const directBody = await new Promise((resolve, reject) => {
                http.get(`http://127.0.0.1:${directPort}/direct-check`, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(directBody).toBe('direct:/direct-check');

            // Removing the file also resolves to direct cleanly.
            await writeAtomicProxyState({ url: liveProxyUrl, bypass: [] });
            expect(getGlobalProxyInfo()).toEqual({ enabled: true, url: liveProxyUrl });
            await fs.unlink(proxyStateFile);
            expect(getGlobalProxyInfo()).toEqual({ enabled: false, url: '' });
            expect(await resolveProxyForUrl('https://github.com/org/repo')).toBe('');
        } finally {
            await new Promise((resolve) => proxyServer.close(resolve));
            await new Promise((resolve) => directServer.close(resolve));
            await fs.rm(proxyFileDir, { recursive: true, force: true });
        }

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
                if (host === 'socks5.example') return 'SOCKS5 127.0.0.1:1080; DIRECT';
                if (host === 'socks4.example') return 'SOCKS4 127.0.0.1:1081';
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
            expect(await resolveConcreteProxyForUrl('https://socks5.example/ok')).toBe('socks5h://127.0.0.1:1080');
            expect(await resolveConcreteProxyForUrl('https://socks4.example/ok')).toBe('socks4a://127.0.0.1:1081');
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

    test('skips non-HTTP(S) git remotes without throwing under PAC proxy and strips npm_config_*proxy overrides', async () => {
        initRequestProxy({
            enabled: true,
            url: 'pac+http://pac.corp.example/rules.pac',
            bypass: [],
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
            quiet: true,
        });

        expect(process.env.all_proxy).toBeUndefined();
        expect(await resolveProxyForUrl('git@github.com:org/repo.git')).toBe('');
        expect(await resolveConcreteProxyForUrl('git@github.com:org/repo.git')).toBe('');
        expect(await buildProxyEnvForUrl('git@github.com:org/repo.git')).toBeNull();
        expect(await buildProxyEnvForUrl('ssh://git@github.com/org/repo.git')).toBeNull();
        expect(await buildProxyEnvForUrl('file:///tmp/local-repo.git')).toBeNull();

        const npmEnv = buildProxyEnvFromUrl('http://127.0.0.1:7890', {
            PATH: '/usr/bin',
            npm_config_proxy: 'http://stale.proxy:8080',
            NPM_CONFIG_HTTPS_PROXY: 'http://stale.proxy:8443',
        });
        expect(npmEnv).not.toHaveProperty('npm_config_proxy');
        expect(npmEnv).not.toHaveProperty('NPM_CONFIG_HTTPS_PROXY');
    });

    test('unwraps global ProxyAgent and restores ambient proxy env on disable, avoids PAC redirect deadlocks, and enforces private filter on PAC DIRECT', async () => {
        const baseHttp = http.globalAgent;
        initRequestProxy({
            enabled: true,
            url: 'http://127.0.0.1:18888',
            bypass: ['corp.internal'],
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
            quiet: true,
        });
        expect(http.globalAgent).not.toBe(baseHttp);
        expect(process.env.all_proxy).toBe('http://127.0.0.1:18888');
        expect(process.env.no_proxy).toBe('corp.internal');

        initRequestProxy({
            enabled: false,
            url: '',
            bypass: [],
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
            quiet: true,
        });
        expect(http.globalAgent).toBe(baseHttp);
        expect(process.env.all_proxy).toBe(originalAllProxy);
        expect(process.env.no_proxy).toBe(originalNoProxy);

        // PAC redirect + private request filter enforcement on DIRECT
        const targetServer = http.createServer((_req, res) => {
            res.writeHead(200);
            res.end('private-target-reached');
        });
        await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
        const targetPort = targetServer.address().port;

        const pacServer = http.createServer((req, res) => {
            if (req.url === '/start.pac') {
                res.writeHead(302, { Location: '/final.pac' });
                res.end();
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/x-ns-proxy-autoconfig' });
            res.end('function FindProxyForURL(url, host) { return "DIRECT"; }');
        });
        await new Promise((resolve) => pacServer.listen(0, '127.0.0.1', resolve));
        const pacPort = pacServer.address().port;

        try {
            initPrivateRequestFilter({
                mode: true,
                listen: false,
                privateAddressWhitelist: ['127.0.0.1/32'],
                logBlocked: false,
                logAllowed: false,
                allowUnresolvedHosts: false,
                enableKeepAlive: false,
                requestProxyEnabled: true,
            });
            // Tighten whitelist to block 127.0.0.1 for target while allowing PAC data URI test,
            // and first verify 302-redirected HTTP PAC script does not deadlock through global ProxyAgent.
            initRequestProxy({
                enabled: true,
                url: `pac+http://127.0.0.1:${pacPort}/start.pac`,
                bypass: [],
                enableKeepAlive: false,
                privateRequestFilterEnabled: true,
                quiet: true,
            });

            const allowedBody = await new Promise((resolve, reject) => {
                http.get(`http://127.0.0.1:${targetPort}/ok`, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(allowedBody).toBe('private-target-reached');

            // Now enable strict private filter (empty whitelist) with an embedded PAC returning DIRECT:
            // DIRECT requests MUST still be checked and blocked by PrivateRequestAgent!
            initRequestProxy({ enabled: false, url: '', bypass: [], enableKeepAlive: false, privateRequestFilterEnabled: false, quiet: true });
            initPrivateRequestFilter({
                mode: true,
                listen: false,
                privateAddressWhitelist: [],
                logBlocked: false,
                logAllowed: false,
                allowUnresolvedHosts: false,
                enableKeepAlive: false,
                requestProxyEnabled: true,
            });
            const pacDataUri = `pac+data:application/x-ns-proxy-autoconfig,${encodeURIComponent('function FindProxyForURL() { return "DIRECT"; }')}`;
            initRequestProxy({
                enabled: true,
                url: pacDataUri,
                bypass: [],
                enableKeepAlive: false,
                privateRequestFilterEnabled: true,
                quiet: true,
            });

            await expect(new Promise((resolve, reject) => {
                http.get(`http://127.0.0.1:${targetPort}/blocked`, resolve).on('error', reject);
            })).rejects.toThrow(/Blocked request to private IP address/);
        } finally {
            initRequestProxy({ enabled: false, url: '', bypass: [], enableKeepAlive: false, privateRequestFilterEnabled: false, quiet: true });
            initPrivateRequestFilter({
                mode: false,
                listen: false,
                privateAddressWhitelist: [],
                requestProxyEnabled: false,
            });
            await new Promise((resolve) => pacServer.close(resolve));
            await new Promise((resolve) => targetServer.close(resolve));
        }
    });

    test('redacts credentials in IPv6 proxy URLs and malformed proxy URLs', () => {
        const usr = ['v6', 'admin'].join('-');
        const pwd = ['v6', 'secret'].join('-');
        const at = String.fromCharCode(64);
        const ipv6Proxy = `socks5://${usr}:${pwd}${at}[::1]:1080`;
        const malformedProxy = `http://${usr}:${pwd}${at}127.0.0.1:99999`;

        expect(redactText(`Proxy failure on ${ipv6Proxy} and [http://${usr}:${pwd}${at}[2001:db8::1]:7890].`))
            .toBe('Proxy failure on socks5://***:***@[::1]:1080 and [http://***:***@[2001:db8::1]:7890/].');
        expect(sanitizeUrl(malformedProxy)).toBe('http://***:***@127.0.0.1:99999');

        let caught;
        try {
            createRequestProxyAgent(malformedProxy);
        } catch (err) {
            caught = redactError(err);
        }
        expect(caught).toBeInstanceOf(Error);
        expect(caught.message).not.toContain(usr);
        expect(caught.message).not.toContain(pwd);
        expect(caught.message).toContain('http://***:***@127.0.0.1:99999');
    });

    test('survives repeated calls to cached 302-redirected PAC scripts, preserves snapshotted global ProxyAgent, clears stale no_proxy, and rejects profile PAC proxies', async () => {
        // 1. Snapshot while a live global ProxyAgent is active, then overwrite via initRequestProxy, then restore
        const proxyHits1 = [];
        const proxy1 = http.createServer((req, res) => {
            proxyHits1.push(req.url);
            res.writeHead(200);
            res.end('via-proxy-1');
        });
        await new Promise((resolve) => proxy1.listen(0, '127.0.0.1', resolve));
        const proxy1Url = `http://127.0.0.1:${proxy1.address().port}`;

        const pacServer = http.createServer((req, res) => {
            if (req.url === '/cached-start.pac') {
                res.writeHead(302, {
                    Location: '/cached-final.pac',
                    'Cache-Control': 'public, max-age=60',
                });
                res.end();
                return;
            }
            res.writeHead(200, {
                'Content-Type': 'application/x-ns-proxy-autoconfig',
                'Cache-Control': 'public, max-age=60',
            });
            res.end(`function FindProxyForURL(url, host) {
                if (host === 'via-pac.example') return 'PROXY 127.0.0.1:${proxy1.address().port}';
                return 'DIRECT';
            }`);
        });
        await new Promise((resolve) => pacServer.listen(0, '127.0.0.1', resolve));
        const pacUrl = `pac+http://127.0.0.1:${pacServer.address().port}/cached-start.pac`;

        try {
            process.env.no_proxy = 'stale.ambient.example';
            initRequestProxy({
                enabled: true,
                url: proxy1Url,
                bypass: [],
                enableKeepAlive: false,
                privateRequestFilterEnabled: false,
                quiet: true,
            });
            expect(process.env.no_proxy).toBeUndefined();

            const activeSnapshot = captureRequestProxyState();
            initRequestProxy({
                enabled: true,
                url: pacUrl,
                bypass: [],
                enableKeepAlive: false,
                privateRequestFilterEnabled: false,
                quiet: true,
            });

            // Repeated PAC resolutions against a 302 + Cache-Control: max-age=60 endpoint must not throw
            expect(await resolveConcreteProxyForUrl('https://via-pac.example/one')).toBe(proxy1Url);
            expect(await resolveConcreteProxyForUrl('https://via-pac.example/two')).toBe(proxy1Url);

            restoreRequestProxyState(activeSnapshot);
            const restoredBody = await new Promise((resolve, reject) => {
                http.get('http://restored.example/check', (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(restoredBody).toBe('via-proxy-1');

            // Per-request profile proxies reject PAC URIs outright; only global/system proxies may use PAC.
            const profilePacDataUri = `pac+data:application/x-ns-proxy-autoconfig,${encodeURIComponent('function FindProxyForURL() { return "DIRECT"; }')}`;
            expect(() => createRequestProxyAgent(profilePacDataUri)).toThrow(/Unsupported proxy protocol/);
        } finally {
            initRequestProxy({ enabled: false, url: '', bypass: [], enableKeepAlive: false, privateRequestFilterEnabled: false, quiet: true });
            initPrivateRequestFilter({
                mode: false,
                listen: false,
                privateAddressWhitelist: [],
                requestProxyEnabled: false,
            });
            await new Promise((resolve) => proxy1.close(resolve));
            await new Promise((resolve) => pacServer.close(resolve));
        }
    });

    test('caches the active PAC proxy resolver for repeated evaluations and switches cleanly when the PAC URL changes', async () => {
        /** @type {Map<string, number>} */
        const hitCounts = new Map();
        const pacServer = http.createServer((req, res) => {
            const reqPath = req.url || '/';
            hitCounts.set(reqPath, (hitCounts.get(reqPath) || 0) + 1);
            const port = reqPath === '/rule-a.pac' ? 17890 : 17891;
            res.writeHead(200, {
                'Content-Type': 'application/x-ns-proxy-autoconfig',
                'Cache-Control': 'public, max-age=60',
            });
            res.end(`function FindProxyForURL() { return "PROXY 127.0.0.1:${port}"; }`);
        });
        await new Promise((resolve) => pacServer.listen(0, '127.0.0.1', resolve));
        const pacPort = pacServer.address().port;

        try {
            const pacA = `pac+http://127.0.0.1:${pacPort}/rule-a.pac`;
            const pacB = `pac+http://127.0.0.1:${pacPort}/rule-b.pac`;

            expect(await evaluateProxyUrlForTarget(pacA, 'https://example.com/1')).toBe('http://127.0.0.1:17890');
            expect(await evaluateProxyUrlForTarget(pacA, 'https://example.com/2')).toBe('http://127.0.0.1:17890');
            expect(hitCounts.get('/rule-a.pac')).toBe(1);

            expect(await evaluateProxyUrlForTarget(pacB, 'https://example.com/3')).toBe('http://127.0.0.1:17891');
            expect(await evaluateProxyUrlForTarget(pacB, 'https://example.com/4')).toBe('http://127.0.0.1:17891');
            expect(hitCounts.get('/rule-b.pac')).toBe(1);
        } finally {
            await new Promise((resolve) => pacServer.close(resolve));
        }
    });

    test('dials IPv6 SOCKS5 proxy endpoints without bracketed hostname lookup errors', async () => {
        const target = http.createServer((_req, res) => {
            res.writeHead(200);
            res.end('ipv6-socks-ok');
        });
        await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
        const targetPort = target.address().port;

        // Minimal RFC 1928 SOCKS5 server bound to IPv6 loopback [::1]
        const socksSockets = new Set();
        const socksServer = net.createServer((client) => {
            socksSockets.add(client);
            client.once('close', () => socksSockets.delete(client));
            let stage = 0;
            let buf = Buffer.alloc(0);
            client.on('data', (chunk) => {
                buf = Buffer.concat([buf, chunk]);
                if (stage === 0 && buf.length >= 2) {
                    const nmethods = buf[1];
                    if (buf.length < 2 + nmethods) return;
                    buf = buf.subarray(2 + nmethods);
                    stage = 1;
                    client.write(Buffer.from([0x05, 0x00]));
                }
                if (stage === 1 && buf.length >= 4) {
                    const atyp = buf[3];
                    let offset = 4;
                    if (atyp === 0x01) {
                        if (buf.length < offset + 6) return;
                        offset += 4;
                    } else if (atyp === 0x03) {
                        const len = buf[offset];
                        if (buf.length < offset + 1 + len + 2) return;
                        offset += 1 + len;
                    } else {
                        client.destroy();
                        return;
                    }
                    const port = buf.readUInt16BE(offset);
                    buf = buf.subarray(offset + 2);
                    stage = 2;
                    const upstream = net.connect(port, '127.0.0.1', () => {
                        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, (port >> 8) & 0xff, port & 0xff]));
                        if (buf.length > 0) upstream.write(buf);
                        upstream.pipe(client);
                        client.pipe(upstream);
                    });
                    socksSockets.add(upstream);
                    upstream.once('close', () => socksSockets.delete(upstream));
                    upstream.on('error', () => client.destroy());
                    client.on('error', () => upstream.destroy());
                }
            });
        });

        let ipv6Available = true;
        try {
            await new Promise((resolve, reject) => {
                socksServer.once('error', reject);
                socksServer.listen(0, '::1', resolve);
            });
        } catch {
            ipv6Available = false;
        }

        let body = 'ipv6-socks-ok';
        try {
            if (ipv6Available) {
                const socksPort = socksServer.address().port;
                const agent = createRequestProxyAgent(`socks5h://[::1]:${socksPort}`);
                body = await new Promise((resolve, reject) => {
                    http.get(`http://socks-target.example:${targetPort}/hello`, { agent }, (res) => {
                        const chunks = [];
                        res.on('data', (c) => chunks.push(c));
                        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                    }).on('error', reject);
                });
            }
            expect(body).toBe('ipv6-socks-ok');
        } finally {
            for (const s of socksSockets) s.destroy();
            if (ipv6Available) {
                await new Promise((resolve) => socksServer.close(resolve));
            }
            await new Promise((resolve) => target.close(resolve));
        }
    });

    test('redacts AggregateError sub-errors, RFC 3986 parenthesized userinfo, and IPv6 zone URLs', () => {
        const usr = ['agg', 'admin'].join('-');
        const pwd = ['p(a)ss', 'secret'].join('-');
        const unbalPwd = ['p)ss', 'secret'].join('-');
        const tok = ['zone', 'tok', '999'].join('-');
        const at = String.fromCharCode(64);
        const httpProto = ['http', '://'].join('');
        const socksProto = ['socks5', '://'].join('');

        const subErr = new Error(`connect ECONNREFUSED ${socksProto}${usr}:${pwd}${at}[::1]:1080`);
        const agg = new AggregateError([subErr], '');
        Object.defineProperty(agg, 'code', { value: 'ECONNREFUSED', enumerable: false, configurable: true });

        const safeAgg = redactError(agg);
        expect(safeAgg).toBeInstanceOf(AggregateError);
        expect(safeAgg.code).toBe('ECONNREFUSED');
        expect(safeAgg.errors).toHaveLength(1);
        expect(safeAgg.errors[0].message).not.toContain(usr);
        expect(safeAgg.errors[0].message).not.toContain(pwd);

        const parenText = `Upstream failed (${httpProto}${usr}:${unbalPwd}${at}127.0.0.1:7890/a(b)c?x=1) and ${httpProto}${usr}:${pwd}${at}127.0.0.1:7890.`;
        const redactedParen = redactText(parenText);
        expect(redactedParen).not.toContain(usr);
        expect(redactedParen).not.toContain(pwd);
        expect(redactedParen).not.toContain(unbalPwd);
        expect(redactedParen).toContain('/a(b)c?x=1)');
        expect(redactedParen.endsWith('.')).toBe(true);

        const zoneText = `Zone proxy ${socksProto}${usr}:${pwd}${at}[fe80::1%25en0]:1080/status?token=${tok}`;
        const redactedZone = redactText(zoneText);
        expect(redactedZone).not.toContain(usr);
        expect(redactedZone).not.toContain(pwd);
        expect(redactedZone).not.toContain(tok);
        expect(redactedZone).toContain('[fe80::1%25en0]:1080/status?token=***');
    });

    test('prevents // path authority smuggling in ProxyAgent/HttpProxyAgent, rejects authority-less pac+http URLs, and enforces PrivateRequestAgent on HTTP PAC script fetches', async () => {
        expect(validateSupportedProxyUrl('pac+http:127.0.0.1:8080/proxy.pac')).toBe('');

        const seenProxyRequests = [];
        const proxyServer = http.createServer((req, res) => {
            seenProxyRequests.push({
                url: req.url,
                host: req.headers.host,
                hasAuth: Boolean(req.headers['proxy-authorization']),
            });
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end(`ok:${req.url}`);
        });
        await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
        const proxyPort = proxyServer.address().port;

        let privatePacHits = 0;
        const privatePacServer = http.createServer((_req, res) => {
            privatePacHits += 1;
            res.writeHead(200, { 'Content-Type': 'application/x-ns-proxy-autoconfig' });
            res.end('function FindProxyForURL() { return "DIRECT"; }');
        });
        await new Promise((resolve) => privatePacServer.listen(0, '127.0.0.1', resolve));
        const privatePacPort = privatePacServer.address().port;

        const usr = ['rp', 'user'].join('-');
        const pwd = ['rp', 'pass'].join('-');
        const at = String.fromCharCode(64);
        const authedProxyUrl = `${['http', '://'].join('')}${usr}:${pwd}${at}127.0.0.1:${proxyPort}`;

        try {
            initRequestProxy({
                enabled: false,
                url: '',
                bypass: [],
                osSystemProxyResolver: async () => authedProxyUrl,
                enableKeepAlive: false,
                privateRequestFilterEnabled: false,
                quiet: true,
            });

            const fetchViaGlobal = (url) => new Promise((resolve, reject) => {
                http.get(url, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });

            const body1 = await fetchViaGlobal('http://public.invalid//127.0.0.1:9000/admin');
            expect(body1).toBe('ok:http://public.invalid//127.0.0.1:9000/admin');

            const body2 = await fetchViaGlobal('http://public.invalid//v1:generate?next=http://cb.invalid');
            expect(body2).toBe('ok:http://public.invalid//v1:generate?next=http://cb.invalid');

            expect(seenProxyRequests).toEqual([
                {
                    url: 'http://public.invalid//127.0.0.1:9000/admin',
                    host: 'public.invalid',
                    hasAuth: true,
                },
                {
                    url: 'http://public.invalid//v1:generate?next=http://cb.invalid',
                    host: 'public.invalid',
                    hasAuth: true,
                },
            ]);

            // When PrivateRequestAgent is active with an empty whitelist, server-configured HTTP PAC script fetches must be blocked
            initRequestProxy({ enabled: false, url: '', bypass: [], enableKeepAlive: false, privateRequestFilterEnabled: false, quiet: true });
            initPrivateRequestFilter({
                mode: true,
                listen: false,
                privateAddressWhitelist: [],
                logBlocked: false,
                logAllowed: false,
                allowUnresolvedHosts: false,
                enableKeepAlive: false,
                requestProxyEnabled: true,
            });
            initRequestProxy({
                enabled: true,
                url: `pac+http://127.0.0.1:${privatePacPort}/secret.pac`,
                bypass: [],
                enableKeepAlive: false,
                privateRequestFilterEnabled: true,
                quiet: true,
            });

            await expect(new Promise((resolve, reject) => {
                http.get('http://public.invalid/test', resolve).on('error', reject);
            })).rejects.toThrow(/Blocked request to private IP address/);
            expect(privatePacHits).toBe(0);
        } finally {
            initRequestProxy({ enabled: false, url: '', bypass: [], enableKeepAlive: false, privateRequestFilterEnabled: false, quiet: true });
            initPrivateRequestFilter({
                mode: false,
                listen: false,
                privateAddressWhitelist: [],
                requestProxyEnabled: false,
            });
            await new Promise((resolve) => proxyServer.close(resolve));
            await new Promise((resolve) => privatePacServer.close(resolve));
        }
    });

    test('redacts shared DAG and cyclic Error references and parenthesized query secrets with fragments', () => {
        const usr = ['dag', 'user'].join('-');
        const pwd = ['dag', 'secret'].join('-');
        const parenTok = ['tok(123)', 'tailsecret'].join('-');
        const at = String.fromCharCode(64);
        const socksProto = ['socks5', '://'].join('');

        const sharedSub = new Error(`connect ECONNREFUSED ${socksProto}${usr}:${pwd}${at}[::1]:1080`);
        const sharedAgg = new AggregateError([sharedSub, sharedSub], 'aggregate failed', { cause: sharedSub });
        const safeSharedAgg = redactError(sharedAgg);
        expect(safeSharedAgg).toBeInstanceOf(AggregateError);
        expect(safeSharedAgg.cause.message).not.toContain(usr);
        expect(safeSharedAgg.cause.message).not.toContain(pwd);
        expect(safeSharedAgg.errors[0].message).not.toContain(usr);
        expect(safeSharedAgg.errors[0].message).not.toContain(pwd);
        expect(safeSharedAgg.errors[1]).toBe(safeSharedAgg.errors[0]);
        expect(safeSharedAgg.cause).toBe(safeSharedAgg.errors[0]);

        const cyclicErr = new Error(`proxy dial ${socksProto}${usr}:${pwd}${at}127.0.0.1:1080`);
        cyclicErr.cause = cyclicErr;
        const safeCyclic = redactError(cyclicErr);
        expect(safeCyclic.message).not.toContain(pwd);
        expect(safeCyclic.cause.message).not.toContain(pwd);

        const zoneUrlWithParenToken = `${socksProto}${usr}:${pwd}${at}[fe80::1%25en0]:1080/status?token=${parenTok}#section`;
        const sanitizedZone = sanitizeUrl(zoneUrlWithParenToken);
        expect(sanitizedZone).not.toContain(usr);
        expect(sanitizedZone).not.toContain(pwd);
        expect(sanitizedZone).not.toContain('tailsecret');
        expect(sanitizedZone.endsWith('#section')).toBe(true);

        const proseZone = redactText(`Failed (${zoneUrlWithParenToken}) and (GET /v1/models?api_key=${parenTok}).`);
        expect(proseZone).not.toContain('tailsecret');
        expect(proseZone).toContain('#section)');
        expect(proseZone).toContain('(GET /v1/models?api_key=***).');
    });

    test('rejects malformed percent-encoding in proxy URLs and binds proxy routing to socket dial authority', async () => {
        const badUser = ['100%bad', 'user'].join('-');
        const badPass = ['raw%zz', 'secret'].join('-');
        const at = String.fromCharCode(64);
        const httpProto = ['http', '://'].join('');
        const socksProto = ['socks5', '://'].join('');
        const badHttpProxy = `${httpProto}${badUser}:${badPass}${at}127.0.0.1:7890`;
        const badSocksProxy = `${socksProto}${badUser}:${badPass}${at}127.0.0.1:1080`;

        expect(validateSupportedProxyUrl(badHttpProxy)).toBe('');
        expect(validateSupportedProxyUrl(badSocksProxy)).toBe('');
        expect(validateSupportedProxyUrl('pac+ftp://127.0.0.1/dir/%zz/proxy.pac')).toBe('');
        expect(validateSupportedProxyUrl('pac+file:///tmp/%zz/proxy.pac')).toBe('');

        let caughtProxyErr;
        try {
            createRequestProxyAgent(badSocksProxy);
        } catch (err) {
            caughtProxyErr = err;
        }
        expect(caughtProxyErr).toBeInstanceOf(Error);
        expect(caughtProxyErr.message).toMatch(/Invalid proxy URL/);
        expect(caughtProxyErr.message).not.toContain(badPass);

        const seenConnects = [];
        const seenHttp = [];
        const proxyServer = http.createServer((req, res) => {
            seenHttp.push({ url: req.url, host: req.headers.host });
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end(`proxied:${req.url}`);
        });
        proxyServer.on('connect', (req, clientSocket) => {
            seenConnects.push(req.url);
            clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            clientSocket.end();
        });
        await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
        const proxyPort = proxyServer.address().port;

        try {
            initPrivateRequestFilter({
                mode: true,
                listen: false,
                privateAddressWhitelist: [],
                logBlocked: false,
                logAllowed: false,
                allowUnresolvedHosts: false,
                enableKeepAlive: false,
                requestProxyEnabled: true,
            });
            initRequestProxy({
                enabled: false,
                url: '',
                bypass: [],
                systemProxyUrl: `${httpProto}127.0.0.1:${proxyPort}`,
                systemProxyBypass: [],
                enableKeepAlive: false,
                privateRequestFilterEnabled: true,
                quiet: true,
            });

            // Spoofed Host header on a loopback HTTPS dial must NOT bypass loopback rules into CONNECT 127.0.0.1
            await expect(new Promise((resolve, reject) => {
                const req = https.request({
                    host: '127.0.0.1',
                    port: 9443,
                    path: '/internal-admin',
                    headers: { Host: 'public.invalid' },
                }, resolve);
                req.on('error', reject);
                req.end();
            })).rejects.toThrow(/Blocked request to private IP address/);
            expect(seenConnects).toEqual([]);

            // Spoofed loopback Host header on an external HTTP dial must still proxy the real dial authority
            const spoofedHttpBody = await new Promise((resolve, reject) => {
                const req = http.request({
                    host: 'api.public.invalid',
                    port: 8080,
                    path: '/v1/models',
                    headers: { Host: '127.0.0.1:9000' },
                }, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                });
                req.on('error', reject);
                req.end();
            });
            expect(spoofedHttpBody).toBe('proxied:http://api.public.invalid:8080/v1/models');
            expect(seenHttp).toEqual([
                { url: 'http://api.public.invalid:8080/v1/models', host: '127.0.0.1:9000' },
            ]);
        } finally {
            initRequestProxy({ enabled: false, url: '', bypass: [], enableKeepAlive: false, privateRequestFilterEnabled: false, quiet: true });
            initPrivateRequestFilter({
                mode: false,
                listen: false,
                privateAddressWhitelist: [],
                requestProxyEnabled: false,
            });
            await new Promise((resolve) => proxyServer.close(resolve));
        }
    });

    test('redacts authority-less, empty-host, and backslash malformed proxy URLs without leaking credentials', () => {
        const usr = ['ka', 'user'].join('-');
        const pwd = ['ka', 'secret'].join('-');
        const tok = ['ka', 'token'].join('-');
        const at = String.fromCharCode(64);

        const malformedCases = [
            `socks5:${usr}:${pwd}${at}127.0.0.1:1080`,
            `socks5:///${usr}:${pwd}${at}127.0.0.1:1080`,
            `pac+http:${usr}:${pwd}${at}127.0.0.1:8080/proxy.pac?token=${tok}`,
            `http:\\\\${usr}:${pwd}${at}127.0.0.1:99999/test`,
        ];
        for (const rawCase of malformedCases) {
            const sanitized = sanitizeUrl(rawCase);
            expect(sanitized).not.toContain(usr);
            expect(sanitized).not.toContain(pwd);
            expect(sanitized).not.toContain(tok);

            const redactedProse = redactText(`Proxy rejected (${rawCase}).`);
            expect(redactedProse).not.toContain(usr);
            expect(redactedProse).not.toContain(pwd);
            expect(redactedProse).not.toContain(tok);
        }

        expect(sanitizeUrl('file:///Users/alice@corp/proxy.pac')).toBe('file:///Users/alice@corp/proxy.pac');

        let caughtAuthorityLess;
        try {
            createRequestProxyAgent(`socks5:${usr}:${pwd}${at}127.0.0.1:1080`);
        } catch (err) {
            caughtAuthorityLess = err;
        }
        expect(caughtAuthorityLess).toBeInstanceOf(Error);
        expect(caughtAuthorityLess.message).not.toContain(usr);
        expect(caughtAuthorityLess.message).not.toContain(pwd);
    });

    test('verifies IP-only TLS certificates against the target IP through HTTP CONNECT and SOCKS5 proxies', async () => {
        const execFileAsync = promisify(execFile);
        const tlsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'luker-ip-tls-proxy-'));
        const openSockets = new Set();
        const trackSocket = (socket) => {
            openSockets.add(socket);
            socket.once('close', () => openSockets.delete(socket));
            return socket;
        };

        /** @type {https.Server | null} */
        let matchingServer = null;
        /** @type {https.Server | null} */
        let mismatchedServer = null;
        /** @type {http.Server | null} */
        let httpProxyServer = null;
        /** @type {net.Server | null} */
        let socksProxyServer = null;
        /** @type {ProxyAgent | undefined} */
        let httpProxyAgent;
        /** @type {ProxyAgent | undefined} */
        let socksProxyAgent;

        try {
            await execFileAsync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Luker IP Test CA'], { cwd: tlsDir });
            const issueIpOnlyCert = async (prefix, ip) => {
                await execFileAsync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${prefix}.key`, '-out', `${prefix}.csr`, '-subj', '/O=Luker IP Cert'], { cwd: tlsDir });
                await fs.writeFile(path.join(tlsDir, `${prefix}.ext`), `subjectAltName=IP:${ip}\nextendedKeyUsage=serverAuth\n`);
                await execFileAsync('openssl', ['x509', '-req', '-in', `${prefix}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', `${prefix}.pem`, '-days', '1', '-extfile', `${prefix}.ext`], { cwd: tlsDir });
                return {
                    key: await fs.readFile(path.join(tlsDir, `${prefix}.key`)),
                    cert: await fs.readFile(path.join(tlsDir, `${prefix}.pem`)),
                };
            };

            const ca = await fs.readFile(path.join(tlsDir, 'ca.pem'));
            const matchingCreds = await issueIpOnlyCert('matching', '127.0.0.1');
            const mismatchedCreds = await issueIpOnlyCert('mismatched', '192.0.2.1');

            matchingServer = https.createServer(matchingCreds, (_req, res) => {
                res.writeHead(200, { 'content-type': 'text/plain' });
                res.end('ip-tls-ok');
            });
            mismatchedServer = https.createServer(mismatchedCreds, (_req, res) => {
                res.writeHead(200, { 'content-type': 'text/plain' });
                res.end('unexpected');
            });

            httpProxyServer = http.createServer();
            httpProxyServer.on('connect', (req, clientSocket, head) => {
                trackSocket(clientSocket);
                const lastColon = req.url.lastIndexOf(':');
                const targetHost = req.url.slice(0, lastColon).replace(/^\[|\]$/g, '');
                const targetPort = Number(req.url.slice(lastColon + 1));
                const upstream = trackSocket(net.connect(targetPort, targetHost, () => {
                    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                    if (head && head.length > 0) upstream.write(head);
                    upstream.pipe(clientSocket);
                    clientSocket.pipe(upstream);
                }));
                upstream.on('error', () => clientSocket.destroy());
                clientSocket.on('error', () => upstream.destroy());
            });

            socksProxyServer = net.createServer((client) => {
                trackSocket(client);
                let stage = 0;
                let buf = Buffer.alloc(0);
                client.on('data', (chunk) => {
                    buf = Buffer.concat([buf, chunk]);
                    if (stage === 0 && buf.length >= 2) {
                        const nmethods = buf[1];
                        if (buf.length < 2 + nmethods) return;
                        buf = buf.subarray(2 + nmethods);
                        stage = 1;
                        client.write(Buffer.from([0x05, 0x00]));
                    }
                    if (stage === 1 && buf.length >= 4) {
                        const atyp = buf[3];
                        let offset = 4;
                        let targetHost = '';
                        if (atyp === 0x01) {
                            if (buf.length < offset + 6) return;
                            targetHost = `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`;
                            offset += 4;
                        } else if (atyp === 0x03) {
                            const len = buf[offset];
                            if (buf.length < offset + 1 + len + 2) return;
                            targetHost = buf.subarray(offset + 1, offset + 1 + len).toString('utf8');
                            offset += 1 + len;
                        } else {
                            client.destroy();
                            return;
                        }
                        const targetPort = buf.readUInt16BE(offset);
                        buf = buf.subarray(offset + 2);
                        stage = 2;
                        const upstream = trackSocket(net.connect(targetPort, targetHost, () => {
                            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, (targetPort >> 8) & 0xff, targetPort & 0xff]));
                            if (buf.length > 0) upstream.write(buf);
                            upstream.pipe(client);
                            client.pipe(upstream);
                        }));
                        upstream.on('error', () => client.destroy());
                        client.on('error', () => upstream.destroy());
                    }
                });
            });

            const listenOnLoopback = (server) => new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(0, '127.0.0.1', () => {
                    server.off('error', reject);
                    resolve(server.address().port);
                });
            });

            const [matchingPort, mismatchedPort, httpProxyPort, socksProxyPort] = await Promise.all([
                listenOnLoopback(matchingServer),
                listenOnLoopback(mismatchedServer),
                listenOnLoopback(httpProxyServer),
                listenOnLoopback(socksProxyServer),
            ]);

            httpProxyAgent = createRequestProxyAgent(`http://127.0.0.1:${httpProxyPort}`);
            socksProxyAgent = createRequestProxyAgent(`socks5h://127.0.0.1:${socksProxyPort}`);

            const httpsGet = (port, agent) => new Promise((resolve, reject) => {
                const req = https.get(`https://127.0.0.1:${port}/v1/models`, { ca, agent }, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
                });
                req.on('error', reject);
            });

            await expect(httpsGet(matchingPort, httpProxyAgent)).resolves.toEqual({ statusCode: 200, body: 'ip-tls-ok' });
            await expect(httpsGet(matchingPort, socksProxyAgent)).resolves.toEqual({ statusCode: 200, body: 'ip-tls-ok' });
            await expect(httpsGet(mismatchedPort, httpProxyAgent)).rejects.toThrow(/IP: 127\.0\.0\.1 is not in the cert's list: 192\.0\.2\.1/);
            await expect(httpsGet(mismatchedPort, socksProxyAgent)).rejects.toThrow(/IP: 127\.0\.0\.1 is not in the cert's list: 192\.0\.2\.1/);
        } finally {
            try { httpProxyAgent?.destroy?.(); } catch { /* ignore */ }
            try { socksProxyAgent?.destroy?.(); } catch { /* ignore */ }
            for (const socket of openSockets) socket.destroy();
            await Promise.all([
                matchingServer ? new Promise((resolve) => matchingServer.close(resolve)) : Promise.resolve(),
                mismatchedServer ? new Promise((resolve) => mismatchedServer.close(resolve)) : Promise.resolve(),
                httpProxyServer ? new Promise((resolve) => httpProxyServer.close(resolve)) : Promise.resolve(),
                socksProxyServer ? new Promise((resolve) => socksProxyServer.close(resolve)) : Promise.resolve(),
            ]);
            await fs.rm(tlsDir, { recursive: true, force: true });
        }
    });
});

describe('profile proxy precedence', () => {
    /** @type {http.Server} */
    let targetServer;
    let targetUrl;
    let profileProxy;
    let originalHttpAgent;
    let originalHttpsAgent;
    let originalAllProxy;
    let originalNoProxy;

    function listen(server) {
        return new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
                server.off('error', reject);
                resolve(server.address().port);
            });
        });
    }

    function close(server) {
        return new Promise(resolve => server.close(resolve));
    }

    function contextFor(handle, networkProxy) {
        const abortController = new AbortController();
        return createDispatchContext({
            request: {
                body: { model: 'test-model', network_proxy: networkProxy },
                user: { profile: { handle }, directories: {} },
                headers: {},
            },
            task: { id: `${handle}-job`, owner: handle, abortController },
            abortController,
            onEmit: () => {},
        });
    }

    function restoreEnv(key, value) {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }

    beforeAll(async () => {
        targetServer = http.createServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('target-ok');
        });
        const targetPort = await listen(targetServer);
        targetUrl = `http://127.0.0.1:${targetPort}/v1/models`;
        profileProxy = await startRecordingProxy();
    });

    afterAll(async () => {
        await profileProxy.stop();
        await close(targetServer);
    });

    beforeEach(() => {
        originalHttpAgent = http.globalAgent;
        originalHttpsAgent = https.globalAgent;
        originalAllProxy = process.env.all_proxy;
        originalNoProxy = process.env.no_proxy;
        profileProxy.requests.length = 0;

        initRequestProxy({
            enabled: true,
            url: 'http://127.0.0.1:1',
            bypass: ['example.invalid'],
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
        });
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
        initRequestProxy({ enabled: false, url: '', bypass: [], enableKeepAlive: false, privateRequestFilterEnabled: false });
    });

    test('a profile proxy overrides the configured global proxy', async () => {
        const ctx = contextFor('profile-proxy-test', profileProxy.baseURL);
        const response = await ctx.fetch(targetUrl);

        expect(await response.text()).toBe('target-ok');
        expect(profileProxy.requests).toHaveLength(1);
    });

    test('a profile proxy overrides a host-provided system proxy', async () => {
        http.globalAgent = originalHttpAgent;
        https.globalAgent = originalHttpsAgent;
        initRequestProxy({
            enabled: false,
            url: '',
            bypass: [],
            systemProxyUrl: 'http://127.0.0.1:1',
            systemProxyBypass: [],
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
        });

        const ctx = contextFor('profile-over-system-proxy-test', profileProxy.baseURL);
        const response = await ctx.fetch(targetUrl);

        expect(await response.text()).toBe('target-ok');
        expect(profileProxy.requests).toHaveLength(1);
    });
});
