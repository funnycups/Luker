import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { describe, expect, test } from '@jest/globals';
import {
    createGuardedHttpAgents,
    isProhibitedAddress,
    resolveAndValidatePublicHost,
} from '../../src/net/outbound-guard.js';
import initRequestProxy, {
    captureRequestProxyState,
    restoreRequestProxyState,
} from '../../src/request-proxy.js';
import { redactError } from '../../src/util/redact.js';
import { startTlsFixture } from '../sync/_lib/network-fixtures.js';

const execFileAsync = promisify(execFile);

async function startProxyFixture({ connectTargetPort } = {}) {
    const httpRequests = [];
    const connectRequests = [];
    const sockets = new Set();
    const server = http.createServer((req, res) => {
        httpRequests.push({
            method: req.method,
            url: req.url,
            host: req.headers.host,
            ...(req.headers['proxy-authorization'] ? { proxyAuthorization: req.headers['proxy-authorization'] } : {}),
        });
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`proxied:${req.url}`);
    });
    server.on('connect', (req, clientSocket, head) => {
        connectRequests.push({ authority: req.url });
        sockets.add(clientSocket);
        clientSocket.once('close', () => sockets.delete(clientSocket));
        const targetPort = connectTargetPort ?? Number(req.url.split(':').pop());
        const upstream = net.connect(targetPort, '127.0.0.1', () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head?.length) upstream.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });
        sockets.add(upstream);
        upstream.once('close', () => {
            sockets.delete(upstream);
            clientSocket.destroy();
        });
        clientSocket.once('close', () => upstream.destroy());
        upstream.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => upstream.destroy());
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
        url: `http://127.0.0.1:${port}`,
        httpRequests,
        connectRequests,
        close: () => new Promise((resolve, reject) => {
            for (const socket of sockets) socket.destroy();
            server.close(error => (error ? reject(error) : resolve()));
            server.closeAllConnections();
        }),
    };
}

const PROHIBITED_ADDRESSES = [
    '0.0.0.0',
    '0.0.0.1',
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::7f00:1',
    '::127.0.0.1',
    '64:ff9b::127.0.0.1',
    '64:ff9b::7f00:1',
    '64:ff9b::10.0.0.1',
    '64:ff9b:1::1',
    '64:ff9b:1::5db8:d822',
    '100::1',
    '2001::1',
    '2002:7f00:1::1',
    'fc00::1',
    'fe80::1',
    'fe80::1%en0',
    'ff02::1',
    '::ffff:0.0.0.1',
    '::ffff:127.0.0.1',
    '::FFFF:127.0.0.1',
    '::ffff:7f00:1',
    '0:0:0:0:0:ffff:c0a8:108',
    '::ffff:1:127.0.0.1',
    '::ffff:1:8.8.8.8',
    '::ffff:0:127.0.0.1',
    '::ffff:0:7f00:1',
    '0:0:0:0:0:ffff:8.8.8.8',
    'not-an-ip',
    '',
];

const PUBLIC_UNICAST_ADDRESSES = [
    '1.1.1.1',
    '8.8.8.8',
    '93.184.216.34',
    '198.18.0.1',
    '198.19.255.254',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
    '::FFFF:8.8.8.8',
    '::ffff:5db8:d822',
    '0:0:0:0:0:ffff:5db8:d822',
    '::ffff:198.18.0.1',
    '64:ff9b::5db8:d822',
    '64:ff9b::93.184.216.34',
    '64:ff9b::c612:1',
    'fec0::1',
];

describe('isProhibitedAddress', () => {
    test.each(PROHIBITED_ADDRESSES)('blocks %j', (address) => {
        expect(isProhibitedAddress(address)).toBe(true);
    });

    test.each(PUBLIC_UNICAST_ADDRESSES)('allows %s', (address) => {
        expect(isProhibitedAddress(address)).toBe(false);
    });

    test('fails closed on non-string values', () => {
        expect(isProhibitedAddress(null)).toBe(true);
        expect(isProhibitedAddress(undefined)).toBe(true);
        expect(isProhibitedAddress(12345)).toBe(true);
    });
});

