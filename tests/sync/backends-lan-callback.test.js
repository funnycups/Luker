import { describe, test, expect } from '@jest/globals';
import http from 'node:http';
import { checkPairCallback, pickCallbackBaseUrl, selfCallback } from '../../src/sync/backends/lan/callback.js';

describe('callback address', () => {
    test('a listed URL whose host is the remote address wins', () => {
        expect(pickCallbackBaseUrl({ callback: { scheme: 'http', port: 8000, baseUrls: ['http://127.0.0.1:8000', 'http://192.168.1.5:8000/'] }, remoteAddress: '::ffff:192.168.1.5' }))
            .toBe('http://192.168.1.5:8000');
    });
    test('without a listed match the URL is built from the remote address', () => {
        expect(pickCallbackBaseUrl({ callback: { scheme: 'https', port: 8443, baseUrls: ['http://10.9.9.9:1'] }, remoteAddress: '192.168.1.7' })).toBe('https://192.168.1.7:8443');
        expect(pickCallbackBaseUrl({ callback: { scheme: 'http', port: 8000, baseUrls: [] }, remoteAddress: 'fe80::1' })).toBe('http://[fe80::1]:8000');
    });
    test('a callback can never point at a host other than the caller', () => {
        const picked = pickCallbackBaseUrl({ callback: { scheme: 'http', port: 80, baseUrls: ['http://evil.example', 'javascript:alert(1)'] }, remoteAddress: '10.0.0.2' });
        expect(new URL(picked).hostname).toBe('10.0.0.2');
    });
    test('a malformed callback yields nothing', () => {
        for (const callback of [null, 'x', { scheme: 'ftp', port: 21 }, { scheme: 'http', port: 0 }, { scheme: 'http', port: 70000 }]) {
            expect(pickCallbackBaseUrl({ callback, remoteAddress: '10.0.0.2' })).toBeNull();
        }
        expect(pickCallbackBaseUrl({ callback: { scheme: 'http', port: 8000 }, remoteAddress: '' })).toBeNull();
    });
    test('selfCallback uses the listen port and scheme', () => {
        expect(selfCallback({ port: 8000, ssl: false, listen: false })).toEqual({ scheme: 'http', port: 8000, baseUrls: ['http://127.0.0.1:8000'] });
        expect(selfCallback({ port: 8443, ssl: true, listen: false }).scheme).toBe('https');
        expect(selfCallback({})).toBeNull();
    });
    test('selfCallback deduplicates loopback and managedBaseUrls', () => {
        expect(selfCallback(
            { port: 8000, ssl: false, listen: false },
            { managedBaseUrls: ['http://192.168.43.1:8000', 'http://127.0.0.1:8000', 'http://192.168.43.1:8000'] },
        )).toEqual({
            scheme: 'http',
            port: 8000,
            baseUrls: ['http://127.0.0.1:8000', 'http://192.168.43.1:8000'],
        });
    });
    test('checkPairCallback throws PEER_CALLBACK_FORBIDDEN with host:port detail on HTTP 403 HTML', async () => {
        const stub = http.createServer((_req, res) => {
            res.writeHead(403, { 'Content-Type': 'text/html' });
            res.end('<html><body>403 Forbidden</body></html>');
        });
        await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
        const { port } = stub.address();
        const owner = { getCurrentProfile: async () => ({ enabled: true, admin: true }) };
        try {
            await expect(checkPairCallback({ owner, baseUrl: `http://127.0.0.1:${port}` })).rejects.toMatchObject({
                code: 'PEER_CALLBACK_FORBIDDEN',
                detail: `127.0.0.1:${port}`,
            });
        } finally {
            await new Promise(resolve => stub.close(resolve));
        }
    });
    test('checkPairCallback attaches host:port detail when unreachable', async () => {
        const closed = http.createServer();
        await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
        const { port } = closed.address();
        await new Promise(resolve => closed.close(resolve));
        const owner = { getCurrentProfile: async () => ({ enabled: true, admin: true }) };
        await expect(checkPairCallback({ owner, baseUrl: `http://127.0.0.1:${port}` })).rejects.toMatchObject({
            code: 'PEER_CALLBACK_UNREACHABLE',
            detail: `127.0.0.1:${port}`,
        });
    });
});
