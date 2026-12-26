import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import initRequestProxy, { setSystemProxyResolver } from '../../src/request-proxy.js';
import { createS3Client, probeConditionalWrites } from '../../src/sync/backends/s3/client.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const S3_CLIENT_URL = pathToFileURL(resolve(REPO_ROOT, 'src/sync/backends/s3/client.js')).href;
const UTIL_URL = pathToFileURL(resolve(REPO_ROOT, 'src/util.js')).href;
const DEFAULT_CONFIG_PATH = resolve(REPO_ROOT, 'default/config.yaml');

const owner = { getCurrentProfile: async () => ({ enabled: true, admin: true }) };

async function getClosedPort() {
    const srv = net.createServer();
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address();
    await new Promise(resolve => srv.close(resolve));
    return port;
}

describe('S3 client diagnostics and proxy transport', () => {
    const cleanups = [];
    afterEach(async () => {
        jest.restoreAllMocks();
        for (const fn of cleanups.splice(0).reverse()) await fn();
    });

    test('logs sanitized cause, syscall, and endpoint on unreachable transport failure without leaking credentials', async () => {
        const port = await getClosedPort();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const settings = {
            endpoint: `http://127.0.0.1:${port}`,
            region: 'us-east-1',
            bucket: 'diag-bucket',
            prefix: 'ns',
            forcePathStyle: true,
            accessKeyId: 'AKIA_SENSITIVE_KEY_123',
            secretAccessKey: 'SECRET_VALUE_SHOULD_NEVER_LOG_456',
        };
        const client = createS3Client({ owner, settings, network: { resolveProxy: () => '' } });
        cleanups.push(() => client.close());

        await expect(client.put('head.json', Buffer.from('x'), { contentLength: 1 })).rejects.toMatchObject({ code: 'UNREACHABLE' });

        const logged = warnSpy.mock.calls.map(args => args.join(' ')).join('\n');
        expect(logged).toContain('[S3]');
        expect(logged).toContain('PutObject');
        expect(logged).toContain('UNREACHABLE');
        expect(logged).toContain(`http://127.0.0.1:${port}`);
        expect(logged).toContain('ECONNREFUSED');
        expect(logged).not.toContain(settings.accessKeyId);
        expect(logged).not.toContain(settings.secretAccessKey);
    });

    test('routes S3 requests through active proxy and logs sanitized proxy URL on proxy connection failure', async () => {
        const proxyHits = [];
        const proxyServer = http.createServer((req, res) => {
            proxyHits.push({ method: req.method, url: req.url, host: req.headers.host });
            res.writeHead(200, { etag: '"proxy-etag-1"' });
            res.end();
        });
        await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
        cleanups.push(() => new Promise((resolve, reject) => {
            proxyServer.close(err => (err ? reject(err) : resolve()));
            proxyServer.closeAllConnections();
        }));
        const proxyUrl = `http://127.0.0.1:${proxyServer.address().port}`;

        const settings = {
            endpoint: 'http://s3-proxy-only.invalid:9000',
            region: 'auto',
            bucket: 'luker-bucket',
            prefix: 'sync',
            forcePathStyle: true,
            accessKeyId: 'AKIA_PROXY_KEY',
            secretAccessKey: 'PROXY_SECRET_KEY',
        };
        const client = createS3Client({
            owner,
            settings,
            network: {
                resolveAll: async () => { throw new Error('local DNS should not run when proxied'); },
                resolveProxy: async () => proxyUrl,
            },
        });
        cleanups.push(() => client.close());

        const putResult = await client.put('probe', Buffer.from('hello'), { contentLength: 5 });
        expect(putResult).toEqual({ etag: '"proxy-etag-1"' });
        expect(proxyHits).toHaveLength(1);
        expect(proxyHits[0].method).toBe('PUT');
        expect(proxyHits[0].url).toContain('http://s3-proxy-only.invalid:9000/luker-bucket/sync/probe');

        // Failed proxy connection logs sanitized proxyUrl without proxy credentials.
        const closedPort = await getClosedPort();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const brokenProxyClient = createS3Client({
            owner,
            settings,
            network: {
                resolveProxy: async () => `http://proxyuser:proxypass999@127.0.0.1:${closedPort}`,
            },
        });
        cleanups.push(() => brokenProxyClient.close());

        await expect(brokenProxyClient.get('head.json')).rejects.toMatchObject({ code: 'UNREACHABLE' });
        const logged = warnSpy.mock.calls.map(args => args.join(' ')).join('\n');
        expect(logged).toContain('GetObject');
        expect(logged).toContain(`proxy=http://***:***@127.0.0.1:${closedPort}/`);
        expect(logged).toContain('causeCode=ECONNREFUSED');
        expect(logged).toContain('syscall=connect');
        expect(logged).not.toContain('proxypass999');
        expect(logged).not.toContain(settings.secretAccessKey);
    });

    test('logs sanitized HTTP/AWS failure details, scrubs echoed secrets, and stays quiet on normal 404 NoSuchKey', async () => {
        const secret = 'ULTRA_SECRET_S3_KEY_789';
        const accessKey = 'AKIA_ECHOED_KEY_789';
        const server = http.createServer((req, res) => {
            req.resume();
            req.on('end', () => {
                if (req.url.includes('/missing')) {
                    res.writeHead(404, { 'content-type': 'application/xml' });
                    res.end('<Error><Code>NoSuchKey</Code><Message>Not found</Message></Error>');
                    return;
                }
                res.writeHead(403, { 'content-type': 'application/xml' });
                res.end(`<Error><Code>SignatureDoesNotMatch</Code><Message>Denied for ${accessKey} / ${secret}</Message></Error>`);
            });
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanups.push(() => new Promise((resolve, reject) => {
            server.close(err => (err ? reject(err) : resolve()));
            server.closeAllConnections();
        }));

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const client = createS3Client({
            owner,
            settings: {
                endpoint: `http://127.0.0.1:${server.address().port}`,
                region: 'us-east-1',
                bucket: 'test-bucket',
                prefix: '',
                forcePathStyle: true,
                accessKeyId: accessKey,
                secretAccessKey: secret,
            },
            network: { resolveProxy: () => '' },
        });
        cleanups.push(() => client.close());

        expect(await client.get('missing')).toBeNull();
        expect(await client.head('missing')).toBeNull();
        expect(warnSpy).not.toHaveBeenCalled();

        await expect(client.get('forbidden')).rejects.toMatchObject({ code: 'AUTH_FAILED' });
        const logged = warnSpy.mock.calls.map(args => args.join(' ')).join('\n');
        expect(logged).toContain('GetObject');
        expect(logged).toContain('AUTH_FAILED');
        expect(logged).toContain('httpStatus=403');
        expect(logged).toContain('SignatureDoesNotMatch');
        expect(logged).not.toContain(secret);
        expect(logged).not.toContain(accessKey);
    });

    test('probeConditionalWrites logs underlying code when cleanup also fails', async () => {
        const port = await getClosedPort();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const client = createS3Client({
            owner,
            settings: {
                endpoint: `http://127.0.0.1:${port}`,
                region: 'us-east-1',
                bucket: 'probe-bucket',
                prefix: '',
                forcePathStyle: true,
                accessKeyId: 'AKIA_PROBE',
                secretAccessKey: 'SECRET_PROBE',
            },
            network: { resolveProxy: () => '' },
        });
        cleanups.push(() => client.close());

        await expect(probeConditionalWrites(client)).rejects.toMatchObject({ code: 'UNREACHABLE' });
        const logged = warnSpy.mock.calls.map(args => args.join(' ')).join('\n');
        expect(logged).toContain('S3 probe cleanup failed');
        expect(logged).toContain('code=UNREACHABLE');
        expect(logged).toContain('ECONNREFUSED');
    });

    test('createS3Client automatically honors global systemProxyUrl from initRequestProxy without custom network overrides', async () => {
        const originalHttpAgent = http.globalAgent;
        const originalHttpsAgent = https.globalAgent;
        const proxyHits = [];
        const proxyServer = http.createServer((req, res) => {
            proxyHits.push({ method: req.method, url: req.url });
            res.writeHead(200, { etag: '"sys-proxy-etag"' });
            res.end();
        });
        await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
        const proxyUrl = `http://127.0.0.1:${proxyServer.address().port}`;
        cleanups.push(async () => {
            http.globalAgent = originalHttpAgent;
            https.globalAgent = originalHttpsAgent;
            setSystemProxyResolver(null);
            initRequestProxy({ enabled: false, url: '', bypass: [], enableKeepAlive: false, privateRequestFilterEnabled: false });
            await new Promise((resolve, reject) => {
                proxyServer.close(err => (err ? reject(err) : resolve()));
                proxyServer.closeAllConnections();
            });
        });

        jest.spyOn(console, 'info').mockImplementation(() => {});
        initRequestProxy({
            enabled: false,
            url: '',
            bypass: [],
            systemProxyUrl: proxyUrl,
            systemProxyBypass: ['localhost', '127.*'],
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
        });

        const client = createS3Client({
            owner,
            settings: {
                endpoint: 'http://r2-remote.invalid:9000',
                region: 'auto',
                bucket: 'my-bucket',
                prefix: '',
                forcePathStyle: true,
                accessKeyId: 'AKIA_SYS',
                secretAccessKey: 'SECRET_SYS',
            },
        });
        cleanups.push(() => client.close());

        const result = await client.put('keyinfo.json', Buffer.from('{}'), { contentLength: 2 });
        expect(result).toEqual({ etag: '"sys-proxy-etag"' });
        expect(proxyHits).toEqual([{ method: 'PUT', url: 'http://r2-remote.invalid:9000/my-bucket/keyinfo.json?x-id=PutObject' }]);
    });

    test('importing src/sync/backends/s3/client.js and closing an unused client does not load @aws-sdk/client-s3', () => {
        const script = `
            import { registerHooks } from 'node:module';
            const resolved = [];
            registerHooks({
                resolve(specifier, context, nextResolve) {
                    resolved.push(specifier);
                    return nextResolve(specifier, context);
                },
            });
            const { setConfigFilePath } = await import(${JSON.stringify(UTIL_URL)});
            setConfigFilePath(${JSON.stringify(DEFAULT_CONFIG_PATH)});
            const { createS3Client } = await import(${JSON.stringify(S3_CLIENT_URL)});
            const client = createS3Client({
                owner: 'test-owner',
                settings: {
                    endpoint: 'https://s3.example.com',
                    region: 'us-east-1',
                    bucket: 'test-bucket',
                    prefix: '',
                    forcePathStyle: true,
                    accessKeyId: 'test-key',
                    secretAccessKey: 'test-secret',
                },
            });
            await client.close();
            console.log(JSON.stringify({ resolved }));
        `;
        const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
        });
        const result = JSON.parse(out.trim().split('\n').pop());
        expect(result.resolved).not.toContain('@aws-sdk/client-s3');
    });
});