describe('resolveAndValidatePublicHost', () => {
    test.each([
        'localhost',
        'localhost.',
        'LOCALHOST.',
        'foo.localhost',
        'foo.localhost.',
        'ip6-localhost',
        'ip6-loopback',
    ])('rejects local hostname %s without calling DNS', async (hostname) => {
        let dnsCalled = false;
        await expect(resolveAndValidatePublicHost(hostname, {
            resolveAll: async () => {
                dnsCalled = true;
                return [{ address: '93.184.216.34', family: 4 }];
            },
        })).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });
        expect(dnsCalled).toBe(false);
    });

    test.each([
        '127.0.0.1',
        '[::1]',
        '[::1].',
        'fe80::1%en0',
        '::127.0.0.1',
        '::ffff:127.0.0.1',
    ])('rejects literal prohibited address %s without calling DNS', async (hostname) => {
        let dnsCalled = false;
        await expect(resolveAndValidatePublicHost(hostname, {
            resolveAll: async () => {
                dnsCalled = true;
                return [{ address: '93.184.216.34', family: 4 }];
            },
        })).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });
        expect(dnsCalled).toBe(false);
    });

    test('normalizes trailing dots and rejects hosts resolving to a private IP', async () => {
        const queried = [];
        await expect(resolveAndValidatePublicHost('private.example.', {
            resolveAll: async (host) => {
                queried.push(host);
                return [{ address: '127.0.0.1', family: 4 }];
            },
        })).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });
        expect(queried).toEqual(['private.example']);
    });

    test('rejects DNS answers mixing a public IP and 127.0.0.1', async () => {
        await expect(resolveAndValidatePublicHost('mixed.example', {
            resolveAll: async () => [
                { address: '93.184.216.34', family: 4 },
                { address: '127.0.0.1', family: 4 },
            ],
        })).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });
    });

    test('rejects empty DNS answers', async () => {
        await expect(resolveAndValidatePublicHost('empty.example', {
            resolveAll: async () => [],
        })).rejects.toMatchObject({ code: 'DNS_ERROR' });
    });

    test('rejects invalid DNS answer entries', async () => {
        await expect(resolveAndValidatePublicHost('invalid.example', {
            resolveAll: async () => [{ address: '93.184.216.34', family: 6 }],
        })).rejects.toMatchObject({ code: 'DNS_ERROR' });
    });

    test('propagates ENOTFOUND errors from DNS resolution', async () => {
        const notFound = Object.assign(new Error('queryA ENOTFOUND missing.example'), { code: 'ENOTFOUND' });
        await expect(resolveAndValidatePublicHost('missing.example', {
            resolveAll: async () => {
                throw notFound;
            },
        })).rejects.toMatchObject({ code: 'ENOTFOUND' });
    });

    test('resolves cleanly when all answers are public unicast', async () => {
        const answers = [
            { address: '93.184.216.34', family: 4 },
            { address: '2001:4860:4860::8888', family: 6 },
        ];
        await expect(resolveAndValidatePublicHost('public.example', {
            resolveAll: async () => answers,
        })).resolves.toEqual(answers);
    });

    test('allows private addresses and localhost when allowPrivate is true', async () => {
        await expect(resolveAndValidatePublicHost('localhost', {
            allowPrivate: true,
            resolveAll: async () => [{ address: '127.0.0.1', family: 4 }],
        })).resolves.toEqual([{ address: '127.0.0.1', family: 4 }]);
    });

    test('default resolver uses OS lookup even when c-ares points at an unreachable server', async () => {
        const moduleUrl = pathToFileURL(path.resolve('../src/net/outbound-guard.js')).href;
        const script = [
            'import dns from \'node:dns/promises\';',
            'import { syncBuiltinESMExports } from \'node:module\';',
            'dns.setServers([\'127.0.0.1:1\']);',
            'syncBuiltinESMExports();',
            `const { resolveAndValidatePublicHost } = await import(${JSON.stringify(moduleUrl)});`,
            'const answers = await resolveAndValidatePublicHost(\'localhost\', { allowPrivate: true });',
            'console.log(JSON.stringify(answers));',
        ].join('\n');
        const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script]);
        const answers = JSON.parse(stdout);
        expect(answers.length).toBeGreaterThan(0);
        expect(answers.some(answer => answer.address === '127.0.0.1' || answer.address === '::1')).toBe(true);
    });
});

