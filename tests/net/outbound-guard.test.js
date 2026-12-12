import http from 'node:http';
import { describe, expect, test } from '@jest/globals';
import {
    createGuardedHttpAgents,
    isProhibitedAddress,
    resolveAndValidatePublicHost,
} from '../../src/net/outbound-guard.js';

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
    '64:ff9b:1::1',
    '2002:7f00:1::1',
    'fc00::1',
    'fe80::1',
    'fe80::1%en0',
    'ff02::1',
    '::ffff:0.0.0.1',
    '::ffff:127.0.0.1',
    '::FFFF:127.0.0.1',
    '::ffff:1:127.0.0.1',
    '::ffff:1:8.8.8.8',
    '::ffff:0:127.0.0.1',
    '0:0:0:0:0:ffff:8.8.8.8',
    '192.0.2.1',
    '2001:db8::1',
    'not-an-ip',
    '',
];

const PUBLIC_UNICAST_ADDRESSES = [
    '1.1.1.1',
    '8.8.8.8',
    '93.184.216.34',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
    '::FFFF:8.8.8.8',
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
});