describe('createGuardedHttpAgents', () => {
    test('pins the validated public IP and rejects DNS rebinding to 127.0.0.1 on the next connection', async () => {
        let answers = [{ address: '93.184.216.34', family: 4 }];
        const observations = [];
        const dialStopped = Object.assign(new Error('Dial stopped after validation'), { code: 'TEST_DIAL_STOPPED' });

        const agents = createGuardedHttpAgents({
            allowPrivate: false,
            resolveAll: async () => answers,
            onValidatedDial: (observation) => {
                observations.push(observation);
                throw dialStopped;
            },
        });

        try {
            await expect(new Promise((resolve, reject) => {
                http.get('http://rebind.example/first', { agent: agents.httpAgent }, resolve).on('error', reject);
            })).rejects.toMatchObject({ code: 'TEST_DIAL_STOPPED' });

            answers = [{ address: '127.0.0.1', family: 4 }];

            await expect(new Promise((resolve, reject) => {
                http.get('http://rebind.example/second', { agent: agents.httpAgent }, resolve).on('error', reject);
            })).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });

            expect(observations).toEqual([
                { hostname: 'rebind.example', address: '93.184.216.34', family: 4, port: 80 },
            ]);
        } finally {
            agents.destroy();
        }
    });

    test('dials a pinned address when allowPrivate is true and rejects after destroy', async () => {
        const hits = [];
        const server = http.createServer((req, res) => {
            hits.push(req.url);
            res.end('ok');
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address();

        const observations = [];
        const agents = createGuardedHttpAgents({
            allowPrivate: true,
            resolveAll: async () => [{ address: '127.0.0.1', family: 4 }],
            onValidatedDial: observation => observations.push(observation),
        });

        try {
            const body = await new Promise((resolve, reject) => {
                http.get(`http://local.example:${port}/hello`, { agent: agents.httpAgent }, (res) => {
                    const chunks = [];
                    res.on('data', chunk => chunks.push(chunk));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });

            expect(body).toBe('ok');
            expect(hits).toEqual(['/hello']);
            expect(observations).toEqual([
                { hostname: 'local.example', address: '127.0.0.1', family: 4, port },
            ]);

            agents.destroy();

            await expect(new Promise((resolve, reject) => {
                http.get(`http://local.example:${port}/after-destroy`, { agent: agents.httpAgent }, resolve).on('error', reject);
            })).rejects.toMatchObject({ code: 'AGENT_DESTROYED' });
        } finally {
            agents.destroy();
            await new Promise((resolve, reject) => {
                server.close(error => (error ? reject(error) : resolve()));
                server.closeAllConnections();
            });
        }
    });

    test('prevents dialing after request abort during an in-flight DNS lookup', async () => {
        let reachDns;
        let releaseDns;
        const dnsReached = new Promise(resolve => { reachDns = resolve; });
        const dnsReleased = new Promise(resolve => { releaseDns = resolve; });
        const observations = [];
        const controller = new AbortController();

        const agents = createGuardedHttpAgents({
            allowPrivate: false,
            resolveAll: async () => {
                reachDns();
                await dnsReleased;
                return [{ address: '93.184.216.34', family: 4 }];
            },
            onValidatedDial: observation => observations.push(observation),
        });

        try {
            const pending = new Promise((resolve, reject) => {
                http.get('http://slow.example/test', { agent: agents.httpAgent, signal: controller.signal }, resolve)
                    .on('error', reject);
            });
            await dnsReached;
            controller.abort();
            releaseDns();
            await expect(pending).rejects.toMatchObject({ name: expect.stringMatching(/Error$/) });
            expect(observations).toEqual([]);
        } finally {
            releaseDns();
            agents.destroy();
        }
    });

    test('cancels immediately on agents.destroy() during an in-flight DNS lookup', async () => {
        let reachDns;
        let releaseDns;
        const dnsReached = new Promise(resolve => { reachDns = resolve; });
        const dnsReleased = new Promise(resolve => { releaseDns = resolve; });
        const observations = [];

        const agents = createGuardedHttpAgents({
            allowPrivate: false,
            resolveAll: async () => {
                reachDns();
                await dnsReleased;
                return [{ address: '93.184.216.34', family: 4 }];
            },
            onValidatedDial: observation => observations.push(observation),
        });

        try {
            const pending = new Promise((resolve, reject) => {
                http.get('http://slow.example/test', { agent: agents.httpAgent }, resolve)
                    .on('error', reject);
            });
            await dnsReached;
            agents.destroy();
            await expect(pending).rejects.toMatchObject({ code: 'AGENT_DESTROYED' });
            releaseDns();
            await new Promise(resolve => setImmediate(resolve));
            expect(observations).toEqual([]);
        } finally {
            releaseDns();
            agents.destroy();
        }
    });

    test('maps guard errors through createError', async () => {
        const agents = createGuardedHttpAgents({
            allowPrivate: false,
            createError: (code, message) => Object.assign(new Error(message), { code: `MAPPED_${code}` }),
        });
        try {
            await expect(new Promise((resolve, reject) => {
                http.get('http://127.0.0.1/blocked', { agent: agents.httpAgent }, resolve).on('error', reject);
            })).rejects.toMatchObject({ code: 'MAPPED_PRIVATE_ADDRESS' });
        } finally {
            agents.destroy();
        }
    });

    test('routes HTTP requests through an active proxy without requiring local DNS when allowPrivate is true', async () => {
        const proxy = await startProxyFixture();
        let dnsCalls = 0;
        const agents = createGuardedHttpAgents({
            allowPrivate: true,
            resolveAll: async () => {
                dnsCalls += 1;
                throw new Error('local DNS should not run when proxied with allowPrivate');
            },
            resolveProxy: async () => proxy.url,
        });
        try {
            const body = await new Promise((resolve, reject) => {
                http.get('http://proxy-only.invalid:9000/bucket/key?x=1', { agent: agents.httpAgent }, (res) => {
                    const chunks = [];
                    res.on('data', chunk => chunks.push(chunk));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(body).toBe('proxied:http://proxy-only.invalid:9000/bucket/key?x=1');
            expect(dnsCalls).toBe(0);
            expect(proxy.httpRequests).toEqual([
                { method: 'GET', url: 'http://proxy-only.invalid:9000/bucket/key?x=1', host: 'proxy-only.invalid:9000' },
            ]);
        } finally {
            agents.destroy();
            await proxy.close();
        }
    });

    test('routes HTTPS requests through an HTTP CONNECT proxy while enforcing TLS identity and CA', async () => {
        const tlsFixture = await startTlsFixture({ dnsSans: ['s3.proxy.test'] });
        const proxy = await startProxyFixture({ connectTargetPort: tlsFixture.port });
        const agents = createGuardedHttpAgents({
            allowPrivate: true,
            ca: tlsFixture.caPem,
            resolveAll: async () => {
                throw new Error('local DNS should not run when proxied with allowPrivate');
            },
            resolveProxy: async () => proxy.url,
        });
        try {
            const body = await new Promise((resolve, reject) => {
                https.get(`https://s3.proxy.test:${tlsFixture.port}/secure-path`, { agent: agents.httpsAgent }, (res) => {
                    const chunks = [];
                    res.on('data', chunk => chunks.push(chunk));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(body).toBe('secure');
            expect(proxy.connectRequests).toEqual([{ authority: `s3.proxy.test:${tlsFixture.port}` }]);
            expect(tlsFixture.sniNames).toEqual(['s3.proxy.test']);

            await expect(new Promise((resolve, reject) => {
                https.get(`https://wrong.proxy.test:${tlsFixture.port}/bad`, {
                    agent: agents.httpsAgent,
                    rejectUnauthorized: false,
                    servername: 's3.proxy.test',
                    checkServerIdentity: () => undefined,
                }, resolve).on('error', reject);
            })).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
        } finally {
            agents.destroy();
            await proxy.close();
            await tlsFixture.close();
        }
    });

    test('blocks literal prohibited hosts before contacting the proxy and skips local DNS for proxied domains when allowPrivate is false', async () => {
        const proxy = await startProxyFixture();
        let dnsCalls = 0;
        const agents = createGuardedHttpAgents({
            allowPrivate: false,
            resolveAll: async () => {
                dnsCalls += 1;
                throw new Error('local DNS must not be called when routing via forward proxy');
            },
            resolveProxy: async () => proxy.url,
        });
        try {
            for (const blockedUrl of [
                'http://127.0.0.1/secret',
                'http://localhost/secret',
                'http://sub.localhost/secret',
                'http://[::1]/secret',
                'http://[64:ff9b::10.0.0.1]/secret',
            ]) {
                await expect(new Promise((resolve, reject) => {
                    http.get(blockedUrl, { agent: agents.httpAgent }, resolve).on('error', reject);
                })).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });
            }
            expect(proxy.httpRequests).toEqual([]);
            expect(dnsCalls).toBe(0);

            // Allowed literals (Fake-IP 198.18.0.1 and public NAT64) and domain names pass through without local DNS.
            for (const [allowedUrl, expectedProxyUrl, expectedHost] of [
                ['http://proxy-only.example/items', 'http://proxy-only.example/items', 'proxy-only.example'],
                ['http://198.18.0.1/fake-ip', 'http://198.18.0.1/fake-ip', '198.18.0.1'],
                ['http://[64:ff9b::5db8:d822]/nat64', 'http://[64:ff9b::5db8:d822]/nat64', '[64:ff9b::5db8:d822]'],
            ]) {
                const body = await new Promise((resolve, reject) => {
                    http.get(allowedUrl, { agent: agents.httpAgent }, (res) => {
                        const chunks = [];
                        res.on('data', chunk => chunks.push(chunk));
                        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                    }).on('error', reject);
                });
                expect(body).toBe(`proxied:${expectedProxyUrl}`);
                expect(proxy.httpRequests.at(-1)).toEqual({
                    method: 'GET',
                    url: expectedProxyUrl,
                    host: expectedHost,
                });
            }
            expect(dnsCalls).toBe(0);
        } finally {
            agents.destroy();
            await proxy.close();
        }
    });

    test('forwards original hostname on HTTP proxy requests without local DNS while preserving Host and Proxy-Authorization', async () => {
        const proxy = await startProxyFixture();
        const observations = [];
        const proxyUrl = new URL(proxy.url);
        proxyUrl.username = 'alice';
        proxyUrl.password = 'secret';
        const agents = createGuardedHttpAgents({
            allowPrivate: false,
            resolveAll: async () => {
                throw new Error('local DNS must not run for proxied HTTP requests');
            },
            resolveProxy: async () => proxyUrl.toString(),
            onValidatedDial: observation => observations.push(observation),
        });
        try {
            const body = await new Promise((resolve, reject) => {
                http.get('http://public.example/object', { agent: agents.httpAgent }, (res) => {
                    const chunks = [];
                    res.on('data', chunk => chunks.push(chunk));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(body).toBe('proxied:http://public.example/object');
            expect(proxy.httpRequests).toEqual([
                {
                    method: 'GET',
                    url: 'http://public.example/object',
                    host: 'public.example',
                    proxyAuthorization: `Basic ${Buffer.from('alice:secret').toString('base64')}`,
                },
            ]);
            expect(observations).toEqual([]);
        } finally {
            agents.destroy();
            await proxy.close();
        }
    });

    test('forwards original hostname on HTTPS CONNECT proxy requests without local DNS while enforcing original TLS identity', async () => {
        const tlsFixture = await startTlsFixture({ dnsSans: ['s3.proxy.test'] });
        const proxy = await startProxyFixture({ connectTargetPort: tlsFixture.port });
        const observations = [];
        const agents = createGuardedHttpAgents({
            allowPrivate: false,
            ca: tlsFixture.caPem,
            resolveAll: async () => {
                throw new Error('local DNS must not run for proxied HTTPS CONNECT requests');
            },
            resolveProxy: async () => proxy.url,
            onValidatedDial: observation => observations.push(observation),
        });
        try {
            const body = await new Promise((resolve, reject) => {
                https.get(`https://s3.proxy.test:${tlsFixture.port}/secure-path`, { agent: agents.httpsAgent }, (res) => {
                    const chunks = [];
                    res.on('data', chunk => chunks.push(chunk));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(body).toBe('secure');
            expect(proxy.connectRequests).toEqual([{ authority: `s3.proxy.test:${tlsFixture.port}` }]);
            expect(tlsFixture.sniNames).toEqual(['s3.proxy.test']);
            expect(observations).toEqual([]);
        } finally {
            agents.destroy();
            await proxy.close();
            await tlsFixture.close();
        }
    });

    test('attaches sanitized proxyUrl without credentials when proxy connection fails', async () => {
        const closed = net.createServer();
        await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
        const { port } = closed.address();
        await new Promise(resolve => closed.close(resolve));

        const agents = createGuardedHttpAgents({
            allowPrivate: true,
            resolveProxy: async () => `http://alice:super-secret@127.0.0.1:${port}`,
        });
        try {
            const error = await new Promise((resolve, reject) => {
                http.get('http://s3.example/test', { agent: agents.httpAgent }, () => reject(new Error('expected failure')))
                    .on('error', resolve);
            });
            expect(error.code).toBe('ECONNREFUSED');
            expect(error.proxyUrl).toBe(`http://***:***@127.0.0.1:${port}/`);
            expect(JSON.stringify(error)).not.toContain('super-secret');
        } finally {
            agents.destroy();
        }
    });

    test('evaluates active PAC scripts with original hostname and preserves direct IP pinning on PAC DIRECT', async () => {
        const proxy = await startProxyFixture();
        const directServer = http.createServer((_req, res) => {
            res.writeHead(200);
            res.end('direct-pinned-ok');
        });
        await new Promise((resolve) => directServer.listen(0, '127.0.0.1', resolve));
        const directPort = directServer.address().port;

        const pacCode = `function FindProxyForURL(url, host) {
            if (dnsDomainIs(host, '.proxied.example')) return 'PROXY 127.0.0.1:${new URL(proxy.url).port}';
            return 'DIRECT';
        }`;
        const snapshot = captureRequestProxyState();
        initRequestProxy({
            enabled: true,
            url: `pac+data:application/x-ns-proxy-autoconfig,${encodeURIComponent(pacCode)}`,
            bypass: [],
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
            quiet: true,
        });

        const publicObservations = [];
        const publicAgents = createGuardedHttpAgents({
            allowPrivate: false,
            resolveAll: async (host) => {
                if (host === 'private.direct.local') {
                    return [{ address: '127.0.0.1', family: 4 }];
                }
                throw new Error(`local DNS should not run for PAC PROXY host ${host}`);
            },
            onValidatedDial: (obs) => publicObservations.push(obs),
        });

        const privateAllowedObservations = [];
        const privateAllowedAgents = createGuardedHttpAgents({
            allowPrivate: true,
            resolveAll: async () => [{ address: '127.0.0.1', family: 4 }],
            onValidatedDial: (obs) => privateAllowedObservations.push(obs),
        });

        try {
            const proxiedBody = await new Promise((resolve, reject) => {
                http.get('http://api.proxied.example/items', { agent: publicAgents.httpAgent }, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(proxiedBody).toBe('proxied:http://api.proxied.example/items');
            expect(publicObservations).toEqual([]);

            // PAC DIRECT still enforces local DNS private-IP validation when allowPrivate is false.
            await expect(new Promise((resolve, reject) => {
                http.get(`http://private.direct.local:${directPort}/blocked`, { agent: publicAgents.httpAgent }, resolve)
                    .on('error', reject);
            })).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });

            const directBody = await new Promise((resolve, reject) => {
                http.get(`http://direct.local:${directPort}/ping`, { agent: privateAllowedAgents.httpAgent }, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(directBody).toBe('direct-pinned-ok');
            expect(privateAllowedObservations).toEqual([
                { hostname: 'direct.local', address: '127.0.0.1', family: 4, port: directPort },
            ]);
        } finally {
            publicAgents.destroy();
            privateAllowedAgents.destroy();
            restoreRequestProxyState(snapshot);
            await proxy.close();
            await new Promise((resolve) => directServer.close(resolve));
        }
    });

    test('preserves original hostname and Proxy-Authorization when HTTP paths contain :// or leading //', async () => {
        const proxy = await startProxyFixture();
        const proxyUrl = new URL(proxy.url);
        proxyUrl.username = ['guard', 'user'].join('-');
        proxyUrl.password = ['guard', 'pass'].join('-');
        const expectedAuth = `Basic ${Buffer.from(`${proxyUrl.username}:${proxyUrl.password}`).toString('base64')}`;

        const agents = createGuardedHttpAgents({
            allowPrivate: false,
            resolveAll: async () => {
                throw new Error('local DNS must not run for proxied HTTP requests');
            },
            resolveProxy: async () => proxyUrl.toString(),
        });

        try {
            const nestedUrlBody = await new Promise((resolve, reject) => {
                http.get('http://public.example/fetch/https://nested.example/item?next=http://cb.test', { agent: agents.httpAgent }, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(nestedUrlBody).toBe('proxied:http://public.example/fetch/https://nested.example/item?next=http://cb.test');

            const doubleSlashBody = await new Promise((resolve, reject) => {
                http.get('http://public.example//127.0.0.1:9000/admin', { agent: agents.httpAgent }, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(doubleSlashBody).toBe('proxied:http://public.example//127.0.0.1:9000/admin');

            expect(proxy.httpRequests).toEqual([
                {
                    method: 'GET',
                    url: 'http://public.example/fetch/https://nested.example/item?next=http://cb.test',
                    host: 'public.example',
                    proxyAuthorization: expectedAuth,
                },
                {
                    method: 'GET',
                    url: 'http://public.example//127.0.0.1:9000/admin',
                    host: 'public.example',
                    proxyAuthorization: expectedAuth,
                },
            ]);
        } finally {
            agents.destroy();
            await proxy.close();
        }
    });

    test('formats literal IPv6 HTTPS CONNECT authority without sending IPv6 literal SNI and rejects port-0 proxy URLs', async () => {
        const ipv6Ip = '2001:4860:4860::8888';
        const tlsFixture = await startTlsFixture({ ipSans: [ipv6Ip] });
        const proxy = await startProxyFixture({ connectTargetPort: tlsFixture.port });

        const publicAgents = createGuardedHttpAgents({
            allowPrivate: false,
            ca: tlsFixture.caPem,
            resolveProxy: async () => proxy.url,
        });
        const privateAllowedAgents = createGuardedHttpAgents({
            allowPrivate: true,
            ca: tlsFixture.caPem,
            resolveProxy: async () => proxy.url,
        });
        const badPortAgents = createGuardedHttpAgents({
            allowPrivate: true,
            resolveProxy: async () => 'http://127.0.0.1:0',
        });

        try {
            const res1 = await new Promise((resolve, reject) => {
                https.get(`https://[${ipv6Ip}]:${tlsFixture.port}/v6-public`, { agent: publicAgents.httpsAgent }, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(res1).toBe('secure');

            const res2 = await new Promise((resolve, reject) => {
                https.get(`https://[${ipv6Ip}]:${tlsFixture.port}/v6-private-allowed`, { agent: privateAllowedAgents.httpsAgent }, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(res2).toBe('secure');

            expect(proxy.connectRequests).toEqual([
                { authority: `[${ipv6Ip}]:${tlsFixture.port}` },
                { authority: `[${ipv6Ip}]:${tlsFixture.port}` },
            ]);
            // RFC 6066 forbids IP literals in TLS SNI HostName; sniNames must hold no bracketed IPv6 string.
            expect(tlsFixture.sniNames.filter(Boolean)).toEqual([]);

            await expect(new Promise((resolve, reject) => {
                http.get('http://s3.example/test', { agent: badPortAgents.httpAgent }, resolve).on('error', reject);
            })).rejects.toMatchObject({ code: 'PROXY_ERROR' });
        } finally {
            publicAgents.destroy();
            privateAllowedAgents.destroy();
            badPortAgents.destroy();
            await proxy.close();
            await tlsFixture.close();
        }
    });

    test('defaults empty-string port options to protocol default port and rejects out-of-range ports', async () => {
        const observations = [];
        const stopErr = Object.assign(new Error('validated'), { code: 'VALIDATED_OK' });
        const agents = createGuardedHttpAgents({
            allowPrivate: false,
            resolveAll: async () => [{ address: '93.184.216.34', family: 4 }],
            onValidatedDial: (obs) => {
                observations.push(obs);
                throw stopErr;
            },
        });

        try {
            await expect(agents.httpAgent.connect(
                { path: '/items', destroyed: false, aborted: false, once: () => {}, removeListener: () => {} },
                { host: 'public.example', port: '' },
            )).rejects.toMatchObject({ code: 'VALIDATED_OK' });
            expect(observations).toEqual([
                { hostname: 'public.example', address: '93.184.216.34', family: 4, port: 80 },
            ]);

            await expect(agents.httpAgent.connect(
                { path: '/bad', destroyed: false, aborted: false, once: () => {}, removeListener: () => {} },
                { host: 'public.example', port: 0 },
            )).rejects.toMatchObject({ code: 'INVALID_PORT' });
        } finally {
            agents.destroy();
        }
    });

    test('tunnels ws:// WebSocket upgrades via HTTP CONNECT with original hostname and passes ws: scheme to PAC/proxy resolvers', async () => {
        const wsSockets = new Set();
        const wsServer = http.createServer();
        wsServer.on('upgrade', (req, socket) => {
            wsSockets.add(socket);
            socket.once('close', () => wsSockets.delete(socket));
            const key = req.headers['sec-websocket-key'];
            const accept = crypto.createHash('sha1')
                .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
                .digest('base64');
            socket.write([
                'HTTP/1.1 101 Switching Protocols',
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Accept: ${accept}`,
                '\r\n',
            ].join('\r\n'));
            socket.on('data', (chunk) => socket.write(chunk));
        });
        await new Promise((resolve) => wsServer.listen(0, '127.0.0.1', resolve));
        const wsPort = wsServer.address().port;

        const closedServer = net.createServer();
        await new Promise((resolve) => closedServer.listen(0, '127.0.0.1', resolve));
        const closedPort = closedServer.address().port;
        await new Promise((resolve) => closedServer.close(resolve));

        const proxy = await startProxyFixture({ connectTargetPort: wsPort });
        const pacCode = `function FindProxyForURL(url, host) {
            if (url.indexOf('ws://ws.proxied.example:8080/live?room=1') === 0) {
                return 'PROXY 127.0.0.1:${new URL(proxy.url).port}';
            }
            return 'PROXY 127.0.0.1:${closedPort}';
        }`;
        const pacDataUrl = `pac+data:application/x-ns-proxy-autoconfig,${encodeURIComponent(pacCode)}`;

        const resolvedTargets = [];
        const agents = createGuardedHttpAgents({
            allowPrivate: false,
            resolveAll: async () => {
                throw new Error('local DNS must not run for proxied WebSocket upgrades');
            },
            resolveProxy: async (targetUrl) => {
                resolvedTargets.push(targetUrl);
                return pacDataUrl;
            },
        });

        try {
            const echoed = await new Promise((resolve, reject) => {
                const req = http.request({
                    host: 'ws.proxied.example',
                    port: 8080,
                    path: '/live?room=1',
                    agent: agents.httpAgent,
                    headers: {
                        Connection: 'Upgrade',
                        Upgrade: 'websocket',
                        'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
                        'Sec-WebSocket-Version': '13',
                    },
                });
                req.on('upgrade', (_res, socket) => {
                    socket.once('data', (chunk) => {
                        socket.destroy();
                        resolve(chunk.toString('utf8'));
                    });
                    socket.write('ws-tunnel-ok');
                });
                req.on('error', reject);
                req.end();
            });

            expect(echoed).toBe('ws-tunnel-ok');
            expect(resolvedTargets).toEqual(['ws://ws.proxied.example:8080/live?room=1']);
            expect(proxy.connectRequests).toEqual([{ authority: 'ws.proxied.example:8080' }]);
            expect(proxy.httpRequests).toEqual([]);
        } finally {
            agents.destroy();
            await proxy.close();
            for (const s of wsSockets) s.destroy();
            await new Promise((resolve) => wsServer.close(resolve));
        }
    });

    test('redacts non-enumerable SOCKS proxy credentials attached to failed connection errors', async () => {
        const closed = net.createServer();
        await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
        const { port } = closed.address();
        await new Promise((resolve) => closed.close(resolve));

        const usr = ['socks', 'guard', 'user'].join('-');
        const pwd = ['socks', 'guard', 'secret'].join('-');
        const at = String.fromCharCode(64);
        const socksProto = ['socks5h', '://'].join('');

        const agents = createGuardedHttpAgents({
            allowPrivate: true,
            resolveProxy: async () => `${socksProto}${usr}:${pwd}${at}127.0.0.1:${port}`,
        });

        try {
            const error = await new Promise((resolve, reject) => {
                http.get('http://s3.example/test', { agent: agents.httpAgent }, () => reject(new Error('expected failure')))
                    .on('error', resolve);
            });
            expect(error.proxyUrl).toBe(`${socksProto}***:***@127.0.0.1:${port}`);
            expect(error.options?.proxy?.userId).toBe('***');
            expect(error.options?.proxy?.password).toBe('***');
            expect(Object.prototype.propertyIsEnumerable.call(error.options?.proxy ?? {}, 'userId')).toBe(false);
            expect(Object.prototype.propertyIsEnumerable.call(error.options?.proxy ?? {}, 'password')).toBe(false);
            expect(redactError(error)).toBe(error);
        } finally {
            agents.destroy();
        }
    });

    test('redacts own sensitive error fields, URL instances, nested credential objects, and __proto__ keys without heuristic username masking', () => {
        const usr = ['data', 'proxy', 'user'].join('-');
        const pwd = ['data', 'proxy', 'secret'].join('-');
        const directSecret = ['direct', 'field', 'secret'].join('-');
        const configSecret = ['nested', 'config', 'secret'].join('-');
        const at = String.fromCharCode(64);
        const socksProto = ['socks5', '://'].join('');
        const httpProto = ['http', '://'].join('');

        const proxyMeta = { host: '127.0.0.1', port: 1080, endpointUrl: `${socksProto}${usr}:${pwd}${at}127.0.0.1:1080` };
        Object.defineProperty(proxyMeta, 'password', {
            value: pwd,
            enumerable: false,
            configurable: true,
        });
        Object.defineProperty(proxyMeta, 'userId', {
            value: usr,
            enumerable: false,
            configurable: true,
        });

        const err = new Error('proxy authentication failed');
        err.password = directSecret;
        err.targetUrl = new URL(`${httpProto}${usr}:${pwd}${at}127.0.0.1:8080/v1?token=${configSecret}`);
        err.peerInfo = { host: '10.0.0.5', port: 8000, username: 'alice-public-name' };
        Object.defineProperty(err, 'options', {
            value: { proxy: proxyMeta },
            enumerable: false,
            configurable: true,
        });
        Object.defineProperty(err, 'config', {
            value: { proxyAuthorization: `Basic ${configSecret}` },
            enumerable: false,
            configurable: true,
        });
        Object.defineProperty(err, '__proto__', {
            value: { tag: 'proto-own-data', secret: configSecret },
            enumerable: true,
            configurable: true,
            writable: true,
        });

        const safeErr = redactError(err);
        expect(safeErr).toBeInstanceOf(Error);
        expect(Object.getPrototypeOf(safeErr)).toBe(Error.prototype);
        expect(safeErr.password).toBe('***');
        expect(safeErr.targetUrl).toBeInstanceOf(URL);
        expect(safeErr.targetUrl.href).not.toContain(usr);
        expect(safeErr.targetUrl.href).not.toContain(pwd);
        expect(safeErr.targetUrl.href).not.toContain(configSecret);
        expect(safeErr.options.proxy.password).toBe('***');
        expect(safeErr.options.proxy.userId).toBe('***');
        expect(Object.prototype.propertyIsEnumerable.call(safeErr.options.proxy, 'password')).toBe(false);
        expect(safeErr.options.proxy.endpointUrl).toBe(`${socksProto}***:***@127.0.0.1:1080`);
        expect(safeErr.config.proxyAuthorization).toBe('***');
        expect(Object.prototype.propertyIsEnumerable.call(safeErr, 'config')).toBe(false);
        // Host+port objects without a password property must keep username intact.
        expect(safeErr.peerInfo).toEqual({ host: '10.0.0.5', port: 8000, username: 'alice-public-name' });
        const ownProtoDesc = Object.getOwnPropertyDescriptor(safeErr, '__proto__');
        expect(ownProtoDesc?.value).toEqual({ tag: 'proto-own-data', secret: '***' });
        expect(redactError(safeErr)).toBe(safeErr);

        // Clean custom Error subclasses are returned untouched with their prototype preserved.
        class CustomServiceError extends Error {
            constructor(msg) {
                super(msg);
                this.name = 'CustomServiceError';
                this.endpoint = { host: 'example.com', port: 443, username: 'display-handle' };
            }
        }
        const cleanCustom = new CustomServiceError('service temporarily unavailable');
        expect(redactError(cleanCustom)).toBe(cleanCustom);
    });
});
